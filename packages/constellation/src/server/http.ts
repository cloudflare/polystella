import { HttpError, object } from "./parse.js";

export const json = (body: unknown, status = 200, headers: HeadersInit = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });

export async function readJson(request: Request): Promise<Record<string, unknown>> {
  // A JSON content type forces a CORS preflight, so other sites can't post with the user's sign-in cookie.
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) throw new HttpError(415, "Send JSON");
  try {
    return object(await request.json(), "body");
  } catch (error) {
    throw error instanceof HttpError ? error : new HttpError(400, "The body is not valid JSON");
  }
}

export const sha256 = async (value: string): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

export const newToken = (): string =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
