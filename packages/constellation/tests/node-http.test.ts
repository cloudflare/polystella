import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { type IncomingHttpHeaders, type Server, createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { type NodeHandlerOptions, nodeHandler, sqlite } from "../src/node/index.js";
import { type Constellation, createConstellation, devIdentity, memorySnapshots, passkeys } from "../src/server/index.js";
import { GLOBAL } from "./fixtures.js";

const ORIGIN = "https://glossary.test";
// The UI sits next to a secret file that traversal attempts must never reach.
const web = mkdtempSync(join(tmpdir(), "constellation-web-"));
writeFileSync(join(web, "package.json"), "SECRET");
const ui = join(web, "ui");
mkdirSync(join(ui, "assets"), { recursive: true });
writeFileSync(join(ui, "index.html"), "<!doctype html><title>Constellation</title>");
writeFileSync(join(ui, "assets", "app.js"), "console.log('app');");

const app = createConstellation({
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
      { host: "127.0.0.1", port: init.port ?? main, path, method: init.method ?? "GET", headers: init.headers },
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
  it("serves index.html at / and for deep links, uncached and unframeable", async () => {
    for (const path of ["/", "/some/deep/link", "/index.html"]) {
      const res = await call(path);
      expect(res.status, path).toBe(200);
      expect(res.body).toContain("<title>Constellation</title>");
      expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(res.headers["cache-control"]).toBe("no-cache");
      expect(res.headers["x-frame-options"]).toBe("DENY");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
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

    const missing = await call("/assets/missing.js");
    expect(missing.status).toBe(404);
    expect(missing.body).not.toContain("<title>");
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
      body: JSON.stringify({ items: [{ after: { kind: "readme", value: { scope: GLOBAL, body: "Hello" } } }] }),
    });
    expect(write.status).toBe(200);
    expect(write.body).toContain("Hello");
  });

  it("answers unknown API paths with JSON 404, not the app", async () => {
    const res = await call("/api/nope");
    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
  });

  it("refuses bodies over the cap with 413", async () => {
    const port = await listen({ maxBodyBytes: 100 });
    const res = await call("/api/drafts", {
      port,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(1000),
    });
    expect(res.status).toBe(413);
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
    const page = await call("//evil.example/x", { port });
    expect(page.body).toContain("<title>Constellation</title>");
    expect(seen).toHaveLength(1);
  });

  it("passes a passkey app's session cookie through to the browser", async () => {
    const real = createConstellation({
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
