import type { Wait } from "../translation/setup.js";
import { HttpError, object } from "./parse.js";

/** An answer that is JSON text already. */
export const jsonText = (body: string, status = 200, headers: HeadersInit = {}): Response =>
  new Response(body, {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });

export const json = (body: unknown, status = 200, headers: HeadersInit = {}): Response => jsonText(JSON.stringify(body), status, headers);

/** The most any request body may hold. A host or a route can allow less. */
export const MAX_BODY_BYTES = 16 * 1024 * 1024;

export class BodyTooLargeError extends HttpError {
  constructor(readonly max: number) {
    super(413, `The request has more than ${max} bytes. Send less at a time`);
  }
}

async function readText(request: Request, max: number, wait: Wait): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await wait(() => reader.read());
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > max) throw new BodyTooLargeError(max);
    text += decoder.decode(value, { stream: true });
  }
}

/** The body as a JSON object. Reading stops with a 413 as soon as it passes `max` bytes. `wait` can end it earlier. */
export async function readJson(request: Request, max = MAX_BODY_BYTES, wait: Wait = (step) => step()): Promise<Record<string, unknown>> {
  // A JSON content type forces a CORS preflight, so other sites can't post with the user's sign-in cookie.
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) throw new HttpError(415, "Send JSON");
  try {
    return object(JSON.parse(await readText(request, max, wait)), "body");
  } catch (error) {
    // The host may have refused the body by a higher cap of its own, but this is the one the caller has to meet.
    if (error instanceof BodyTooLargeError && error.max > max) throw new BodyTooLargeError(max);
    throw error instanceof HttpError ? error : new HttpError(400, "The body is not valid JSON");
  }
}

export { sha256 } from "../sha256.js";

export const newToken = (): string =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
