// Web APIs only, so a workerd test can reuse these fakes.
import type { ProviderResponseInfo, Translator } from "../../../src/index.js";

export interface RecordedCall {
  systemPrompt: string;
  userPrompt: string;
}

export type ScriptedReply = string | Error | ((call: RecordedCall) => string);

/** A translator that answers with `replies` in order, records every prompt and throws once the script runs out. */
export function scriptedTranslator(
  replies: readonly ScriptedReply[],
  options: { modelId?: string; info?: ProviderResponseInfo } = {},
): Translator & { calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  return {
    modelId: options.modelId ?? "test/scripted",
    calls,
    async translate(systemPrompt, userPrompt, signal, onResponse) {
      signal?.throwIfAborted();
      const call = { systemPrompt, userPrompt };
      calls.push(call);
      if (options.info !== undefined) onResponse?.(options.info);
      const reply = replies[calls.length - 1];
      if (reply === undefined) throw new Error(`scripted translator has no reply for call ${calls.length}`);
      if (reply instanceof Error) throw reply;
      return typeof reply === "function" ? reply(call) : reply;
    },
  };
}

/** The segments a marker-protocol user prompt carries, in order. */
export function promptSegments(userPrompt: string): Array<{ id: string; text: string }> {
  const parts = userPrompt.split(/^@@([^@\n]+?)@@\s*$/m);
  const segments: Array<{ id: string; text: string }> = [];
  for (let index = 1; index + 1 < parts.length; index += 2) {
    segments.push({ id: (parts[index] ?? "").trim(), text: (parts[index + 1] ?? "").trim() });
  }
  return segments;
}

/** A marker-protocol reply: one `@@id@@` line per segment, then its text. */
export function markerReply(entries: ReadonlyArray<readonly [string, string]>): string {
  return entries.map(([id, text]) => `@@${id}@@\n${text}`).join("\n\n");
}

/** A reply that answers every segment in the prompt with `prefix` + its source text. */
export function prefixReply(prefix: string): (call: RecordedCall) => string {
  return ({ userPrompt }) => markerReply(promptSegments(userPrompt).map(({ id, text }) => [id, `${prefix}${text}`]));
}

/** A JSON HTTP response, as `fetch` returns it. */
export function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" }, ...init });
}

/** A byte stream that yields `chunks` one by one, as a streamed provider body arrives. */
export function byteStream(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

/** A server-sent events HTTP response streaming `chunks`. */
export function sseResponse(chunks: readonly string[]): Response {
  return new Response(byteStream(chunks), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

export interface FakeRequest {
  url: string;
  init: RequestInit | undefined;
}

/** A `fetch` that answers every call with a fresh response from `respond`, recording each request. */
export function fakeFetch(respond: (request: FakeRequest) => Response): typeof fetch & { requests: FakeRequest[] } {
  const requests: FakeRequest[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const request = { url: input instanceof Request ? input.url : String(input), init };
    requests.push(request);
    return respond(request);
  };
  return Object.assign(fetchImpl, { requests });
}
