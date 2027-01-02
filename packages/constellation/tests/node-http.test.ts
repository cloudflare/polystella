import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { Agent, type IncomingHttpHeaders, type Server, createServer, request } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { type NodeHandlerOptions, nodeHandler, sqlite } from "../src/node/index.js";
import { type Constellation, createConstellation, devIdentity, memorySnapshots, passkeys } from "../src/server/index.js";
import { TRANSLATION_STATUS } from "../src/server/handler.js";
import openapi from "../openapi.json" with { type: "json" };
import { GLOBAL, previewing, readingEverything } from "./fixtures.js";
import { problemsOf } from "./scenarios/conforming.js";
import { translationApp } from "./translate-app.js";

const ORIGIN = "https://glossary.test";
// The UI sits next to a secret file that traversal attempts must never reach.
const web = mkdtempSync(join(tmpdir(), "constellation-web-"));
writeFileSync(join(web, "package.json"), "SECRET");
const ui = join(web, "ui");
mkdirSync(join(ui, "assets"), { recursive: true });
writeFileSync(join(ui, "index.html"), "<!doctype html><title>Constellation</title>");
writeFileSync(join(ui, "assets", "app.js"), "console.log('app');");
mkdirSync(join(ui, "reference", "translate"), { recursive: true });
mkdirSync(join(ui, "reference", "_astro"));
mkdirSync(join(ui, "reference", "empty"));
// A web app folder from before the reference existed.
const bare = join(web, "bare");
mkdirSync(bare);
writeFileSync(join(bare, "index.html"), "<!doctype html><title>Bare</title>");
writeFileSync(join(ui, "reference", "index.html"), "<!doctype html><title>Reference</title>");
writeFileSync(join(ui, "reference", "translate", "index.html"), "<!doctype html><title>Translate</title>");
writeFileSync(join(ui, "reference", "_astro", "page.js"), "console.log('page');");
// Another name for the same folder, as Windows gives it a short one.
symlinkSync(join(ui, "reference"), join(ui, "REFERE~1"), "junction");

const app = readingEverything(previewing(createConstellation))({
  db: sqlite(),
  snapshots: memorySnapshots(),
  identity: devIdentity({ email: "a@example.com" }),
  admins: ["a@example.com"],
});

const servers: Server[] = [];
afterAll(() => Promise.all(servers.map((server) => new Promise((done) => server.close(done)))));

async function listen(options: Partial<NodeHandlerOptions> = {}): Promise<number> {
  const server = createServer(nodeHandler({ app, origin: ORIGIN, ui, ...options }));
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return (server.address() as AddressInfo).port;
}

const main = await listen();

function call(path: string, init: { method?: string; headers?: Record<string, string>; body?: string; port?: number } = {}) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((done, fail) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: init.port ?? main,
        path,
        method: init.method ?? "GET",
        headers: init.headers,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", fail);
    req.end(init.body);
  });
}

describe("nodeHandler", () => {
  it("serves index.html at /, uncached and unframeable", async () => {
    for (const path of ["/", "/?from=mail", "/index.html"]) {
      const res = await call(path);
      expect(res.status, path).toBe(200);
      expect(res.body).toContain("<title>Constellation</title>");
      expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(res.headers["cache-control"]).toBe("no-cache");
      expect(res.headers["x-frame-options"]).toBe("DENY");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
    }
  });

  it("404s an address there is nothing at, also for a browser that opens it as a page", async () => {
    for (const path of [
      "/some/page",
      "/glossaries/bookshop/default.json",
      "/reference/no/such/page",
      "/%61pi/v1/openapi.json",
      "/%",
      "/%00",
    ]) {
      const browser = { accept: "text/html,*/*;q=0.8", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
      for (const headers of [browser, { accept: "*/*" }] as Record<string, string>[]) {
        for (const method of ["GET", "HEAD"]) {
          const res = await call(path, { method, headers });
          expect(res.status, `${method} ${path}`).toBe(404);
          expect(res.body, path).toBe(method === "HEAD" ? "" : '{"error":"Not found"}');
        }
      }
    }
  });

  it("answers HEAD without a body", async () => {
    const res = await call("/", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.body).toBe("");
  });

  it("serves assets with an immutable cache, and 404s missing ones instead of the app", async () => {
    const res = await call("/assets/app.js");
    expect(res.status).toBe(200);
    expect(res.body).toBe("console.log('app');");
    expect(res.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(res.headers["x-frame-options"]).toBeUndefined();

    for (const path of ["/assets/missing.js", "/assets/..%2f", "/assets/..%2findex.html", "/assets/%2e%2e%2findex.html"]) {
      const missing = await call(path);
      expect(missing.status, path).toBe(404);
      expect(missing.body, path).not.toContain("<title>");
    }
  });

  it("serves the API reference's pages and files, and sends /reference to /reference/", async () => {
    for (const [path, title] of [
      ["/reference/", "Reference"],
      ["/reference/translate/", "Translate"],
      ["/reference/translate", "Translate"],
    ] as const) {
      const res = await call(path);
      expect(res.body, path).toContain(`<title>${title}</title>`);
      expect(res.headers["cache-control"]).toBe("no-cache");
      expect(res.headers["x-frame-options"]).toBe("DENY");
    }
    const redirect = await call("/reference?x=1");
    expect(redirect.status).toBe(307);
    expect(redirect.headers.location).toBe("/reference/?x=1");

    const script = await call("/reference/_astro/page.js");
    expect(script.body).toBe("console.log('page');");
    expect(script.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    for (const path of ["/reference/_astro/missing.js", "/reference/_nimbus/missing.css"]) {
      expect((await call(path)).status, path).toBe(404);
    }
  });

  it("answers 404 for everything under /reference when the reference is off, however the path is written", async () => {
    const port = await listen({ reference: false });
    for (const path of [
      "/reference",
      "/reference/",
      "/reference/translate/",
      "/reference/index.html",
      "/reference/_astro/page.js",
      "/reference/no/such/page",
      "//reference/",
      "/%72eference/",
      "/Reference/",
      "/REFERENCE/index.html",
      "/reference%2findex.html",
      "/assets/..%2freference/",
      "/REFERE~1/",
      "/REFERE~1/_astro/page.js",
    ]) {
      const res = await call(path, { port });
      expect(res.status, path).toBe(404);
      expect(res.body, path).not.toContain("<title>");
    }
    expect((await call("/", { port })).body).toContain("<title>Constellation</title>");
  });

  it("answers HEAD on reference paths with the headers of GET and no body", async () => {
    for (const path of ["/reference/translate/", "/reference/_astro/page.js"]) {
      const get = await call(path);
      const head = await call(path, { method: "HEAD" });
      expect(head.status, path).toBe(200);
      expect(head.body, path).toBe("");
      for (const name of ["content-type", "content-length", "cache-control", "x-frame-options"]) {
        expect(head.headers[name], `${path} ${name}`).toBe(get.headers[name]);
      }
    }
    const redirect = await call("/reference", { method: "HEAD" });
    expect([redirect.status, redirect.headers.location]).toEqual([307, "/reference/"]);
    const off = await call("/reference/translate/", { method: "HEAD", port: await listen({ reference: false }) });
    expect(off.status).toBe(404);
  });

  it("404s a folder without index.html", async () => {
    for (const path of ["/assets/", "/reference/empty/", "/reference/_astro/", "/reference/_nimbus/"]) {
      expect((await call(path)).status, path).toBe(404);
    }
  });

  it("404s the reference of a web app folder without one", async () => {
    const on = await listen({ ui: bare });
    const off = await listen({ ui: bare, reference: false });
    for (const path of ["/reference/", "/reference/translate/"]) {
      for (const port of [on, off]) expect((await call(path, { port })).status, path).toBe(404);
    }
    for (const port of [on, off]) {
      expect((await call("/reference", { port })).status).toBe(port === on ? 307 : 404);
      expect((await call("/reference/_astro/page.js", { port })).status).toBe(404);
      expect((await call("/", { port })).body).toContain("<title>Bare</title>");
    }
  });

  it("404s other methods on reference paths, without redirecting", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      for (const path of ["/reference", "/reference/", "/reference/translate/", "/reference/_astro/page.js"]) {
        const res = await call(path, { method });
        expect(res.status, `${method} ${path}`).toBe(404);
        expect(res.headers.location, `${method} ${path}`).toBeUndefined();
        expect(res.body, `${method} ${path}`).not.toContain("<title>");
      }
    }
  });

  it("404s other methods on app paths", async () => {
    expect((await call("/", { method: "POST", body: "x" })).status).toBe(404);
  });

  it("never serves files outside the ui directory", async () => {
    for (const path of [
      "/../package.json",
      "/%2e%2e/package.json",
      "/%2E%2E/package.json",
      "/..%2fpackage.json",
      "/%2e%2e%2fpackage.json",
      "/assets/..%2f..%2fpackage.json",
      "/..%5cpackage.json",
      "/%00",
      "/%zz",
    ]) {
      const res = await call(path);
      expect(res.body, path).not.toContain("SECRET");
      expect([200, 400, 404], path).toContain(res.status);
    }
  });

  it("refuses absolute-form targets", async () => {
    const res = await call("http://evil.example/api/state");
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: expect.any(String) });
  });

  it("passes /api/ to the app, as JSON reads and writes", async () => {
    const state = await call("/api/state");
    expect(state.status).toBe(200);
    expect(state.headers["content-type"]).toMatch(/^application\/json/);

    const write = await call("/api/drafts", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ items: [{ after: { kind: "readme", value: { scope: GLOBAL, body: "Hello" } }, base: null }] }),
    });
    expect(write.status).toBe(200);
    expect(write.body).toContain("Hello");
  });

  it("answers unknown API paths with JSON 404, not the app", async () => {
    const res = await call("/api/nope");
    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
  });

  it("answers a TRACE, which a Request can't be, like any other method no route takes", async () => {
    const known = await call("/health", { method: "TRACE" });
    expect([known.status, known.headers.allow]).toEqual([405, "GET, HEAD"]);
    expect((await call("/api/nope", { method: "TRACE" })).status).toBe(404);
  });

  it("refuses a body over the cap like any other request, whether or not its length is known", async () => {
    const statuses: number[] = [];
    const logging = readingEverything(previewing(createConstellation))({
      db: sqlite(),
      snapshots: memorySnapshots(),
      identity: devIdentity({ email: "a@example.com" }),
      admins: ["a@example.com"],
      log: ({ status }) => statuses.push(status),
    });
    const port = await listen({ app: logging, maxBodyBytes: 100 });
    const json = { "content-type": "application/json" };
    // Larger than what the sockets hold, so a client cut off too early never sees the answer.
    const body = "x".repeat(20_000_000);
    for (const headers of [json, { ...json, "transfer-encoding": "chunked" }]) {
      const res = await call("/api/drafts", { port, method: "POST", headers, body });
      expect(res.status).toBe(413);
      expect(res.headers.connection).toBe("close");
      expect(JSON.parse(res.body)).toEqual({
        error: "The request has more than 100 bytes. Send less at a time",
        requestId: res.headers["x-request-id"],
      });
    }
    expect(statuses).toEqual([413, 413]);
    const fits = await call("/api/drafts", { port, method: "POST", headers: json, body: JSON.stringify("x".repeat(98)) });
    expect(fits.status).toBe(400);
  });

  it("closes the connection of an upload that goes on after it was refused", async () => {
    const port = await listen({ maxBodyBytes: 100 });
    const headers = { "content-type": "application/json", "transfer-encoding": "chunked" };
    const req = request({ host: "127.0.0.1", port, path: "/api/drafts", method: "POST", headers });
    const upload = setInterval(() => req.write("x".repeat(1000)), 20);
    const closed = new Promise<void>((done) => req.on("error", () => undefined).on("close", done));
    const status = await new Promise((done) => req.on("response", (res) => done(res.resume().statusCode)));
    expect(status).toBe(413);
    await closed;
    clearInterval(upload);
  });

  it("closes a refused upload that stops sending without closing, as it closes one that never stops", async () => {
    const port = await listen({ maxBodyBytes: 100 });
    const server = servers.at(-1) as Server;
    const head = "POST /api/drafts HTTP/1.1\r\nhost: a\r\ncontent-type: application/json\r\ncontent-length: 100000000\r\n\r\n";
    const started = Date.now();
    const closing = Array.from({ length: 5 }, async () => {
      const socket = connect(port, "127.0.0.1").on("error", () => undefined);
      let answer = "";
      socket.on("data", (chunk) => (answer += String(chunk)));
      socket.write(head + "x".repeat(1000));
      await new Promise((done) => socket.on("close", done));
      expect(answer.startsWith("HTTP/1.1 413")).toBe(true);
    });
    await Promise.all(closing);
    // It waits for the rest of the upload for a moment, and no longer.
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(await new Promise((done) => server.getConnections((_, count) => done(count)))).toBe(0);
  });

  it("never cancels a request whose caller is still there, on a connection that serves many", async () => {
    const signals: AbortSignal[] = [];
    const stub = {
      async fetch(request: Request) {
        signals.push(request.signal);
        return new Response(await request.text());
      },
    } as Constellation;
    const port = await listen({ app: stub });
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const sockets = new Set<unknown>();
    for (let i = 0; i < 20; i++) {
      const echoed = await new Promise<string>((done, fail) => {
        const req = request({ host: "127.0.0.1", port, path: "/api/echo", method: "POST", agent }, (res) => {
          sockets.add(res.socket);
          let body = "";
          res.setEncoding("utf8").on("data", (chunk: string) => (body += chunk));
          res.on("end", () => done(body));
        });
        req.on("error", fail).end(`body ${i}`);
      });
      expect(echoed).toBe(`body ${i}`);
    }
    await new Promise((done) => setTimeout(done, 20));
    agent.destroy();
    expect(sockets.size).toBe(1);
    expect(signals.map((signal) => signal.aborted)).toEqual(Array<boolean>(20).fill(false));
  });

  it("cancels a translation's calls and starts no more when the caller hangs up", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    let fourth: () => void = () => undefined;
    const full = new Promise<void>((done) => (fourth = done));
    const locales = ["cs-CZ", "da-DK", "el-GR", "fi-FI", "hu-HU", "sv-SE"];
    let answers = false;
    const translation = await translationApp(locales, () => ({
      modelId: "alpha",
      translate: (_system, _prompt, signal) => {
        if (answers) return Promise.resolve("@@1@@\nBonjour\n");
        signals.push(signal);
        if (signals.length === 4) fourth();
        return new Promise((_, fail) => signal?.addEventListener("abort", () => fail(signal.reason as Error)));
      },
    }));
    const { body, ...init } = translation.request({ content: "Hello", targetLocales: locales });
    init.headers["idempotency-key"] = "order-1";
    const port = await listen({ app: translation.app });
    const req = request({ host: "127.0.0.1", port, path: "/api/v1/translate", ...init });
    req.on("error", () => undefined).end(body);
    await full;
    expect(signals.map((signal) => signal?.aborted)).toEqual([false, false, false, false]);
    req.destroy();
    await vi.waitFor(() => expect(translation.records).toMatchObject([{ status: "cancelled", usage: { calls: 4, complete: false } }]));
    await new Promise((done) => setTimeout(done, 50));
    expect(signals.map((signal) => signal?.aborted)).toEqual([true, true, true, true]);
    // The key is free again, so a retry runs.
    answers = true;
    const retry = await call("/api/v1/translate", { ...init, body, port });
    expect(JSON.parse(retry.body)).toMatchObject({ status: "success" });
    expect(retry.body).not.toContain("replayOf");
  });

  it("answers a translation request over a socket as app.fetch does, whether it translates or refuses", async () => {
    const translation = await translationApp(["fr-FR"], () => ({
      modelId: "alpha",
      translate: async (_system, prompt) => `@@1@@\nTraduit : ${prompt.split(/^@@1@@$/m)[1]?.trim()}\n`,
    }));
    const port = await listen({ app: translation.app });
    for (const [targetLocale, status] of [
      ["fr-FR", 200],
      ["de-DE", TRANSLATION_STATUS.TARGET_NOT_AVAILABLE],
    ] as const) {
      // Characters of more than one byte, so both directions have to decode them.
      const body = { content: "Café « déjà » 📚", targetLocales: [targetLocale] };
      const direct = await translation.translate(body);
      const sent = await call("/api/v1/translate", { ...translation.request(body), port });
      const { requestId: _directId, ...expected } = (await direct.json()) as Record<string, unknown>;
      const { requestId, ...answer } = JSON.parse(sent.body) as Record<string, unknown>;
      expect([direct.status, sent.status]).toEqual([status, status]);
      expect(answer).toEqual(expected);
      expect(requestId).toBe(sent.headers["x-request-id"]);
    }
  });

  it("keeps every Set-Cookie header, sees the configured origin, and hides internal errors", async () => {
    const seen: string[] = [];
    const stub = {
      async fetch(request: Request) {
        seen.push(request.url);
        if (request.url.endsWith("/boom")) throw new Error("database password is hunter2");
        const headers = new Headers();
        headers.append("set-cookie", "a=1; Path=/");
        headers.append("set-cookie", "b=2; Path=/");
        return new Response("ok", { headers });
      },
    } as Constellation;
    const port = await listen({ app: stub });
    const res = await call("/api/cookies?x=1", { port, headers: { host: "evil.example" } });
    expect(res.headers["set-cookie"]).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    expect(seen).toEqual([`${ORIGIN}/api/cookies?x=1`]);

    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = await call("/api/boom", { port });
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
    expect(boom.status).toBe(500);
    expect(boom.body).not.toContain("hunter2");
    expect(JSON.parse(boom.body)).toEqual({ error: expect.any(String) });
  });

  it("passes /health and /ready to the app, with a request id on every answer", async () => {
    for (const [path, status] of [
      ["/health", "ok"],
      ["/ready", "ready"],
    ]) {
      const res = await call(path ?? "");
      expect(JSON.parse(res.body)).toEqual({ status });
      expect(res.headers["x-request-id"]).toEqual(expect.any(String));
      const head = await call(path ?? "", { method: "HEAD" });
      expect(head).toMatchObject({ status: 200, body: "" });
      expect(head.headers["x-request-id"]).not.toBe(res.headers["x-request-id"]);
    }
  });

  describe("what the OpenAPI document says", () => {
    /** An answer of `call`, as a `Response` for `problemsOf`. */
    const asResponse = ({ status, headers, body }: Awaited<ReturnType<typeof call>>): Response =>
      new Response(body, {
        status,
        headers: Object.entries(headers).flatMap(([name, value]) => (typeof value === "string" ? [[name, value]] : [])),
      });

    it("serves the document, also to HEAD, the same as openapi.json", async () => {
      const path = "/api/v1/openapi.json";
      const res = await call(path);
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toMatch(/^application\/json/);
      expect(res.headers["x-request-id"]).toEqual(expect.any(String));
      expect(JSON.parse(res.body)).toEqual(openapi);
      const head = await call(path, { method: "HEAD" });
      expect(head).toMatchObject({ status: 200, body: "" });
      expect(head.headers["content-type"]).toBe(res.headers["content-type"]);
      expect(head.headers["x-request-id"]).toEqual(expect.any(String));
    });

    it("answers a body over the cap as the document says", async () => {
      const translation = await translationApp(["fr-FR"], () => ({ modelId: "alpha", translate: async () => "" }));
      const port = await listen({ app: translation.app, maxBodyBytes: 100 });
      const path = "/api/v1/translate";
      const init = translation.request({ content: "x".repeat(1000), targetLocales: ["fr-FR"] });
      const res = await call(path, { ...init, port });
      expect(res.status).toBe(413);
      expect(JSON.parse(res.body)).toMatchObject({ code: "REQUEST_TOO_LARGE", requestId: res.headers["x-request-id"] });
      const sent = new Request(`${ORIGIN}${path}`, init);
      expect(await problemsOf(sent, asResponse(res))).toEqual([]);
    });
  });

  it("answers HEAD on API paths without a body", async () => {
    const res = await call("/api/state", { method: "HEAD" });
    expect(res.body).toBe("");
  });

  it("keeps a double-slash path on the configured origin", async () => {
    const seen: string[] = [];
    const stub = {
      async fetch(request: Request) {
        seen.push(request.url);
        return new Response("ok");
      },
    } as Constellation;
    const port = await listen({ app: stub });
    expect((await call("/api//evil.example/x", { port })).status).toBe(200);
    expect(seen).toEqual([`${ORIGIN}/api//evil.example/x`]);
    expect((await call("//evil.example/x", { port })).status).toBe(404);
    expect(seen).toHaveLength(1);
  });

  it("passes a passkey app's session cookie through to the browser", async () => {
    const real = readingEverything(previewing(createConstellation))({
      db: sqlite(),
      snapshots: memorySnapshots(),
      identity: passkeys({ origin: ORIGIN }),
      admins: ["a@example.com"],
    });
    const port = await listen({ app: real });
    const out = await call("/api/auth/sign-out", { port, method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(out.status).toBe(200);
    expect(out.headers["set-cookie"]).toEqual([
      expect.stringMatching(/^__Host-constellation-session=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0; Secure$/),
    ]);
    expect(JSON.parse((await call("/api/auth/status", { port })).body)).toEqual({ setup: true });
  });
});
