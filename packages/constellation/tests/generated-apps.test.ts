// Generates both apps with `init` and runs them as written, the Node one as a process and the Workers one in workerd under
// `wrangler dev`, with fake providers, a page of their own and no connection beyond this machine. Needs the built packages, but not
// the web app.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { Entity } from "../src/index.js";
import { fileSnapshots, sqlite } from "../src/node/index.js";
import { init } from "../src/node/init.js";
import { createConstellation, devIdentity } from "../src/server/index.js";
import { migrate } from "../src/server/sql.js";
import { previewing, readingEverything } from "./fixtures.js";

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const WRANGLER = fileURLToPath(new URL("../../../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const ADMIN = "you@example.com";
// Short on purpose: the log masks runs of 32 or more key-like characters, which would hide a leak.
const ANTHROPIC_KEY = "anthropic-test-key";
const CLOUDFLARE_TOKEN = "cloudflare-test-token";
const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
// `init` writes today's date, which the installed runtime may not know yet.
const COMPATIBILITY_DATE = "2026-08-28";

const scratch = mkdtempSync(join(tmpdir(), "constellation-apps-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));

/** Makes every Node process of an app refuse, and report, a connection to anything but this machine. */
const OFFLINE = join(scratch, "offline.mjs");
writeFileSync(
  OFFLINE,
  `
import net from "node:net";
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const [first] = args.flat();
  const { path, host = "localhost" } = typeof first === "object" ? first : { path: typeof first === "string" ? first : undefined, host: args[1] };
  if (!path && !["localhost", "127.0.0.1", "::1"].includes(host)) {
    process.stderr.write("REMOTE CALL " + host + "\\n");
    throw new Error("The test is offline");
  }
  return connect.apply(this, args);
};
`,
);
const NODE_OPTIONS = `--import=${pathToFileURL(OFFLINE).href}`;

/** A generated app that resolves the two packages the way an install would. */
function generate(target: "node" | "workers", name: string = target): string {
  const root = join(scratch, name);
  const scope = join(root, "node_modules/@cloudflare");
  mkdirSync(scope, { recursive: true });
  symlinkSync(PACKAGE, join(scope, "polystella-constellation"));
  symlinkSync(join(PACKAGE, "node_modules/@cloudflare/polystella-core"), join(scope, "polystella-core"));
  const app = join(root, "app");
  init(app, { target, name: "bookshop" });
  return app;
}

/** Publishes a bookshop glossary over `send` and returns a key that may translate it and read it. */
async function seed(send: (path: string, init: RequestInit) => Promise<Response>): Promise<string> {
  const post = async (path: string, body: unknown): Promise<unknown> => {
    const response = await send(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const answer: unknown = await response.json();
    expect(response.status, JSON.stringify(answer)).toBe(200);
    return answer;
  };
  const entities: Entity[] = [
    {
      kind: "project",
      value: {
        id: "bookshop",
        name: "Bookshop",
        locales: ["fr-FR"],
        sourceLocale: "en-GB",
        useShared: { rules: true, dnt: true, terms: true },
        sources: [{ id: "default", name: "Default" }],
      },
    },
    {
      kind: "term",
      value: { id: "t1", scope: { project: "bookshop", source: "all", locale: "fr-FR" }, source: "Basket", translation: "Panier" },
    },
  ];
  const { drafts } = (await post("/api/drafts", { items: entities.map((after) => ({ after, base: null })) })) as { drafts: unknown[] };
  const preview = (await post("/api/preview", { drafts })) as { publish: object };
  await post("/api/publish?answer=overview", { ...preview.publish, note: "" });
  const grants = [{ project: "*", source: "*", locale: "*", permissions: ["translate", "glossary:read"] }];
  const account = (await post("/api/service-accounts", { name: "CI", grants, key: { name: "CI" } })) as { key: { secret: string } };
  return account.key.secret;
}

interface Running {
  url: string;
  /** Everything the process printed so far. */
  output: () => string;
}

const processes: ChildProcess[] = [];
async function stopAll(): Promise<void> {
  await Promise.all(
    processes.splice(0).map((child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise((done) => child.once("exit", done));
      child.kill();
      return exited;
    }),
  );
}
afterEach(stopAll);

/** Starts a server and waits for the line that gives its address. Only `env` reaches it, never the caller's shell. */
function start(args: string[], cwd: string, env: Record<string, string>, ready: RegExp): Promise<Running> {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { PATH: process.env.PATH ?? "", NODE_OPTIONS, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  processes.push(child);
  let output = "";
  return new Promise((resolve, reject) => {
    const read = (chunk: Buffer): void => {
      output += chunk.toString();
      const url = ready.exec(output)?.[1];
      if (url) resolve({ url, output: () => output });
    };
    child.stdout?.on("data", read);
    child.stderr?.on("data", read);
    child.once("exit", (code) => reject(new Error(`exited with ${code}\n${output}`)));
  });
}

async function translate(url: string, key: string, content: string) {
  const response = await fetch(`${url}/api/v1/translate`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ project: "bookshop", content, targetLocales: ["fr-FR"] }),
  });
  const text = await response.text();
  return { status: response.status, headers: JSON.stringify([...response.headers]), text, answer: JSON.parse(text) as unknown };
}

const bundle = (url: string, key: string) =>
  fetch(`${url}/api/v1/glossaries/bookshop/default`, { headers: { authorization: `Bearer ${key}` } });

/** Sends only the given headers, as curl does. Node's own fetch adds some of a browser's, which static assets on Workers look at. */
function curl(url: string, method = "GET", headers: Record<string, string> = {}) {
  return new Promise<{ status: number | undefined; type: string | undefined; allow: string | undefined; body: string }>((done, fail) => {
    const sent = request(url, { method, headers: { accept: "*/*", ...headers } }, (response) => {
      const { statusCode: status, headers: got } = response;
      let body = "";
      response.setEncoding("utf8").on("data", (text: string) => (body += text));
      response.on("end", () => done({ status, type: got["content-type"], allow: got.allow, body }));
    });
    sent.on("error", fail).end();
  });
}

/**
 * Gives an app a page of its own, for only a full build has the web app's files. Its server has to look in `assets`. The Node app
 * with the real ones is in scripts/check-packages.mjs.
 */
function addPage(app: string): void {
  mkdirSync(join(app, "assets"));
  writeFileSync(join(app, "assets/index.html"), "<p>Constellation</p>");
}

/** What the files next to the app must not change: an address the API doesn't have is a 404 and never the web app's page. */
async function checkAddresses(url: string, key: string): Promise<void> {
  const authorization = `Bearer ${key}`;
  const address = `${url}/api/v1/glossaries/bookshop/default`;
  for (const path of ["/glossaries/bookshop/default.json", "/glossaries/bookshop/default@1.json", "/api/nope", "/%61pi/v1/openapi.json"]) {
    for (const headers of [{}, { authorization }] as Record<string, string>[]) {
      const answer = await curl(`${url}${path}`, "GET", headers);
      expect(answer, path).toMatchObject({ status: 404, body: expect.stringContaining('"error":"Not found"') as string });
    }
  }
  expect(await curl(`${address}/releases/1`, "GET", { authorization })).toMatchObject({ status: 200 });
  expect(await curl(address, "HEAD", { authorization })).toMatchObject({ status: 200, type: "application/json; charset=utf-8", body: "" });
  expect(await curl(address, "DELETE")).toMatchObject({ status: 405, allow: "GET, HEAD" });
  const browser = { accept: "text/html,*/*;q=0.8", "sec-fetch-mode": "navigate" };
  for (const headers of [{}, browser] as Record<string, string>[]) {
    expect(await curl(`${url}/`, "GET", headers)).toMatchObject({ status: 200, body: expect.stringContaining("Constellation") as string });
    expect(await curl(`${url}/some/page`, "GET", headers)).toMatchObject({ status: 404 });
  }
}

it("would notice a connection beyond this machine", () => {
  const result = spawnSync(process.execPath, ["-e", 'fetch("http://example.invalid").catch(() => {})'], {
    env: { PATH: process.env.PATH ?? "", NODE_OPTIONS },
    encoding: "utf8",
  });
  expect(result.stderr).toContain("REMOTE CALL example.invalid");
});

it("shows nothing of Hono in the types it ships", () => {
  const types = readdirSync(join(PACKAGE, "dist"), { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".d.ts"));
  expect(types.length).toBeGreaterThan(50);
  expect(types.filter((file) => /hono/i.test(readFileSync(join(PACKAGE, "dist", file), "utf8")))).toEqual([]);
});

// The workspace's type checks skip template/, so this is what proves the apps `init` writes compile against the built package.
it.each(["node", "workers"] as const)("writes a %s app that type-checks as generated", { timeout: 120_000 }, (target) => {
  const app = generate(target, `${target}-types`);
  const modules = join(app, "../node_modules");
  const pnpm = fileURLToPath(new URL("../../../node_modules/.pnpm", import.meta.url));
  const workersTypes = readdirSync(pnpm).find((name) => name.startsWith("@cloudflare+workers-types@"));
  symlinkSync(join(pnpm, `${workersTypes}/node_modules/@cloudflare/workers-types`), join(modules, "@cloudflare/workers-types"));
  mkdirSync(join(modules, "@types"));
  symlinkSync(join(PACKAGE, "node_modules/@types/node"), join(modules, "@types/node"));
  const tsc = fileURLToPath(new URL("../../../node_modules/typescript/bin/tsc", import.meta.url));
  const result = spawnSync(process.execPath, [tsc, "--noEmit", "-p", app], { encoding: "utf8", timeout: 100_000 });
  expect(result.stdout + result.stderr).toBe("");
  expect(result.status).toBe(0);
});

/** Stands in for both HTTP providers, and echoes the caller's key everywhere it can when the text asks it to fail. */
const FAKE_FETCH = `
const PROVIDERS = {
  "https://api.anthropic.com/v1/messages": "anthropic",
  "https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/ai/run/@cf/meta/llama-3.3-70b-instruct-fp8-fast": "workers-ai",
};
const CATALOG = "https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/ai/models/search?search=";
globalThis.fetch = async (input, init) => {
  if (input === "https://models.dev/api.json") {
    process.stderr.write("READ models.dev\\n");
    return Response.json({ anthropic: { models: { "claude-sonnet-5-6": { cost: { input: 2, output: 10 } } } }, "cloudflare-workers-ai": { models: {} } });
  }
  if (String(input).startsWith(CATALOG)) {
    if (new Headers(init.headers).get("authorization") !== "Bearer ${CLOUDFLARE_TOKEN}") return new Response("", { status: 401 });
    const value = [{ unit: "per M input tokens", price: 0.35, currency: "USD" }, { unit: "per M output tokens", price: 0.75, currency: "USD" }];
    return Response.json({ result: [{ name: new URL(input).searchParams.get("search"), properties: [{ property_id: "price", value }] }] });
  }
  const provider = PROVIDERS[String(input)];
  if (!provider) throw new Error("Unexpected request to " + input);
  const headers = new Headers(init.headers);
  const key = provider === "anthropic" ? headers.get("x-api-key") : headers.get("authorization").replace("Bearer ", "");
  if (key !== (provider === "anthropic" ? "${ANTHROPIC_KEY}" : "${CLOUDFLARE_TOKEN}")) return new Response("", { status: 401 });
  const prompt = JSON.parse(init.body).messages.at(-1).content;
  const status = /fail (\\d+)/.exec(prompt)?.[1];
  const words = "refused key " + key;
  if (status) return new Response(words, { status: Number(status), statusText: words, headers: { "x-api-key": key } });
  if (prompt.includes("fail network")) throw new TypeError(words, { cause: new Error(words) });
  if (prompt.includes("fail body")) return Response.json({ success: false, errors: [{ message: words }], content: words });
  if (prompt.includes("fail shape")) return Response.json({ success: true, result: { note: words }, content: words });
  const text = [...prompt.matchAll(/^@@(\\d+)@@$/gm)].map(([, id]) => "@@" + id + "@@\\nVotre panier est vide.\\n").join("");
  return Response.json(
    provider === "anthropic"
      ? { content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 10 } }
      : { success: true, result: { response: text, usage: { prompt_tokens: 100, completion_tokens: 10 } } },
  );
};
`;

// Each test starts Node processes, and six failing calls wait out Core's retry backoff: too close to the default 5 s.
describe("the generated Node app", { timeout: 60_000 }, () => {
  let app: string;
  let key: string;
  let fake: string;
  const settings = () => ({ ADMINS: ADMIN, PORT: "0", ORIGIN: "http://localhost", DATA_DIR: join(app, "data") });
  const run = async (env: Record<string, string>): Promise<Running> => {
    const listening = /listening on 127\.0\.0\.1:(\d+)\./;
    const running = await start(["--import", fake, "src/server.ts"], app, { ...settings(), ...env }, listening);
    return { ...running, url: `http://127.0.0.1:${running.url}` };
  };

  beforeAll(async () => {
    app = generate("node");
    addPage(app);
    const server = readFileSync(join(app, "src/server.ts"), "utf8");
    expect(server).toContain("nodeHandler({ app, origin })");
    writeFileSync(join(app, "src/server.ts"), server.replace("nodeHandler({ app, origin })", 'nodeHandler({ app, origin, ui: "assets" })'));
    fake = pathToFileURL(join(app, "fake-fetch.mjs")).href;
    writeFileSync(join(app, "fake-fetch.mjs"), FAKE_FETCH);
    mkdirSync(join(app, "data"));
    const seeding = readingEverything(previewing(createConstellation))({
      db: sqlite(join(app, "data/constellation.sqlite")),
      snapshots: fileSnapshots(join(app, "data/snapshots")),
      admins: [ADMIN],
      identity: devIdentity({ email: ADMIN }),
      log: () => {},
    });
    key = await seed((path, init) => seeding.fetch(new Request(`http://localhost${path}`, init)));
  });

  it("starts glossary-only without a provider, even with a stray key in the environment", async () => {
    const { url, output } = await run({ ANTHROPIC_API_KEY: ANTHROPIC_KEY });
    expect((await fetch(`${url}/ready`)).status).toBe(200);
    expect(await (await bundle(url, key)).text()).toContain("Panier");
    await checkAddresses(url, key);
    expect(await translate(url, key, "Your basket is empty.")).toMatchObject({ status: 501, answer: { code: "TRANSLATION_OFF" } });
    await expect.poll(output).toContain("Translation is off. Set AI_PROVIDER");
    expect(output()).not.toContain(ANTHROPIC_KEY);
    expect(output()).not.toContain("REMOTE CALL");
  });

  it.each([
    [
      "Anthropic, with no Cloudflare setting",
      { AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: ANTHROPIC_KEY },
      "claude-sonnet-5-6",
      undefined,
    ],
    [
      "Anthropic with models.dev prices",
      { AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: ANTHROPIC_KEY, MODEL_PRICES: "models.dev" },
      "claude-sonnet-5-6",
      0.0003,
    ],
    [
      "Workers AI over HTTP",
      { AI_PROVIDER: "workers-ai", CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID, CLOUDFLARE_API_TOKEN: CLOUDFLARE_TOKEN },
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      0.0000425,
    ],
  ])("translates through %s, and keeps the key out of every answer and log line", async (_name, env, model, cost) => {
    const { url, output } = await run(env);
    expect((await fetch(`${url}/ready`)).status).toBe(200);
    let translations = 0;
    const estimate = async (): Promise<number | undefined> => {
      translations += 1;
      const { status, text, answer } = await translate(url, key, "Your basket is empty.");
      expect(status, text).toBe(200);
      expect(answer).toMatchObject({
        results: { "fr-FR": { content: "Votre panier est vide.", modelsUsed: [model] } },
        usage: { calls: 1 },
      });
      return (answer as { usage: { estimatedCostUsd?: number } }).usage.estimatedCostUsd;
    };
    // Prices are read after the first answer.
    expect(await estimate()).toBeUndefined();
    if (cost === undefined) expect(await estimate()).toBeUndefined();
    else await expect.poll(estimate).toBeCloseTo(cost, 10);
    expect(output().includes("READ models.dev")).toBe("MODEL_PRICES" in env);

    const secret = env.AI_PROVIDER === "anthropic" ? ANTHROPIC_KEY : CLOUDFLARE_TOKEN;
    const failures = ["fail 400", "fail 401", "fail 500", "fail network", "fail body", "fail shape"];
    for (const content of failures) {
      const failed = await translate(url, key, content);
      expect(failed, content).toMatchObject({ status: 500, answer: { code: "TRANSLATION_FAILED" } });
      expect(failed.text + failed.headers, content).not.toContain(secret);
    }
    await expect.poll(() => output().match(/"route":"\/api\/v1\/translate"/g)).toHaveLength(failures.length + translations);
    expect(output()).not.toContain(secret);
    expect(output()).not.toContain("REMOTE CALL");
  });

  // The HTTP client refuses these as a header value; what it says about them must not carry the key.
  it.each([
    ["a newline", "\n"],
    ["a control character", "\u0001"],
    ["a character a header can't carry", "€"],
  ])("keeps a key with %s out of every answer and log line", async (_name, odd) => {
    const secret = `sk-ant-before-${odd}after-0123456789`;
    const { url, output } = await run({ AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: secret });
    expect((await fetch(`${url}/ready`)).status).toBe(200);
    const failed = await translate(url, key, "Your basket is empty.");
    expect(failed).toMatchObject({ status: 500, answer: { code: "TRANSLATION_FAILED" } });
    await expect.poll(output).toContain('"route":"/api/v1/translate"');
    for (const part of secret.split(odd)) expect(failed.text + failed.headers + output()).not.toContain(part);
  });

  // The models.dev read hangs like a socket that never answers: it keeps the process alive until the refresh's time limit,
  // which is cut to 1.5 s here. SIGUSR2 closes the server the way a host's own shutdown would.
  it.each([
    ["SIGTERM", "SIGTERM"],
    ["a normal close of the server", "SIGUSR2"],
  ] as const)("stops on %s during a price read that hangs, and reads again when due after a restart", async (_name, signal) => {
    writeFileSync(
      join(app, "hang-fetch.mjs"),
      `
import "./fake-fetch.mjs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
const real = globalThis.fetch;
const timeout = AbortSignal.timeout;
AbortSignal.timeout = (ms) => timeout.call(AbortSignal, ms === 20000 ? 1500 : ms);
globalThis.fetch = (input, init) => {
  if (input !== "https://models.dev/api.json" || !process.env.HANG) return real(input, init);
  process.stderr.write("HANGING models.dev\\n");
  return new Promise((_, reject) => {
    const open = setInterval(() => {}, 1000);
    init.signal.addEventListener("abort", () => (clearInterval(open), reject(init.signal.reason)));
  });
};
const create = http.createServer;
http.createServer = (...args) => {
  const server = create(...args);
  process.on("SIGUSR2", () => server.close());
  return server;
};
syncBuiltinESMExports();
`,
    );
    const db = sqlite(join(app, "data/constellation.sqlite"));
    await migrate(db);
    // Earlier tests may have priced this installation already.
    await db.batch([{ sql: "DELETE FROM model_prices" }, { sql: "DELETE FROM model_price_refreshes" }]);
    const env = { AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: ANTHROPIC_KEY, MODEL_PRICES: "models.dev" };
    const runWith = async (extra: Record<string, string>): Promise<Running> => {
      const listening = /listening on 127\.0\.0\.1:(\d+)\./;
      const hang = pathToFileURL(join(app, "hang-fetch.mjs")).href;
      const running = await start(["--import", hang, "src/server.ts"], app, { ...settings(), ...env, ...extra }, listening);
      return { ...running, url: `http://127.0.0.1:${running.url}` };
    };
    const priced = async (url: string): Promise<number | undefined> => {
      const { status, answer } = await translate(url, key, "Your basket is empty.");
      expect(status).toBe(200);
      return (answer as { usage: { estimatedCostUsd?: number } }).usage.estimatedCostUsd;
    };

    const hanging = await runWith({ HANG: "1" });
    const child = processes.at(-1) as ChildProcess;
    expect(await priced(hanging.url)).toBeUndefined();
    await expect.poll(hanging.output).toContain("HANGING models.dev");
    const exited = new Promise<[number | null, NodeJS.Signals | null]>((done) => child.once("exit", (code, by) => done([code, by])));
    const stoppedAt = Date.now();
    child.kill(signal);
    expect(await exited).toEqual(signal === "SIGTERM" ? [null, "SIGTERM"] : [0, null]);
    // Closing waits for the read, which the time limit ends; nothing waits longer than that.
    expect(Date.now() - stoppedAt).toBeLessThan(10_000);
    expect(hanging.output()).not.toMatch(/Unhandled|TypeError|Error:|at .*\.ts:\d+/);
    if (signal === "SIGUSR2") expect(hanging.output()).toContain("from models.dev: timeout");

    // The claim stays: due again in an hour, with nothing saved.
    const [row] = await db.all("SELECT started_at, next_at FROM model_price_refreshes");
    expect(Math.round((Date.parse(String(row?.next_at)) - Date.parse(String(row?.started_at))) / 3_600_000)).toBe(1);
    expect(await db.all("SELECT * FROM model_prices")).toEqual([]);

    const restarted = await runWith({});
    expect((await fetch(`${restarted.url}/ready`)).status).toBe(200);
    expect(await priced(restarted.url)).toBeUndefined();
    expect(await priced(restarted.url)).toBeUndefined();
    expect(restarted.output()).not.toContain("READ models.dev");
    await db.batch([{ sql: "UPDATE model_price_refreshes SET next_at = '2020-01-01T00:00:00.000Z'" }]);
    await expect.poll(() => priced(restarted.url), { timeout: 10_000 }).toBeCloseTo(0.0003, 10);
    expect(restarted.output()).toContain("READ models.dev");
    expect(restarted.output()).not.toContain("REMOTE CALL");
  });

  it("exits on a port it can't listen on without printing a credential", async () => {
    const taken = createServer();
    await new Promise<void>((done) => taken.listen(0, "127.0.0.1", done));
    try {
      for (const PORT of ["not-a-port", String((taken.address() as AddressInfo).port)]) {
        const result = spawnSync(process.execPath, ["src/server.ts"], {
          cwd: app,
          env: {
            PATH: process.env.PATH ?? "",
            NODE_OPTIONS,
            ...settings(),
            PORT,
            AI_PROVIDER: "anthropic",
            ANTHROPIC_API_KEY: ANTHROPIC_KEY,
          },
          encoding: "utf8",
          timeout: 30_000,
        });
        expect(result.status, PORT).toBe(1);
        expect(result.stdout + result.stderr).not.toContain(ANTHROPIC_KEY);
      }
    } finally {
      await new Promise((done) => taken.close(done));
    }
  });

  it.each([
    [{ AI_PROVIDER: "anthropic", CLOUDFLARE_API_TOKEN: CLOUDFLARE_TOKEN }, "AI_PROVIDER=anthropic needs ANTHROPIC_API_KEY."],
    [{ AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "  " }, "AI_PROVIDER=anthropic needs ANTHROPIC_API_KEY."],
    [{ AI_PROVIDER: "workers-ai", CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID }, "AI_PROVIDER=workers-ai needs CLOUDFLARE_API_TOKEN."],
    [{ AI_PROVIDER: "workers-ai", CLOUDFLARE_API_TOKEN: CLOUDFLARE_TOKEN }, "AI_PROVIDER=workers-ai needs CLOUDFLARE_ACCOUNT_ID."],
    [{ AI_PROVIDER: "abc123" }, 'AI_PROVIDER must be "anthropic" or "workers-ai".'],
    [{ MODEL_PRICES: "abc123" }, 'MODEL_PRICES must be "models.dev" or unset.'],
  ])("stops at startup on %o, naming the setting and never its value", (env: Record<string, string>, message) => {
    const result = spawnSync(process.execPath, ["src/server.ts"], {
      cwd: app,
      env: { PATH: process.env.PATH ?? "", NODE_OPTIONS, ...settings(), ...env },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    for (const value of [ACCOUNT_ID, CLOUDFLARE_TOKEN, "abc123"]) expect(result.stdout + result.stderr).not.toContain(value);
    expect(result.stdout).toBe("");
  });
});

/** Stands in for the `AI` binding, as another Worker in the same `wrangler dev`. */
const FAKE_AI = `
import { WorkerEntrypoint } from "cloudflare:workers";
export class FakeAI extends WorkerEntrypoint {
  async run(model, input) {
    const prompt = input.messages.at(-1).content;
    const response = [...prompt.matchAll(/^@@(\\d+)@@$/gm)].map(([, id]) => "@@" + id + "@@\\nVotre panier est vide.\\n").join("");
    return { response, usage: { prompt_tokens: 100, completion_tokens: 10 } };
  }
  /** Slower than any answer, so prices are stored only if the refresh outlives the answer it starts after. */
  async models({ search }) {
    await new Promise((done) => setTimeout(done, 1500));
    const value = [{ unit: "per M input tokens", price: 1, currency: "USD" }, { unit: "per M output tokens", price: 2, currency: "USD" }];
    return [{ name: search, properties: [{ property_id: "price", value }] }];
  }
}
export default { fetch: () => new Response() };
`;

/** The D1 database `wrangler dev` keeps for `app`, read from disk so that no request reaches the app. */
function localDatabase(app: string) {
  const directory = join(app, ".wrangler/state/v3/d1/miniflare-D1DatabaseObject");
  const files = readdirSync(directory).filter((name) => name.endsWith(".sqlite") && name !== "metadata.sqlite");
  expect(files).toHaveLength(1);
  return sqlite(join(directory, String(files[0])));
}

describe("the generated Workers app, in workerd", () => {
  let app: string;
  /** The config as `init` wrote it, but for the date and the web app's files, which only a full build has. */
  let generated: string;

  beforeAll(() => {
    app = generate("workers");
    addPage(app);
    generated = readFileSync(join(app, "wrangler.jsonc"), "utf8")
      .replace("node_modules/@cloudflare/polystella-constellation/dist/ui", "assets")
      .replace(/"compatibility_date": "[\d-]+"/, `"compatibility_date": "${COMPATIBILITY_DATE}"`);
    writeFileSync(join(app, ".dev.vars"), `DEV_EMAIL=${ADMIN}\n`);
    mkdirSync(join(app, "fake-ai"));
    writeFileSync(join(app, "fake-ai/index.js"), FAKE_AI);
    writeFileSync(
      join(app, "fake-ai/wrangler.jsonc"),
      JSON.stringify({ name: "fake-ai", main: "index.js", compatibility_date: COMPATIBILITY_DATE }),
    );
  });

  /** `wrangler dev` with no Cloudflare login: its home is empty and no token is passed. */
  function run({ provider, binding }: { provider: boolean; binding: boolean }): Promise<Running> {
    let config = generated;
    const edit = (from: string, to: string): void => {
      expect(config).toContain(from);
      config = config.replace(from, to);
    };
    // With a stray space, which is ignored as on Node.
    if (provider) edit('"AI_PROVIDER": ""', '"AI_PROVIDER": "workers-ai "');
    // The real binding needs a login, so a local Worker takes its place under the same name.
    if (binding) edit('// "ai": { "binding": "AI" },', '"services": [{ "binding": "AI", "service": "fake-ai", "entrypoint": "FakeAI" }],');
    writeFileSync(join(app, "wrangler.jsonc"), config);
    const home = join(app, "home");
    const configs = binding ? ["-c", "wrangler.jsonc", "-c", "fake-ai/wrangler.jsonc"] : ["-c", "wrangler.jsonc"];
    return start(
      [WRANGLER, "dev", ...configs, "--port", "0", "--inspector-port", "0"],
      app,
      {
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        // Metrics, error reports, the version check and the `request.cf` download would each leave this machine.
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_SEND_ERROR_REPORTS: "false",
        WRANGLER_HIDE_BANNER: "true",
        CLOUDFLARE_CF_FETCH_ENABLED: "false",
      },
      /Ready on (http:\/\/localhost:\d+)/,
    );
  }

  const send = (url: string) => (path: string, init: RequestInit) => fetch(`${url}${path}`, init);

  it("starts glossary-only as generated, then translates through the AI binding with both settings", { timeout: 60_000 }, async () => {
    const off = await run({ provider: false, binding: false });
    const key = await seed(send(off.url));
    expect((await fetch(`${off.url}/ready`)).status).toBe(200);
    expect(await (await bundle(off.url, key)).text()).toContain("Panier");
    await checkAddresses(off.url, key);
    expect(await translate(off.url, key, "Your basket is empty.")).toMatchObject({ status: 501, answer: { code: "TRANSLATION_OFF" } });
    expect(off.output()).not.toContain("REMOTE CALL");
    await stopAll();

    const on = await run({ provider: true, binding: true });
    expect((await fetch(`${on.url}/ready`)).status).toBe(200);
    const first = await translate(on.url, key, "Your basket is empty.");
    expect(first).toMatchObject({
      status: 200,
      answer: { results: { "fr-FR": { content: "Votre panier est vide.", modelsUsed: ["@cf/meta/llama-3.3-70b-instruct-fp8-fast"] } } },
    });
    expect(first.text).not.toContain("estimatedCostUsd");
    // No request comes in meanwhile, so only `waitUntil` keeps the refresh alive. Its end is read from the database's file.
    const database = localDatabase(app);
    await expect.poll(() => database.all("SELECT 1 FROM model_prices"), { timeout: 20_000 }).not.toHaveLength(0);
    expect(await translate(on.url, key, "Your basket is empty.")).toMatchObject({
      answer: { usage: { estimatedCostUsd: expect.closeTo(0.00012, 10) } },
    });
    expect(on.output()).not.toContain("REMOTE CALL");
  });

  it.each([
    [{ provider: true, binding: false }, 'add the "ai" binding named AI'],
    [{ provider: false, binding: true }, 'Set AI_PROVIDER to "workers-ai"'],
  ])("is not ready with %o, and the log says which setting", { timeout: 60_000 }, async (settings, message) => {
    const { url, output } = await run(settings);
    const ready = await fetch(`${url}/ready`);
    expect(ready.status).toBe(503);
    expect(Object.keys((await ready.json()) as object)).toEqual(["error", "requestId"]);
    await expect.poll(output).toContain("translator: Error: translator threw Error");
    expect(output()).toContain(message);
    expect(output()).not.toContain("REMOTE CALL");
  });
});
