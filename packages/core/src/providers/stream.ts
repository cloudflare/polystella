import { ModelUnavailableError } from "../model-unavailable.js";

import { withReplyError, type ReportedError } from "./http-error.js";
import { ProviderTimeoutError } from "./timeout.js";

export interface StreamDeadlines {
  /** From the request to the first content or reasoning token. */
  firstTokenMs: number;
  /** Between tokens, once the reply has started. */
  idleMs: number;
  /** For the whole request. */
  totalMs: number;
}

/** What one parsed server-sent event carries, in any provider's stream format. */
export interface StreamFrame {
  text?: unknown;
  reasoning?: unknown;
  finishReason?: unknown;
  usage?: unknown;
  /** An error the stream reports instead of a reply. */
  error?: unknown;
  /** The provider's last event. */
  end?: boolean;
}

export interface CollectedStream {
  content: string;
  reasoning: string;
  finishReason: string;
  usage: Record<string, unknown> | undefined;
}

/** How one provider's stream reads: its name in errors, its events, and the complete reply its single-reply path reads. */
export interface StreamFormat {
  provider: string;
  read(frame: unknown): StreamFrame;
  reply(collected: CollectedStream): unknown;
  /** Whether a reported error confirms the model is unavailable, as the provider's HTTP errors do. */
  isUnavailable?(error: unknown): boolean;
  /** The provider's own code in a reported error. */
  readError(error: unknown): ReportedError;
  /** The provider's own code in what a broken stream throws, for a provider that reports errors that way. */
  readThrown?(error: unknown): ReportedError;
}

// Usage frames and [DONE] usually follow the finish reason at once; a reply without usage is still complete.
const TRAILING_USAGE_MS = 1000;
// setTimeout fires at once for longer delays.
const MAX_TIMER_MS = 2_147_483_647;
const TRAILING_USAGE_WAIT_OVER = Symbol("trailing usage wait over");

/**
 * Opens a streamed request and collects its server-sent events into the one reply `format` builds, under the
 * deadlines. `open` gets a signal that aborts on cancellation or a deadline, and a callback to call when a JSON reply
 * starts instead, which leaves only the total deadline; a value it returns that isn't a stream is returned as is. A
 * stream that ends before a finish reason throws, so a truncated reply is never accepted.
 */
export async function collectStream(
  open: (signal: AbortSignal, jsonReplyStarted: () => void) => Promise<unknown>,
  deadlines: StreamDeadlines,
  signal: AbortSignal | undefined,
  modelId: string,
  format: StreamFormat,
): Promise<unknown> {
  const { provider } = format;
  signal?.throwIfAborted();
  const controller = new AbortController();
  const stop = (reason: unknown): void => controller.abort(reason);
  const onCancel = (): void => stop(signal?.reason);
  signal?.addEventListener("abort", onCancel, { once: true });
  const stopped = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
  });
  stopped.catch(() => undefined);
  const until = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, stopped]);

  const seconds = (ms: number): string => `${ms / 1000} s`;
  const totalTimer = startTimer(deadlines.totalMs, () =>
    stop(deadlineError(deadlines.totalMs, `within ${seconds(deadlines.totalMs)}: its streamed reply did not finish`)),
  );
  let waitTimer = startTimer(deadlines.firstTokenMs, () =>
    stop(deadlineError(deadlines.firstTokenMs, `within ${seconds(deadlines.firstTokenMs)}: its streamed reply sent no token`)),
  );
  const restartWait = (ms: number, reason: () => unknown): void => {
    clearTimeout(waitTimer);
    waitTimer = startTimer(ms, () => stop(reason()));
  };

  let reader: ReadableStreamDefaultReader<unknown> | undefined;
  const opening = open(controller.signal, () => clearTimeout(waitTimer));
  try {
    const source = await until(opening);
    if (!isReadableStream(source)) return source;
    reader = source.getReader();

    let content = "";
    let reasoning = "";
    let finishReason: string | undefined;
    let usage: Record<string, unknown> | undefined;
    let doneSeen = false;
    const parser = createSseParser((data) => {
      if (doneSeen) return;
      // The chat completions end marker; other formats end with an event `read` marks as the end.
      if (data === "[DONE]") {
        doneSeen = true;
        return;
      }
      const frame = format.read(parseChunk(data, modelId, provider));
      throwIfErrorFrame(frame.error, modelId, format);
      if (isRecord(frame.usage)) usage = largestUsage(usage, frame.usage);
      if (frame.end === true) {
        doneSeen = true;
        return;
      }
      if (finishReason !== undefined) return;
      const { text, reasoning: thought, finishReason: finish } = frame;
      if (typeof text === "string") content += text;
      if (typeof thought === "string") reasoning += thought;
      if (typeof finish === "string") {
        finishReason = finish;
        restartWait(TRAILING_USAGE_MS, () => TRAILING_USAGE_WAIT_OVER);
      } else if ((typeof text === "string" && text !== "") || (typeof thought === "string" && thought !== "")) {
        restartWait(deadlines.idleMs, () =>
          deadlineError(deadlines.idleMs, `for ${seconds(deadlines.idleMs)}: its streamed reply stalled`),
        );
      }
    });

    const decoder = new TextDecoder();
    while (!doneSeen) {
      let next: ReadableStreamReadResult<unknown>;
      try {
        next = await until(reader.read());
      } catch (error) {
        if (controller.signal.aborted) {
          // A deadline after the finish reason only ends the usage wait; cancellation still discards the reply.
          if (controller.signal.reason === TRAILING_USAGE_WAIT_OVER || (finishReason !== undefined && signal?.aborted !== true)) break;
          throw controller.signal.reason;
        }
        if (finishReason !== undefined) break;
        const failure = new Error(earlyEndMessage(modelId, provider), { cause: error });
        const reported = format.readThrown?.(error);
        throw reported?.code === undefined ? failure : withReplyError(failure, reported);
      }
      if (next.done) {
        parser.end(decoder.decode());
        break;
      }
      parser.push(decodeChunk(next.value, decoder, modelId, provider));
    }
    if (finishReason === undefined) throw new Error(earlyEndMessage(modelId, provider));
    return format.reply({ content, reasoning, finishReason, usage });
  } finally {
    clearTimeout(totalTimer);
    clearTimeout(waitTimer);
    signal?.removeEventListener("abort", onCancel);
    if (reader === undefined) {
      // The binding takes no signal, so a stream it returns after a deadline or cancellation is closed when it comes.
      opening.then((late) => (isReadableStream(late) ? late.cancel().catch(() => undefined) : undefined)).catch(() => undefined);
    } else {
      reader.cancel().catch(() => undefined);
      try {
        reader.releaseLock();
      } catch {
        // A runtime that won't release a lock with a read pending keeps it; the stream is cancelled either way.
      }
    }
    controller.abort();
  }
}

/** Calls `onData` with the data of each complete server-sent event, whatever the text's chunking. */
function createSseParser(onData: (data: string) => void): { push(text: string): void; end(text: string): void } {
  let buffer = "";
  let data: string[] = [];
  const line = (text: string): void => {
    if (text === "") {
      if (data.length > 0) onData(data.join("\n"));
      data = [];
    } else if (text.startsWith("data:")) {
      data.push(text.slice(text.startsWith("data: ") ? 6 : 5));
    }
    // Comments such as keep-alives, and the event, id and retry fields, carry no reply text.
  };
  const push = (text: string): void => {
    buffer += text;
    let start = 0;
    for (const match of buffer.matchAll(/\r\n|\r|\n/g)) {
      // A "\r" at the end may be the first half of a "\r\n" split across chunks.
      if (match[0] === "\r" && match.index === buffer.length - 1) break;
      line(buffer.slice(start, match.index));
      start = match.index + match[0].length;
    }
    buffer = buffer.slice(start);
  };
  return {
    push,
    // The last event may lack its closing blank line.
    end(text) {
      push(text);
      if (buffer !== "") line(buffer.replace(/\r$/, ""));
      buffer = "";
      line("");
    },
  };
}

/** Usage can come in several cumulative frames, and a later partial one can carry smaller numbers: keep each count's largest. */
function largestUsage(earlier: unknown, next: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = isRecord(earlier) ? { ...earlier } : {};
  for (const [key, value] of Object.entries(next)) {
    const before = merged[key];
    if (typeof value === "number" && typeof before === "number") merged[key] = Math.max(value, before);
    else if (isRecord(value) && isRecord(before)) merged[key] = largestUsage(before, value);
    else if (value !== null && value !== undefined) merged[key] = value;
  }
  return merged;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseChunk(data: string, modelId: string, provider: string): unknown {
  try {
    return JSON.parse(data) as unknown;
  } catch {
    const preview = data.length > 200 ? `${data.slice(0, 200)}...` : data;
    // The frame may hold model output, so it goes on its own line, which translation outcomes leave out.
    throw new Error(`[polystella] unexpected ${provider} stream frame (model="${modelId}")\n${preview}`);
  }
}

/** A frame that reports an error instead of a reply, so the reply fails with that error, not as cut short. */
function throwIfErrorFrame(failure: unknown, modelId: string, format: StreamFormat): void {
  if (failure === undefined || failure === null) return;
  const detail = JSON.stringify(failure);
  const preview = detail.length > 300 ? `${detail.slice(0, 300)}...` : detail;
  const options = format.isUnavailable?.(failure) === true ? { cause: new ModelUnavailableError(modelId) } : undefined;
  const error = new Error(`[polystella] ${format.provider} stream reported an error (model="${modelId}"): ${preview}`, options);
  throw withReplyError(error, format.readError(failure));
}

function decodeChunk(value: unknown, decoder: TextDecoder, modelId: string, provider: string): string {
  if (typeof value === "string") return value;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return decoder.decode(value, { stream: true });
  throw new Error(`[polystella] unexpected ${provider} stream chunk (model="${modelId}"): not text or bytes`);
}

function earlyEndMessage(modelId: string, provider: string): string {
  return `[polystella] ${provider} stream ended before the model finished its reply (model="${modelId}"); the partial reply was not used`;
}

/** Keeps `ProviderTimeoutError`'s type, so hosts treat every deadline as a timeout and it stays retriable. */
function deadlineError(timeoutMs: number, detail: string): ProviderTimeoutError {
  return Object.assign(new ProviderTimeoutError(timeoutMs), { message: `[polystella] the model did not answer ${detail}` });
}

function startTimer(ms: number, onTimeout: () => void): ReturnType<typeof setTimeout> {
  const timer = setTimeout(onTimeout, Math.min(ms, MAX_TIMER_MS));
  // Node returns an object; unref'd, a pending deadline never keeps the process alive. Workers return a number.
  const unref = property(timer, "unref");
  if (typeof unref === "function") unref.call(timer);
  return timer;
}

function isReadableStream(value: unknown): value is ReadableStream<unknown> {
  return typeof property(value, "getReader") === "function";
}

function property(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}
