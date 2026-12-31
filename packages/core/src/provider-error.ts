import { isPermanentProviderError } from "./translator.js";

/**
 * - `busy`: a rate limit, a used-up allowance or no capacity. The same request can work later.
 * - `down`: an outage, a timeout or a lost connection. The same request can work later.
 * - `refused`: the same request will fail again until something about it, the account or the model changes.
 */
export type ProviderErrorKind = "busy" | "down" | "refused";

/** Why a provider call failed, for a program to act on. It never holds text from the request or the reply. */
export interface ProviderErrorInfo {
  kind: ProviderErrorKind;
  /** The HTTP status; 200 for an error reported inside a reply. Absent without an HTTP answer and for a call the Workers AI binding rejects. */
  status?: number | undefined;
  /** The provider's own code: a Workers AI error number, such as `"3036"`, or a documented Anthropic error type, such as `"overloaded_error"`. */
  code?: string | undefined;
  /** How long the provider asked to wait, from `Retry-After`. It is passed on as sent, so cap it before using it. */
  retryAfterMs?: number | undefined;
}

/**
 * Why the provider call behind `error` failed, or `undefined` when `error` is about something else, such as cancellation
 * or an unusable reply. A custom translator gives it by setting `providerError` on the error it throws; a field there
 * that isn't what `ProviderErrorInfo` says is left out.
 */
export function providerErrorInfo(error: unknown): ProviderErrorInfo | undefined {
  const given = typeof error === "object" && error !== null && "providerError" in error ? readInfo(error.providerError) : undefined;
  if (given !== undefined) return given;
  if (isPermanentProviderError(error)) return { kind: "refused" };
  return error instanceof Error && error.name === "ProviderTimeoutError" ? { kind: "down" } : undefined;
}

const KINDS: readonly ProviderErrorKind[] = ["busy", "down", "refused"];

function readInfo(value: unknown): ProviderErrorInfo | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { kind: given, status, code, retryAfterMs }: Partial<Record<keyof ProviderErrorInfo, unknown>> = value;
  const kind = KINDS.find((known) => known === given);
  if (kind === undefined) return undefined;
  return {
    kind,
    ...(typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
    ...(typeof code === "string" ? { code } : {}),
    ...(typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? { retryAfterMs } : {}),
  };
}

/** Adds `info` to `error` itself, so its class, message and identity stay. An error that already has some keeps it. Not public. */
export function withProviderError<E>(error: E, info: ProviderErrorInfo): E {
  if (typeof error === "object" && error !== null && !("providerError" in error) && Object.isExtensible(error)) {
    Object.defineProperty(error, "providerError", { value: info, enumerable: false });
  }
  return error;
}
