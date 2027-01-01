import { Buffer } from "node:buffer";
import { once } from "node:events";
import { readFile, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { BodyTooLargeError, MAX_BODY_BYTES } from "../server/http.js";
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

/** The whole body, or undefined once it is over `max` bytes; the rest stays unread. */
async function readBody(req: IncomingMessage, max: number): Promise<Buffer<ArrayBuffer> | undefined> {
  if (Number(req.headers["content-length"]) > max) return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  // Destroying the request would close the socket that still has to carry the refusal.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += (chunk as Buffer).length;
    if (size > max) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * A node:http request as a fetch Request on `origin`. Reading a body over `maxBodyBytes` fails with a 413 `HttpError`, so
 * the app refuses it like any other request. Abort `signal` when the caller leaves: it becomes the request's own.
 */
export async function toRequest(
  req: IncomingMessage,
  origin: string,
  maxBodyBytes = MAX_BODY_BYTES,
  signal?: AbortSignal | undefined,
): Promise<Request> {
  const url = urlOf(req, origin);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, item);
  }
  // A Request can't be a TRACE. No route takes one, so any name that none has gets the same 404 or 405.
  const method = req.method === "TRACE" ? "OTHER" : (req.method ?? "GET");
  // `duplex` is what lets the refusal below be a stream; the DOM's own type leaves it out.
  const init: RequestInit & { duplex: "half" } = { method, headers, duplex: "half", ...(signal ? { signal } : {}) };
  if (method === "GET" || method === "HEAD") return new Request(url, init);
  const body = await readBody(req, maxBodyBytes);
  if (body) return new Request(url, { ...init, body });
  const refused = new ReadableStream({ start: (stream) => stream.error(new BodyTooLargeError(maxBodyBytes)) });
  return new Request(url, { ...init, body: refused });
}

/** How long a refused upload may go on after its answer, before the connection closes. */
const UPLOAD_STOP_MS = 2_000;

/** Writes a fetch Response to a node:http response. */
export async function send(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") res.setHeader(name, value);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) res.setHeader("set-cookie", cookies);
  const body = res.req.method === "HEAD" ? undefined : Buffer.from(await response.arrayBuffer());
  if (res.req.complete) return void res.end(body);
  // The body was over the cap and is still arriving. Closing at once would reset the connection before most clients read
  // the answer, so it goes out first and the upload is thrown away for a moment.
  res.setHeader("connection", "close");
  res.setHeader("content-length", body?.length ?? 0);
  res.write(body ?? "");
  res.req.resume();
  await once(res.req, "close", { signal: AbortSignal.timeout(UPLOAD_STOP_MS) }).catch(() => undefined);
  res.end();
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
  /** Whether the API reference in the web app's `reference` folder is served at /reference/. Defaults to `true`. */
  reference?: boolean | undefined;
  /** The largest request body in bytes. It can only lower the app's own cap of 16 MB, so a higher value changes nothing. */
  maxBodyBytes?: number | undefined;
}

/** A node:http request listener serving the API, bundles and the web app. */
export function nodeHandler({
  app,
  origin,
  ui = UI,
  reference = true,
  maxBodyBytes,
}: NodeHandlerOptions): (req: IncomingMessage, res: ServerResponse) => void {
  const root = resolve(ui);
  const referenceRoot = join(root, "reference");
  // Lower case, since a case-insensitive disk serves /Reference/ from the same folder.
  const within = (path: string, folder: string) => `${path.toLowerCase()}${sep}`.startsWith(`${folder.toLowerCase()}${sep}`);

  /** Where a URL path points inside the web app's folder, or undefined when it points outside. */
  function pathAt(pathname: string): string | undefined {
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return undefined;
    }
    // A climb that is still here was encoded, and /assets/..%2f would be the page under a name that is cached for a year.
    if (decoded.includes("\0") || decoded.split(/[\\/]/).includes("..")) return undefined;
    const path = resolve(root, `.${decoded}`);
    return `${path}${sep}`.startsWith(root + sep) ? path : undefined;
  }

  /** The file at `path`: the file itself, or a folder's index.html. */
  async function fileAt(path: string): Promise<string | undefined> {
    const found = await stat(path).catch(() => undefined);
    if (found?.isDirectory()) return fileAt(join(path, "index.html"));
    return found?.isFile() ? path : undefined;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { pathname, search } = urlOf(req, origin);
    if (pathname.startsWith("/api/") || pathname === "/health" || pathname === "/ready") {
      const caller = new AbortController();
      res.once("close", () => {
        if (!res.writableFinished) caller.abort();
      });
      const request = await toRequest(req, origin, maxBodyBytes, caller.signal);
      return send(res, await app.fetch(request));
    }
    if (req.method !== "GET" && req.method !== "HEAD") return sendError(res, 404, "Not found");
    const path = pathAt(pathname);
    if (!reference && path !== undefined && within(path, referenceRoot)) {
      return sendError(res, 404, "Not found");
    }
    if (pathname === "/reference") {
      res.writeHead(307, { location: `/reference/${search}` });
      return void res.end();
    }
    // Hashed names never change.
    const hashed = pathname.startsWith("/assets/") || pathname.startsWith("/reference/_astro/");
    const file = path === undefined ? undefined : await fileAt(path);
    if (file === undefined) return sendError(res, 404, "Not found");
    // A folder can have other names, such as a short one on Windows, so ask the disk where the file really is.
    if (!reference && within(await realpath(file), await realpath(referenceRoot).catch(() => referenceRoot))) {
      return sendError(res, 404, "Not found");
    }
    const html = extname(file) === ".html";
    const body = await readFile(file);
    res.writeHead(200, {
      "content-type": TYPES[extname(file)] ?? "application/octet-stream",
      "content-length": body.length,
      "x-content-type-options": "nosniff",
      ...(hashed ? { "cache-control": "public, max-age=31536000, immutable" } : html ? { "cache-control": "no-cache" } : {}),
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
