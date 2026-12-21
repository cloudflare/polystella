import { ModelUnavailableError } from "../model-unavailable.js";
import { PermanentProviderError } from "../translator.js";

const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 404, 422]);

/** The model a request named, and how its provider's error body confirms that model is unavailable. */
export interface ModelErrorCheck {
  modelId: string;
  isUnavailable(body: unknown): boolean;
}

/**
 * The status picks the class as always. When the body confirms the model is unavailable, the error's `cause` is a
 * `ModelUnavailableError`, so a fallback chain moves on while a call without one behaves as before.
 */
export async function createProviderHttpError(
  providerName: string,
  response: Response,
  signal?: AbortSignal | undefined,
  model?: ModelErrorCheck | undefined,
): Promise<Error> {
  const text = await response.text().catch(() => "");
  signal?.throwIfAborted();
  const message = `[polystella] ${providerName} request failed: ${response.status} ${response.statusText}${text ? `\n${text}` : ""}`;
  const options =
    model !== undefined && model.isUnavailable(parseBody(text)) ? { cause: new ModelUnavailableError(model.modelId) } : undefined;
  return PERMANENT_HTTP_STATUSES.has(response.status) ? new PermanentProviderError(message, options) : new Error(message, options);
}

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
