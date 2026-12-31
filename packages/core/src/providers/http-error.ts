import { ModelUnavailableError } from "../model-unavailable.js";
import { withProviderError, type ProviderErrorInfo, type ProviderErrorKind } from "../provider-error.js";
import { isOutputExhaustedError, isPermanentProviderError, PermanentProviderError } from "../translator.js";

const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 404, 422]);

/** The provider's own code in an error it reported, and the kind when that code is a known one. */
export interface ReportedError {
  code?: string;
  kind?: ProviderErrorKind;
}

/** The model a request named, and how its provider's error body is read. */
export interface ErrorBodyReader {
  modelId: string;
  /** Whether the body confirms that model is unavailable. */
  isUnavailable(body: unknown): boolean;
  read(body: unknown): ReportedError;
}

/**
 * The status picks the class as always. When the body confirms the model is unavailable, the error's `cause` is a
 * `ModelUnavailableError`, so a fallback chain moves on while a call without one behaves as before.
 */
export async function createProviderHttpError(
  providerName: string,
  response: Response,
  signal: AbortSignal | undefined,
  reader: ErrorBodyReader,
): Promise<Error> {
  const { status } = response;
  const text = await response.text().catch(() => "");
  signal?.throwIfAborted();
  const message = `[polystella] ${providerName} request failed: ${status} ${response.statusText}${text ? `\n${text}` : ""}`;
  const body = parseBody(text);
  const options = reader.isUnavailable(body) ? { cause: new ModelUnavailableError(reader.modelId) } : undefined;
  const error = PERMANENT_HTTP_STATUSES.has(status) ? new PermanentProviderError(message, options) : new Error(message, options);
  const retryAfterMs = readRetryAfter(response.headers.get("retry-after"));
  const info: ProviderErrorInfo = { kind: kindOfStatus(status), status, ...reader.read(body) };
  return withProviderError(error, retryAfterMs === undefined ? info : { ...info, retryAfterMs });
}

/**
 * Runs one request and marks whatever it throws without provider data as `down`: a timeout, a lost connection or a
 * reply that can't be read. `read` finds a code in errors thrown by someone else. Cancellation is not marked, nor an
 * error whose class already says what happened, which an injected `fetch` or binding can throw.
 */
export async function markFailure<T>(
  signal: AbortSignal | undefined,
  request: () => Promise<T>,
  read?: ((error: unknown) => ReportedError) | undefined,
): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (signal?.aborted === true || isPermanentProviderError(error) || isOutputExhaustedError(error)) throw error;
    throw withProviderError(error, { kind: "down", ...read?.(error) });
  }
}

/** An error the provider reported inside a reply it answered with 200. */
export function withReplyError<E>(error: E, reported: ReportedError): E {
  return withProviderError(error, { kind: "down", status: 200, ...reported });
}

function kindOfStatus(status: number): ProviderErrorKind {
  if (status === 425 || status === 429 || status === 529) return "busy";
  // A request timeout (408) and a conflict (409) can pass, unlike every other 4xx.
  return status >= 400 && status < 500 && status !== 408 && status !== 409 ? "refused" : "down";
}

/** `Retry-After` in milliseconds, from seconds or an HTTP date; a date in the past is 0. */
function readRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  // `Date.parse` reads almost anything, such as "-5", so only the HTTP date forms get there. The oldest one, asctime, has no "GMT".
  const ms = /^\d+$/.test(value)
    ? Number(value) * 1000
    : /^[A-Za-z]+(?:, .+ GMT| [A-Za-z]+ .+ \d{4})$/.test(value)
      ? Math.max(0, Date.parse(value.endsWith("GMT") ? value : `${value} GMT`) - Date.now())
      : Number.NaN;
  return Number.isSafeInteger(ms) ? ms : undefined;
}

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
