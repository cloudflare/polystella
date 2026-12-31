import {
  type ProviderResponseInfo,
  type TokenUsage,
  type Translator,
  addTokenUsage,
  emptyTokenUsage,
  estimateCostUsd,
  isModelUnavailableError,
  isOutputExhaustedError,
  isPermanentProviderError,
  mergeTokenUsage,
  providerErrorInfo,
  usageFor,
} from "@cloudflare/polystella-core";
import * as z from "zod";
import type { ModelCatalog } from "../models.js";
import type { Leave } from "./gate.js";
import { hasStrayMarker, losesFence } from "./text.js";

/** One call sent to a provider. It counts from the moment it is sent, so a call nobody waited for still has its unknown cost. */
export interface ProviderCall {
  modelId: string;
  /** True once a reply came, whether or not it can be used. */
  answered?: true | undefined;
  /** What the provider reported; absent while it hasn't. */
  info?: ProviderResponseInfo | undefined;
  /** A fixed name for what went wrong, never the provider's words. */
  error?: string | undefined;
}

export const usageSchema = z
  .object({
    calls: z.number().describe("Provider calls sent, retries and failed ones included."),
    inputTokens: z.number(),
    cachedInputTokens: z.number(),
    outputTokens: z.number(),
    reasoningTokens: z.number(),
    complete: z.boolean().describe("False when a call reported no token counts, so the totals are too low."),
    estimatedCostUsd: z
      .number()
      .optional()
      .describe("Tokens × list price, in US dollars. Absent when a model has no price or the token counts aren't complete."),
  })
  .describe("What the calls to the model used.");

export type TranslationUsage = z.infer<typeof usageSchema>;

export function usageOf(calls: readonly ProviderCall[], catalog: ModelCatalog): TranslationUsage {
  const byModel = new Map<string, TokenUsage>();
  for (const { modelId, info } of calls) addTokenUsage(usageFor(byModel, modelId), info);
  const total = emptyTokenUsage();
  let cost: number | undefined = 0;
  for (const [id, usage] of byModel) {
    mergeTokenUsage(total, usage);
    const price = catalog.available.find((m) => m.id === id)?.price;
    cost = price === undefined || cost === undefined ? undefined : cost + estimateCostUsd(usage, price);
  }
  const { unreportedCalls, ...counts } = total;
  const complete = unreportedCalls === 0;
  return { ...counts, complete, ...(complete && cost !== undefined ? { estimatedCostUsd: cost } : {}) };
}

/** How often each kind of provider error happened, such as `{ "http_503": 2 }`. */
export function providerErrorsOf(calls: readonly ProviderCall[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { error } of calls) if (error !== undefined) counts[error] = (counts[error] ?? 0) + 1;
  return counts;
}

function errorKind(error: unknown): string {
  if (isOutputExhaustedError(error)) return "output_limit";
  if (!(error instanceof Error)) return "other";
  if (error.name === "ProviderTimeoutError") return "timeout";
  if ("_tag" in error && error._tag === "IncompleteReplyError") return "incomplete_reply";
  const { kind, status } = providerErrorInfo(error) ?? {};
  // The Workers AI binding gives its own code instead of an HTTP status, so its rate and capacity limits have none.
  if (status === undefined) return kind === "busy" ? "http_429" : "other";
  // 200 is an error inside a reply, not an answer to the request. A custom translator can set anything, and names are fixed.
  return status !== 200 && Number.isInteger(status) && status >= 100 && status <= 599 ? `http_${status}` : "other";
}

/** What the calls for one target locale share. */
export interface CallScope {
  /** Waits for one of the request's places and resolves to the function that gives it back. */
  enter: (signal: AbortSignal | undefined) => Promise<Leave>;
  /** No call starts from this time on, in epoch milliseconds. */
  lastCallAt: number;
  calls: ProviderCall[];
  /** What a provider refused for good, by prompt, or by model when it doesn't have the model. */
  refused: Map<string, Error>;
}

/** `reply`, but rejects as soon as `signal` aborts: a provider can ignore the signal and go on for minutes. */
export async function untilAborted<T>(reply: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  let stop = (): void => {};
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal?.reason as Error);
    if (signal?.aborted) stop();
    signal?.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([reply, aborted]);
  } finally {
    // The signal lasts as long as the request, which can make many calls.
    signal?.removeEventListener("abort", stop);
  }
}

/**
 * `inner` behind the request's gate, with every call counted under `modelId`, the id settings and prices use.
 * Core's own counts won't do: they include calls that never left the gate and miss those of a permanent error.
 */
export const meteredTranslator = (inner: Translator, modelId: string, { enter, lastCallAt, calls, refused }: CallScope): Translator => ({
  modelId,
  async translate(systemPrompt, userPrompt, signal, onResponse) {
    const leave = await enter(signal);
    const call: ProviderCall = { modelId };
    try {
      signal?.throwIfAborted();
      const known = refused.get(modelId) ?? refused.get(userPrompt);
      if (known) throw known;
      // Batches and locales stop by timers of their own. The first to stop would pass its place to one that doesn't know yet
      // that time is up, whose call is cut off at once and still paid, and so on. So late ones only wait for their timer.
      if (Date.now() >= lastCallAt) await untilAborted(new Promise<never>(() => undefined), signal);
      calls.push(call);
      try {
        const sent = inner.translate(systemPrompt, userPrompt, signal, (info) => {
          call.info = info;
          onResponse?.(info);
        });
        const reply = await untilAborted(sent, signal);
        call.answered = true;
        // The tag is how Core recognizes a reply it should discard and ask for again.
        if (hasStrayMarker(reply, userPrompt) || losesFence(reply, userPrompt))
          throw Object.assign(new Error("Core would misread the reply"), { _tag: "IncompleteReplyError" });
        return reply;
      } catch (error) {
        if (!signal?.aborted) call.error = errorKind(error);
        if (!isPermanentProviderError(error)) throw error;
        // Core ends the whole locale on a permanent error, throwing away paragraphs already paid for. As an ordinary error
        // it fails only these paragraphs, and asking again gets the same answer without another call.
        const unavailable = isModelUnavailableError(error.cause);
        const refusal = new Error("The provider refused the request", { cause: unavailable ? error.cause : undefined });
        refused.set(unavailable ? modelId : userPrompt, refusal);
        throw refusal;
      }
    } finally {
      leave(call.error === "http_429" ? "rate limited" : call.answered && "answered");
    }
  },
});
