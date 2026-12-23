import { Buffer } from "node:buffer";
import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { type Constellation, HttpError } from "../server/index.js";

const UI = fileURLToPath(new URL("../ui/", import.meta.url));
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function urlOf(req: IncomingMessage, origin: string): URL {
  const target = req.url ?? "/";
  // The configured origin, not the Host header or an absolute-form target, decides the URL the app sees.
  if (!target.startsWith("/")) throw new HttpError(400, "Send a path, not a full URL");
  return new URL(`${new URL(origin).origin}${target}`);
}

/** A node:http request as a fetch Request on `origin`, with the body capped at `maxBodyBytes`. */
export async function toRequest(req: IncomingMessage, origin: string, maxBodyBytes = 16 * 1024 * 1024): Promise<Request> {
  const url = urlOf(req, origin);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, item);
  }
  const method = req.method ?? "GET";
  if (method === "GET" || method === "HEAD") return new Request(url, { method, headers });
  const tooLarge = () => new HttpError(413, `Send at most ${maxBodyBytes} bytes`);
  if (Number(req.headers["content-length"]) > maxBodyBytes) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBodyBytes) throw tooLarge();
    chunks.push(chunk as Buffer);
  }
  return new Request(url, { method, headers, body: Buffer.concat(chunks) });
}

/** Writes a fetch Response to a node:http response. */
export async function send(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") res.setHeader(name, value);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) res.setHeader("set-cookie", cookies);
  const body = Buffer.from(await response.arrayBuffer());
  res.end(res.req.method === "HEAD" ? undefined : body);
}

function sendError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify({ error: message }));
}

export interface NodeHandlerOptions {
  app: Constellation;
  /** The public origin people open, such as https://glossary.example.com. */
  origin: string;
  /** The web app's directory; defaults to the packaged dist/ui. */
  ui?: string | undefined;
  maxBodyBytes?: number | undefined;
}

/** A node:http request listener serving the API, bundles and the web app. */
export function nodeHandler({
  app,
  origin,
  ui = UI,
  maxBodyBytes,
}: NodeHandlerOptions): (req: IncomingMessage, res: ServerResponse) => void {
  const root = resolve(ui);

  async function fileAt(pathname: string): Promise<string | undefined> {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return undefined;
    }
    const file = resolve(root, `.${decoded}`);
    if (decoded.includes("\0") || !file.startsWith(root + sep)) return undefined;
    return (await stat(file).catch(() => undefined))?.isFile() ? file : undefined;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { pathname } = urlOf(req, origin);
    if (pathname.startsWith("/api/") || pathname.startsWith("/glossaries/") || pathname === "/health" || pathname === "/ready") {
      return send(res, await app.fetch(await toRequest(req, origin, maxBodyBytes)));
    }
    const asset = pathname.startsWith("/assets/");
    const file =
      req.method === "GET" || req.method === "HEAD"
        ? ((await fileAt(pathname)) ?? (asset ? undefined : await fileAt("/index.html")))
        : undefined;
    if (file === undefined) return sendError(res, 404, "Not found");
    const html = extname(file) === ".html";
    const body = await readFile(file);
    res.writeHead(200, {
      "content-type": TYPES[extname(file)] ?? "application/octet-stream",
      "content-length": body.length,
      "x-content-type-options": "nosniff",
      ...(asset ? { "cache-control": "public, max-age=31536000, immutable" } : html ? { "cache-control": "no-cache" } : {}),
      ...(html ? { "x-frame-options": "DENY" } : {}),
    });
    res.end(req.method === "HEAD" ? undefined : body);
  }

  return (req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (error instanceof HttpError && error.status >= 400 && error.status < 500) return sendError(res, error.status, error.message);
      console.error(error);
      sendError(res, 500, "Something went wrong");
    });
  };
}
