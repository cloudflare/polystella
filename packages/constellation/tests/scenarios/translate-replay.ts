// Web APIs only: tests/translate-replay.test.ts runs this on the source with SQLite, and tests/workerd/translate-replay.test.ts
// on the built package with D1 and R2.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { AccountGrant, Entity, Permission } from "../../src/index.js";
import type { Constellation, ConstellationOptions, SnapshotStore, SqlDatabase, createConstellation } from "../../src/server/index.js";
import { DEFAULT_TRANSLATION_LIMITS, callTimes } from "../../src/translation/limits.js";
import { asSeenNow, previewing, readingEverything, type EverythingAnswer } from "../fixtures.js";

export interface TranslateReplayHost {
  createConstellation: typeof createConstellation;
  storage(): { db: SqlDatabase; snapshots: SnapshotStore };
}

const ORIGIN = "https://constellation.test";
const ADMIN = "inger@example.com";
const JSON_BODY = { "content-type": "application/json" };
const HOUR = 3_600_000;
const HELLO = { project: "bookshop", content: "Hello", targetLocales: ["fr-FR"] };
const PROVIDER_WORDS = "PROVIDER-WORDS account 1234";

interface Answer {
  requestId: string;
  replayOf?: string;
  status?: string;
  code?: string;
  error?: string;
  results: Record<string, { content?: unknown; errors: object[]; warnings: object[] }>;
  usage: { calls: number };
}
interface Logged {
  requestId: string;
  route: string;
  status: number;
  translation?: Record<string, unknown>;
}
interface Sent {
  status: number;
  answer: Answer;
  text: string;
  retryAfter: string | null;
  record: Logged;
}
interface Account {
  id: string;
  secret: string;
}

const project = (id: string): Entity => ({
  kind: "project",
  value: {
    id,
    name: id,
    locales: ["fr-FR", "pt-PT"],
    sourceLocale: "en-GB",
    useShared: { rules: true, dnt: true, terms: true },
    sources: [{ id: "default", name: "Default" }],
  },
});
const grant = (permissions: Permission[], where: Partial<AccountGrant> = {}): AccountGrant => ({
  project: "*",
  source: "*",
  locale: "*",
  permissions,
  ...where,
});

export function defineTranslateReplayScenario(host: TranslateReplayHost, where: string): void {
  describe(`requests with an Idempotency-Key ${where}`, () => {
    let store: SqlDatabase;
    let snapshots: SnapshotStore;
    let app: Constellation;
    let account: Account;
    /** The texts of every call the fake provider got. */
    let calls: string[];
    let provider: (text: string, target: string, signal: AbortSignal | undefined) => string | Promise<string>;
    let logged: Logged[];
    let background: Promise<unknown>[];
    let printed: ReturnType<typeof vi.spyOn>;
    /** Every statement sent to the database. */
    let statements: string[];
    /** Makes a write fail or wait. */
    let beforeWrite: (sql: string) => Promise<void> | undefined;
    /** How many statements the database is busy with. */
    let busy = 0;
    const whileBusy = <T>(work: Promise<T>): Promise<T> => {
      busy += 1;
      return work.finally(() => (busy -= 1));
    };

    const db: SqlDatabase = {
      all: async (sql, params) => {
        statements.push(sql);
        await beforeWrite(sql);
        return whileBusy(store.all(sql, params));
      },
      batch: async (batch) => {
        statements.push(...batch.map(({ sql }) => sql));
        for (const { sql } of batch) await beforeWrite(sql);
        return whileBusy(store.batch(batch));
      },
    };
    const build = (options: Partial<ConstellationOptions> = {}): Constellation =>
      readingEverything(previewing(host.createConstellation))({
        db,
        snapshots,
        admins: [ADMIN],
        identity: async () => ({ email: ADMIN }),
        models: { available: [{ id: "alpha", price: { inputPerMillion: 1, outputPerMillion: 2 } }, { id: "beta" }] },
        log: (record) => logged.push(JSON.parse(JSON.stringify(record)) as Logged),
        waitUntil: (work) => background.push(work),
        translator: (modelId) => ({
          modelId,
          async translate(system, prompt, signal, onResponse) {
            const target = /^Translate from .* \(([\w-]+)\)\.$/m.exec(system)?.[1] ?? "?";
            const parts = prompt.split(/^@@([^@\n]+)@@$/m).slice(1);
            calls.push(parts.filter((_, i) => i % 2 === 1).join(" "));
            const replies: string[] = [];
            for (let i = 0; i < parts.length; i += 2)
              replies.push(`@@${parts[i]}@@\n${await provider((parts[i + 1] ?? "").trim(), target, signal)}\n`);
            onResponse?.({ inputTokens: 100, outputTokens: 10 });
            return replies.join("\n");
          },
        }),
        ...options,
      });

    async function admin(path: string, body: unknown): Promise<unknown> {
      const request = new Request(`${ORIGIN}${path}`, { method: "POST", headers: JSON_BODY, body: JSON.stringify(body) });
      const response = await app.fetch(request);
      const answer = (await response.json()) as { error?: string };
      expect(response.status, answer.error).toBe(200);
      return answer;
    }
    async function publish(...items: { ref?: string; after: Entity | null }[]): Promise<void> {
      const state = async () => (await (await app.fetch(new Request(`${ORIGIN}/api/state`))).json()) as EverythingAnswer;
      const { drafts } = (await admin("/api/drafts", await asSeenNow({ items }, state))) as EverythingAnswer;
      await admin("/api/publish", { drafts, note: "" });
    }
    async function createAccount(...grants: AccountGrant[]): Promise<Account> {
      const { id, key } = (await admin("/api/service-accounts", { name: "CI", grants, key: { name: "CI" } })) as {
        id: string;
        key: { secret: string };
      };
      return { id, secret: key.secret };
    }
    const setGrants = ({ id }: Account, grants: AccountGrant[], disabled = false) =>
      admin(`/api/service-accounts/${id}`, { name: "CI", grants, disabled });

    /** `body` may be written text, for a key that an object can't have, such as `__proto__`. `as` null sends no `Authorization`. */
    async function send(
      body: object | string | ReadableStream<Uint8Array>,
      key: string | undefined,
      { as = account.secret, on = app, signal }: { as?: string | null; on?: Constellation; signal?: AbortSignal } = {},
    ): Promise<Sent> {
      const headers = {
        ...JSON_BODY,
        ...(as === null ? {} : { authorization: `Bearer ${as}` }),
        ...(key === undefined ? {} : { "idempotency-key": key }),
      };
      const init = {
        method: "POST",
        headers,
        body: typeof body === "string" || body instanceof ReadableStream ? body : JSON.stringify(body),
        // Node takes a stream only with this.
        duplex: "half",
        ...(signal ? { signal } : {}),
      };
      const response = await on.fetch(new Request(`${ORIGIN}/api/v1/translate`, init));
      const text = await response.text();
      const answer = JSON.parse(text) as Answer;
      const records = logged.filter((r) => r.requestId === response.headers.get("x-request-id"));
      expect(records).toHaveLength(1);
      expect(answer.requestId).toBe(records[0]?.requestId);
      return { status: response.status, answer, text, retryAfter: response.headers.get("retry-after"), record: records[0] as Logged };
    }
    const rows = () => store.all("SELECT * FROM translation_replays ORDER BY expires_at");
    /** Moves the end of every lock and kept answer. */
    const endAt = (at: number) =>
      store.batch([{ sql: "UPDATE translation_replays SET expires_at = ?", params: [new Date(at).toISOString()] }]);
    const printedLines = (): string => printed.mock.calls.flat().join("\n");
    /** A provider that answers once told to, and says when it was first asked. */
    function slowProvider(): { asked: Promise<void>; answer: (text: string) => void } {
      let answer: (text: string) => void = () => undefined;
      let ask: () => void = () => undefined;
      const answered = new Promise<string>((resolve) => (answer = resolve));
      const asked = new Promise<void>((resolve) => (ask = resolve));
      provider = () => {
        ask();
        return answered;
      };
      return { asked, answer };
    }

    /**
     * Runs `work` on a clock that jumps to the next timer while the database isn't busy and `isStuck`: from the first call on, or
     * else the time limit's own timer would be next while the request still starts. Says how long that took.
     */
    async function onFakeClock<T>(work: () => Promise<T>, isStuck?: () => boolean): Promise<{ done: T; elapsed: number; timers: number }> {
      const { setTimeout: realTimeout } = globalThis;
      const before = calls.length;
      const mayJump = isStuck ?? (() => calls.length > before);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        let finished = false;
        const began = Date.now();
        const running = work().finally(() => (finished = true));
        while (!finished) {
          await new Promise((resume) => realTimeout(resume, 0));
          if (!finished && busy === 0 && mayJump() && vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
        }
        return { done: await running, elapsed: Date.now() - began, timers: vi.getTimerCount() };
      } finally {
        vi.useRealTimers();
      }
    }
    /** The answer's text without what a repeat changes: its own request id, and `replayOf`. */
    const bare = ({ text, answer }: Sent): string =>
      text.replace(`"requestId":"${answer.requestId}"`, '"requestId":""').replace(`"replayOf":"${answer.replayOf}",`, "");
    /** Every row of the tables that hold the app's own data, without the schema's bookkeeping. */
    async function dataRows(): Promise<Record<string, unknown[]>> {
      const names = await store.all(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'
           AND name NOT IN ('schema_version', 'translation_replays') AND name NOT GLOB 'model_price*' ORDER BY name`,
      );
      // Without layer, which the database works out.
      const stored = async (name: string) => (await store.all(`SELECT * FROM "${name}"`)).map(({ layer: _layer, ...row }) => row);
      return Object.fromEntries(await Promise.all(names.map(async ({ name }) => [String(name), await stored(String(name))])));
    }

    /** A row as the app would have left it, for a database in a state that would take many requests to reach. */
    const plant = (id: string, { answer = "{}", bytes = 0, expiresAt }: { answer?: string | null; bytes?: number; expiresAt: number }) => ({
      sql: "INSERT INTO translation_replays VALUES (?, 'f', 'r', 'bookshop', 'default', ?, ?, ?)",
      params: [id, answer, bytes, new Date(expiresAt).toISOString()],
    });
    const clearRows = () => store.batch([{ sql: "DELETE FROM translation_replays" }]);
    /** The bytes of the answer to `body`, as stored. Leaves no row behind. */
    async function sizeOf(body: object): Promise<number> {
      await send(body, "size");
      const [row] = await rows();
      await clearRows();
      return Number(row?.bytes);
    }
    /** Ends only the locks of requests that still run, so kept answers stay. */
    const endLocks = () =>
      store.batch([{ sql: "UPDATE translation_replays SET expires_at = ? WHERE answer IS NULL", params: [new Date().toISOString()] }]);
    const expiredCount = async (): Promise<number> =>
      (await store.all("SELECT COUNT(*) AS n FROM translation_replays WHERE expires_at <= ?", [new Date().toISOString()]))[0]?.n as number;

    beforeAll(async () => {
      ({ db: store, snapshots } = host.storage());
      [calls, logged, background, statements] = [[], [], [], []];
      beforeWrite = () => undefined;
      app = build();
      const basket = {
        id: "basket",
        scope: { project: "bookshop", source: "all", locale: "fr-FR" },
        source: "Basket",
        translation: "Panier",
      };
      const wish = { ...basket, id: "wish", source: "Wishlist", translation: "Souhaits", inflections: true };
      await publish(
        { after: project("bookshop") },
        { after: project("library") },
        { after: { kind: "term", value: basket } },
        { after: { kind: "term", value: wish } },
      );
      account = await createAccount(grant(["translate"]));
    });
    beforeEach(async () => {
      await store.batch([{ sql: "DELETE FROM translation_replays" }]);
      [calls, logged, background, statements] = [[], [], [], []];
      beforeWrite = () => undefined;
      provider = (text, target) => `${target}: ${text}`;
      printed = vi.spyOn(console, "error").mockImplementation(() => {});
      await setGrants(account, [grant(["translate"])]);
    });
    afterEach(async () => {
      await Promise.all(background);
      vi.restoreAllMocks();
    });

    it("answers the same request again without a call, and says whose answer it is", async () => {
      const first = await send(HELLO, "order-1");
      expect(first).toMatchObject({ status: 200, answer: { status: "success", results: { "fr-FR": { content: "fr-FR: Hello" } } } });
      expect(first.answer).not.toHaveProperty("replayOf");
      const again = await send(HELLO, "order-1");
      expect(again.status).toBe(200);
      const { requestId, replayOf, ...rest } = again.answer;
      expect(requestId).not.toBe(first.answer.requestId);
      expect(replayOf).toBe(first.answer.requestId);
      expect({ requestId: replayOf, ...rest }).toEqual(first.answer);
      expect(calls).toHaveLength(1);
      // The first record has the cost, so adding up the log counts it once.
      expect(first.record.translation).toMatchObject({ usage: { calls: 1 } });
      expect(again.record.translation).toEqual({ replayOf: first.answer.requestId });

      expect((await send(HELLO, "order-2")).answer).not.toHaveProperty("replayOf");
      expect(calls).toHaveLength(2);
    });

    it("replays a partial answer, and one that asked to bypass the cache", async () => {
      provider = (text, target) => {
        if (target === "pt-PT") throw new Error(PROVIDER_WORDS);
        return text;
      };
      const body = { ...HELLO, targetLocales: ["fr-FR", "pt-PT"], cache: "bypass" };
      const first = await send(body, "partial");
      expect(first.answer.status).toBe("partial");
      const paid = calls.length;
      expect((await send(body, "partial")).answer).toMatchObject({
        replayOf: first.answer.requestId,
        status: "partial",
        results: first.answer.results,
      });
      expect(calls).toHaveLength(paid);
    });

    it("repeats an answer with one untranslated text, and shows what it missed only by the account's rights at that moment", async () => {
      provider = (text, target) => (text.includes("Basket") ? text : `${target}: ${text}`);
      const body = { ...HELLO, content: "Your Basket opens every morning at nine.\n\nHello" };
      const first = await send(body, "untranslated");
      expect(first.answer).toMatchObject({
        status: "partial",
        results: { "fr-FR": { content: `${body.content.replace("Hello", "fr-FR: Hello")}` } },
      });
      expect(first.answer.results["fr-FR"]?.errors).toEqual([
        { code: "GLOSSARY_MISMATCH", message: expect.any(String), segment: "1" },
        { code: "UNTRANSLATED", message: expect.any(String), segment: "1" },
      ]);
      const paid = calls.length;
      const again = await send(body, "untranslated");
      expect(again.answer).toMatchObject({ replayOf: first.answer.requestId, results: first.answer.results });
      expect(first.text + again.text).not.toContain("Panier");

      await setGrants(account, [grant(["translate", "glossary:read"])]);
      const [missed, untranslated] = (await send(body, "untranslated")).answer.results["fr-FR"]?.errors ?? [];
      expect(missed).toMatchObject({ code: "GLOSSARY_MISMATCH", details: [expect.stringContaining("Panier")] });
      expect(untranslated).not.toHaveProperty("details");
      expect(calls).toHaveLength(paid);
    });

    it("runs a request again when every text stayed untranslated", async () => {
      const body = { ...HELLO, content: "The shop opens every morning at nine." };
      provider = (text) => text;
      const first = await send(body, "all-untranslated");
      expect(first.answer).toMatchObject({
        status: "failed",
        code: "TRANSLATION_FAILED",
        results: { "fr-FR": { errors: [{ code: "UNTRANSLATED" }] } },
      });
      expect(await rows()).toEqual([]);

      provider = () => "La boutique ouvre chaque matin à neuf heures.";
      const again = await send(body, "all-untranslated");
      expect(again.answer.status).toBe("success");
      expect(again.answer).not.toHaveProperty("replayOf");
    });

    it("knows the request by what was sent, not by how it was written", async () => {
      const body = { ...HELLO, content: { a: "One", b: "Two" }, format: "catalog", model: { id: "alpha", fallback: false } };
      const first = await send(body, "k");
      const { targetLocales: _, model: __, ...others } = body;
      const reordered = { model: { fallback: false, id: "alpha" }, targetLocales: ["fr-fr"], ...others };
      expect((await send(reordered, "k")).answer.replayOf).toBe(first.answer.requestId);

      for (const other of [
        { ...body, content: { a: "One", b: "Three" } },
        { ...body, content: { b: "Two", a: "One" } },
        { ...body, targetLocales: ["pt-PT"] },
        { ...body, cache: "bypass" },
      ]) {
        const refused = await send(other, "k");
        expect(refused).toMatchObject({ status: 409, retryAfter: null, answer: { code: "IDEMPOTENCY_KEY_REUSED" } });
        expect(refused.record.translation).toEqual({ code: "IDEMPOTENCY_KEY_REUSED" });
      }
      expect(calls).toHaveLength(1);
    });

    it("knows a request by each of its hints, also one for __proto__", async () => {
      const request = (hints: string): string =>
        `{"project":"bookshop","targetLocales":["fr-FR"],"format":"catalog","content":{"__proto__":"One","a":"Two"},"context":{"hints":${hints}}}`;
      const first = await send(request('{"__proto__":"A number","a":"Another"}'), "k");
      expect(first.status).toBe(200);
      expect((await send(request('{"__proto__":"A number","a":"Another"}'), "k")).answer.replayOf).toBe(first.answer.requestId);
      for (const other of ['{"__proto__":"A person","a":"Another"}', '{"a":"Another"}', '{"a":"Another","__proto__":"A number"}'])
        expect(await send(request(other), "k")).toMatchObject({ status: 409, answer: { code: "IDEMPOTENCY_KEY_REUSED" } });
      expect(calls).toHaveLength(1);
    });

    it("runs one of several identical requests sent at once, and tells the others to come back", async () => {
      const { asked, answer } = slowProvider();
      // Every lookup waits for the others, so all four find the key free and the claim has to decide.
      let looked = 0;
      let allLooked: () => void = () => undefined;
      const together = new Promise<void>((resolve) => (allLooked = resolve));
      const on = build({
        db: {
          ...db,
          all: async (sql, params) => {
            const found = await db.all(sql, params);
            if (sql.startsWith("SELECT * FROM translation_replays") && ++looked === 4) allLooked();
            if (sql.startsWith("SELECT * FROM translation_replays")) await together;
            return found;
          },
        },
      });
      let answered = 0;
      const all = [1, 2, 3, 4].map(() => send(HELLO, "at-once", { on }).finally(() => (answered += 1)));
      await asked;
      await vi.waitFor(() => expect(answered).toBe(3));
      expect((await send({ ...HELLO, content: "Other" }, "at-once")).answer.code).toBe("IDEMPOTENCY_KEY_REUSED");
      answer("Bonjour");
      const results = await Promise.all(all);
      const ran = results.filter((r) => r.status === 200);
      expect(ran).toHaveLength(1);
      for (const waiting of results.filter((r) => r !== ran[0])) {
        expect(waiting).toMatchObject({ status: 409, retryAfter: "5", answer: { code: "REQUEST_IN_PROGRESS" } });
        expect(waiting.record.translation).toEqual({ code: "REQUEST_IN_PROGRESS" });
      }
      expect(calls).toHaveLength(1);
      expect(statements.filter((sql) => sql.startsWith("INSERT INTO translation_replays"))).toHaveLength(4);
      expect((await send(HELLO, "at-once")).answer).toMatchObject({ replayOf: ran[0]?.answer.requestId, status: "success" });
    });

    it("lets one retry take over after a crash, and never lets a late first run replace its answer", async () => {
      const first = slowProvider();
      const late = send(HELLO, "crash");
      await first.asked;
      const [lock] = await rows();
      const { timeMs } = DEFAULT_TRANSLATION_LIMITS;
      const locked = Date.parse(String(lock?.expires_at)) - Date.now();
      expect(locked).toBeGreaterThan(timeMs);
      expect(locked).toBeLessThanOrEqual(timeMs + 10_000);
      await setGrants(account, [grant(["translate"], { project: "library" })]);
      expect((await send(HELLO, "crash")).answer.code).toBe("SOURCE_NOT_AVAILABLE");
      await setGrants(account, [grant(["translate"])]);
      await endAt(Date.now() + 1_500);
      expect(Number((await send(HELLO, "crash")).retryAfter)).toBeLessThanOrEqual(2);

      await endAt(Date.now());
      const second = slowProvider();
      const retries = [send(HELLO, "crash"), send(HELLO, "crash")];
      await second.asked;
      expect((await Promise.race(retries)).answer.code).toBe("REQUEST_IN_PROGRESS");
      first.answer("Too late");
      expect((await late).answer.results["fr-FR"]?.content).toBe("Too late");
      expect((await send(HELLO, "crash")).answer.code).toBe("REQUEST_IN_PROGRESS");
      second.answer("Bonjour");
      expect((await Promise.all(retries)).map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await send(HELLO, "crash")).answer.results["fr-FR"]?.content).toBe("Bonjour");
      expect(calls).toHaveLength(2);
    });

    it("never lets a late first run that fails free the key of the retry", async () => {
      const first = slowProvider();
      const caller = new AbortController();
      const late = send(HELLO, "crash", { signal: caller.signal });
      await first.asked;
      await endAt(Date.now());
      const second = slowProvider();
      const retry = send(HELLO, "crash");
      await second.asked;
      caller.abort();
      first.answer("");
      expect((await late).status).toBe(499);
      await Promise.all(background);
      expect((await send(HELLO, "crash")).answer.code).toBe("REQUEST_IN_PROGRESS");
      second.answer("Bonjour");
      expect((await retry).status).toBe(200);
    });

    it("replays whatever the deployment changed since then", async () => {
      const first = await send(HELLO, "k");
      const scope = { project: "bookshop", source: "all", locale: "global" };
      await admin("/api/model-settings", { scope, settings: { chain: ["beta"], allowed: ["beta"] }, revision: 0 });
      const now = build({ translationLimits: { inputTokens: 1 } });
      expect((await send(HELLO, undefined, { on: now })).answer.code).toBe("REQUEST_TOO_LARGE");
      expect((await send(HELLO, "k", { on: now })).answer.replayOf).toBe(first.answer.requestId);
      const { modelSettings } = (await (await app.fetch(new Request(`${ORIGIN}/api/state`))).json()) as EverythingAnswer;
      await admin("/api/model-settings", { scope, settings: null, revision: modelSettings[0]?.revision });
    });

    it("leaves the key free when a request is refused, fails completely or loses its caller", async () => {
      expect((await send({ ...HELLO, format: "json" }, "k")).status).toBe(400);
      expect((await send({ ...HELLO, targetLocales: ["de-DE"] }, "k")).status).toBe(403);
      expect(statements.join()).not.toContain("INSERT INTO translation_replays");

      provider = () => Promise.reject(new Error(PROVIDER_WORDS));
      expect((await send(HELLO, "k")).answer.code).toBe("TRANSLATION_FAILED");
      expect(await rows()).toEqual([]);

      const caller = new AbortController();
      provider = (_text, _target, signal) =>
        new Promise((_, fail) => {
          signal?.addEventListener("abort", () => fail(new Error("stopped")));
          caller.abort();
        });
      background = [];
      const left = await send(HELLO, "k", { signal: caller.signal });
      expect(left).toMatchObject({ status: 499, record: { translation: { status: "cancelled", usage: { calls: 1 } } } });
      // A Worker whose caller left stops at once, except for what it handed to `waitUntil`.
      expect(background).toHaveLength(1);
      await Promise.all(background);
      expect((await send(HELLO, "k", { signal: AbortSignal.abort() })).status).toBe(499);
      await Promise.all(background);
      expect(await rows()).toEqual([]);

      provider = () => "Bonjour";
      expect((await send(HELLO, "k")).answer).toMatchObject({ status: "success", results: { "fr-FR": { content: "Bonjour" } } });
      expect(printedLines()).toBe("");
    });

    it("keeps the answer of a caller who leaves once it is ready", async () => {
      const caller = new AbortController();
      beforeWrite = async (sql) => {
        if (sql.startsWith("UPDATE translation_replays")) caller.abort();
      };
      await send(HELLO, "k", { signal: caller.signal });
      await Promise.all(background);
      expect((await send(HELLO, "k")).answer).toHaveProperty("replayOf");
      expect(calls).toHaveLength(1);
    });

    it("gives the caller an answer it can't keep, and frees the key only when the lock ends", async () => {
      beforeWrite = (sql) => (sql.startsWith("UPDATE translation_replays") ? Promise.reject(new Error("disk is full")) : undefined);
      const { status, answer } = await send(HELLO, "k");
      expect([status, answer.status]).toEqual([200, "success"]);
      expect(printed.mock.calls).toHaveLength(1);
      expect(printedLines()).toContain(`Couldn't keep the answer for request ${answer.requestId}: Error: disk is full`);
      expect(printedLines()).not.toContain("Hello");

      beforeWrite = () => undefined;
      expect((await send(HELLO, "k")).answer.code).toBe("REQUEST_IN_PROGRESS");
      await endAt(Date.now());
      expect((await send(HELLO, "k")).answer).not.toHaveProperty("replayOf");
      expect(calls).toHaveLength(2);
    });

    describe("on a full database", () => {
      const isFull = (sql: string) =>
        /^\s*SELECT/.test(sql) ? undefined : Promise.reject(new Error("D1_ERROR: Exceeded maximum DB size."));
      // Otherwise the app has no reason to save when the key was last used, which must not stop a request either.
      const forgetLastUse = () => store.batch([{ sql: "UPDATE credentials SET last_used_at = NULL" }]);

      it("repeats a kept answer, and stops a new request before anything is paid", async () => {
        const first = await send(HELLO, "kept");
        expect(calls).toHaveLength(1);
        await forgetLastUse();

        beforeWrite = isFull;
        const again = await send(HELLO, "kept");
        expect([again.status, again.answer.replayOf]).toEqual([200, first.answer.requestId]);
        const refused = await send(HELLO, "new");
        expect([refused.status, refused.answer.error]).toEqual([500, "Something went wrong"]);
        expect(refused.record).toMatchObject({ error: expect.stringContaining("Exceeded maximum DB size") as string });
        expect(calls).toHaveLength(1);
        expect((await send(HELLO, undefined)).status).toBe(200);
        expect(calls).toHaveLength(2);

        await Promise.all(background);
        beforeWrite = () => undefined;
        const later = await send(HELLO, "new");
        expect([later.status, later.answer.replayOf]).toEqual([200, undefined]);
        expect(calls).toHaveLength(3);
      });

      it("gives the caller what was paid for when it fills up during the translation", async () => {
        provider = (text, target) => {
          beforeWrite = isFull;
          return `${target}: ${text}`;
        };
        const { status, answer } = await send(HELLO, "k");
        expect([status, answer.results["fr-FR"]?.content]).toEqual([200, "fr-FR: Hello"]);
        expect(printedLines()).toContain(`Couldn't keep the answer for request ${answer.requestId}`);
        expect((await send(HELLO, "k")).answer.code).toBe("REQUEST_IN_PROGRESS");
        // Once the lock ends, a repeat finds no room for its key, so it doesn't pay again either.
        await endLocks();
        expect((await send(HELLO, "k")).status).toBe(500);
        expect(calls).toHaveLength(1);
      });
    });

    it("gives the key back when the claim's reply is lost, and calls nobody", async () => {
      const lossy: SqlDatabase = {
        ...db,
        all: async (sql, params) => {
          const found = await db.all(sql, params);
          if (sql.startsWith("INSERT INTO translation_replays")) throw new Error("connection lost");
          return found;
        },
      };
      expect((await send(HELLO, "k", { on: build({ db: lossy }) })).status).toBe(500);
      await Promise.all(background);
      expect(calls).toEqual([]);
      expect(await rows()).toEqual([]);
    });

    it("keeps an answer for an hour, or for as long as the deployment says, and clears old ones a few at a time", async () => {
      await send(HELLO, "hour");
      await send(HELLO, "days", { on: build({ translationLimits: { replayMs: 48 * HOUR } }) });
      const [hour, days] = (await rows()).map((r) => (Date.parse(String(r.expires_at)) - Date.now()) / HOUR);
      expect(hour).toBeCloseTo(1, 1);
      expect(days).toBeCloseTo(48, 1);

      // After that time the key is free for any request, not only for the same one.
      for (const body of [{ ...HELLO, content: "Bye" }, HELLO]) {
        await endAt(Date.now());
        expect((await send(body, "hour")).answer).toMatchObject({ results: { "fr-FR": { content: `fr-FR: ${body.content}` } } });
      }
      expect(calls).toHaveLength(4);

      const old = Array.from({ length: 15 }, (_, i) => ({
        sql: "INSERT INTO translation_replays VALUES (?, 'f', 'r', 'bookshop', 'default', '{}', ?, ?)",
        params: [`old-${i}`, i, new Date(Date.now() - (15 - i) * 1000).toISOString()],
      }));
      await store.batch([{ sql: "DELETE FROM translation_replays" }, ...old]);
      await send(HELLO, "a");
      // The newest go first.
      expect((await rows()).map((r) => r.id).filter((id) => String(id).startsWith("old-"))).toEqual([
        "old-0",
        "old-1",
        "old-2",
        "old-3",
        "old-4",
      ]);
      await send(HELLO, "b");
      expect(await rows()).toHaveLength(2);
    });

    it("keeps an answer of 1.9 MB, and refuses to repeat a larger one without saying so", async () => {
      const on = build({ translationLimits: { bytes: 3_000_000 } });
      const bodyOf = (data: string) => ({ ...HELLO, format: "json", fields: ["title"], content: { title: "Hello", data } });
      const bytes = (text: unknown) => new TextEncoder().encode(String(text)).length;
      await send(bodyOf(""), "empty", { on });
      const spare = 1_900_000 - bytes((await rows())[0]?.answer);
      // Three bytes a character, so that a count of characters would keep every one of these.
      const fits = "語".repeat(Math.floor(spare / 3)) + "a".repeat(spare % 3);
      const first = await send(bodyOf(fits), "fits", { on });
      expect(bytes((await rows()).find((r) => r.request_id === first.answer.requestId)?.answer)).toBe(1_900_000);
      const again = await send(bodyOf(fits), "fits", { on });
      expect(again.answer.replayOf).toBe(first.answer.requestId);
      expect(again.answer.results).toEqual(first.answer.results);

      const larger = await send(bodyOf(`${fits}a`), "larger", { on });
      expect(larger).toMatchObject({ status: 200, answer: { status: "success" } });
      const row = (await rows()).find((r) => r.request_id === larger.answer.requestId);
      expect(row?.answer).toBe("");
      expect(Date.parse(String(row?.expires_at)) - Date.now()).toBeGreaterThan(HOUR - 60_000);
      const repeat = () => send(bodyOf(`${fits}a`), "larger", { on });
      const refused = await repeat();
      expect(refused).toMatchObject({ status: 409, retryAfter: null, answer: { code: "ANSWER_NOT_KEPT" } });
      expect(refused.answer.error).toContain(`${larger.answer.requestId}, finished and was paid for`);
      expect(refused.answer.error).toContain("too large to keep");
      expect(refused.answer.error).toContain("a new key translates and pays again");
      expect(refused.record.translation).toEqual({ code: "ANSWER_NOT_KEPT" });
      expect((await send(HELLO, "larger", { on })).answer.code).toBe("IDEMPOTENCY_KEY_REUSED");
      await setGrants(account, [grant(["translate"], { project: "library" })]);
      expect((await repeat()).answer.code).toBe("SOURCE_NOT_AVAILABLE");
      await setGrants(account, [grant(["translate"])]);
      expect((await repeat()).answer.code).toBe("ANSWER_NOT_KEPT");
      expect(calls).toHaveLength(3);

      await endAt(Date.now());
      expect((await repeat()).status).toBe(200);
      expect(calls).toHaveLength(4);
      expect(printedLines()).toBe("");
    });

    it("keeps answers while there is room for all of them, and only says so about the rest until some expire", async () => {
      await send(HELLO, "first");
      const [{ bytes, answer }] = (await rows()) as [Record<string, unknown>];
      expect(bytes).toBe(new TextEncoder().encode(String(answer)).length);
      const twoAnswers = 2 * Number(bytes);
      expect((await send(HELLO, "second", { on: build({ translationLimits: { replayBytes: twoAnswers - 1 } }) })).status).toBe(200);
      expect((await rows()).map((r) => r.bytes).sort()).toEqual([0, bytes]);
      expect(printedLines()).toContain("Didn't keep the answer for request");
      printed.mockClear();

      const on = build({ translationLimits: { replayBytes: twoAnswers } });
      expect((await send(HELLO, "third", { on })).status).toBe(200);
      expect(printedLines()).toBe("");
      // The room is shared, so the answers of one account can leave none for another.
      const other = await createAccount(grant(["translate"]));
      const over = await send(HELLO, "fourth", { on, as: other.secret });
      expect(over).toMatchObject({ status: 200, answer: { status: "success", results: { "fr-FR": { content: "fr-FR: Hello" } } } });
      expect(printedLines()).toBe(
        `Didn't keep the answer for request ${over.answer.requestId}: all kept answers may have ${twoAnswers} bytes together (replayBytes)`,
      );
      const paid = calls.length;
      const refused = await send(HELLO, "fourth", { on, as: other.secret });
      expect(refused).toMatchObject({ status: 409, retryAfter: null, answer: { code: "ANSWER_NOT_KEPT" } });
      expect(refused.answer.error).toContain(`${over.answer.requestId}, finished and was paid for`);
      expect(refused.answer.error).toContain("too large to keep, or there was no room for it");
      for (const key of ["first", "third"]) expect((await send(HELLO, key, { on })).answer).toHaveProperty("replayOf");
      expect(calls).toHaveLength(paid);

      await endAt(Date.now());
      await send(HELLO, "fifth", { on });
      expect((await send(HELLO, "fifth", { on })).answer).toHaveProperty("replayOf");
      expect(calls).toHaveLength(paid + 1);
    });

    it("never keeps more than there is room for when several requests finish at once", async () => {
      await send(HELLO, "size");
      const bytes = Number((await rows())[0]?.bytes);
      await endAt(Date.now());
      const on = build({ translationLimits: { replayBytes: 3 * bytes } });
      const all = await Promise.all(Array.from({ length: 8 }, (_, i) => send(HELLO, `at-once-${i}`, { on })));
      expect(all.map(({ status }) => status)).toEqual(Array(8).fill(200));
      expect((await rows()).map((r) => r.bytes).sort()).toEqual([...Array(5).fill(0), ...Array(3).fill(bytes)]);
    });

    it("lets drafts, publishing and requests without a key go on when all the room is used up", async () => {
      expect((await send(HELLO, "before")).status).toBe(200);
      await store.batch([plant("full", { bytes: DEFAULT_TRANSLATION_LIMITS.replayBytes, expiresAt: Date.now() + HOUR })]);
      const scope = { project: "outlet", source: "all", locale: "fr-FR" };
      await publish(
        { after: project("outlet") },
        { after: { kind: "term", value: { id: "mug", scope, source: "Mug", translation: "Tasse" } } },
      );

      provider = (text) => (text.includes("Mug") ? "Un mug" : text);
      const outlet = { project: "outlet", content: "A Mug\n\nHello", targetLocales: ["fr-FR"] };
      const plain = await send(outlet, undefined);
      expect(plain).toMatchObject({ status: 200, record: { translation: { release: 1 } } });
      expect(plain.answer.results["fr-FR"]?.warnings.concat(plain.answer.results["fr-FR"].errors)).toMatchObject([
        { code: "GLOSSARY_MISMATCH" },
      ]);
      expect(await rows()).toHaveLength(2);

      expect((await send(HELLO, "after")).status).toBe(200);
      expect(printedLines()).toContain("Didn't keep the answer for request");
      expect((await send(HELLO, "before")).answer).toHaveProperty("replayOf");
      expect((await send(HELLO, "after")).answer.code).toBe("ANSWER_NOT_KEPT");
    });

    it("counts the new answer of a key that another request took over, and not the old one", async () => {
      const bytes = await sizeOf(HELLO);
      const on = build({ translationLimits: { replayBytes: 2 * bytes } });
      await send(HELLO, "k", { on });
      await endAt(Date.now());
      const retry = slowProvider();
      const taken = send(HELLO, "k", { on });
      await retry.asked;
      expect(await rows()).toMatchObject([{ answer: null, bytes: 0 }]);
      provider = (text, target) => `${target}: ${text}`;

      // With the old size still counted, the second of these would find no room.
      await send(HELLO, "x", { on });
      await send(HELLO, "y", { on });
      expect(printedLines()).toBe("");
      expect((await rows()).map((r) => r.bytes).sort()).toEqual([0, bytes, bytes]);
      retry.answer("fr-FR: Hello");
      const { answer } = await taken;
      expect(printedLines()).toBe(
        `Didn't keep the answer for request ${answer.requestId}: all kept answers may have ${2 * bytes} bytes together (replayBytes)`,
      );
      expect((await send(HELLO, "k", { on })).answer.code).toBe("ANSWER_NOT_KEPT");
    });

    it("does nothing, and says nothing, when a late first run saves after another request took the key", async () => {
      const bytes = await sizeOf(HELLO);
      const on = build({ translationLimits: { replayBytes: bytes } });
      async function lateAndRetry(key: string) {
        const first = slowProvider();
        const late = send(HELLO, key, { on });
        await first.asked;
        await endLocks();
        const second = slowProvider();
        const retry = send(HELLO, key, { on });
        await second.asked;
        first.answer("fr-FR: Hello");
        const finished = await late;
        await Promise.all(background);
        const [lock] = await store.all(
          "SELECT * FROM translation_replays WHERE id IN (SELECT id FROM translation_replays WHERE answer IS NULL)",
        );
        expect(lock).toMatchObject({ answer: null, bytes: 0 });
        expect(lock?.request_id).not.toBe(finished.answer.requestId);
        second.answer("fr-FR: Hello");
        return { finished, retried: await retry };
      }

      // Room for one answer: if the late run's size counted, the retry would find none.
      const empty = await lateAndRetry("a");
      expect([empty.finished.status, empty.retried.status]).toEqual([200, 200]);
      expect(printedLines()).toBe("");
      expect((await rows()).map((r) => [r.request_id, r.bytes])).toEqual([[empty.retried.answer.requestId, bytes]]);

      // No room left: the late run is the one that says nothing, the request that has the key says so.
      const full = await lateAndRetry("b");
      expect(printed.mock.calls).toHaveLength(1);
      expect(printedLines()).toContain(full.retried.answer.requestId);
      expect(printedLines()).not.toContain(full.finished.answer.requestId);
    });

    it("answers, and still clears expired answers, when the save is refused", async () => {
      await store.batch([0, 1, 2].map((i) => plant(`old-${i}`, { bytes: i, expiresAt: Date.now() - HOUR })));
      beforeWrite = (sql) => (sql.startsWith("UPDATE translation_replays") ? Promise.reject(new Error("disk is full")) : undefined);
      const { status, answer } = await send(HELLO, "k");
      await Promise.all(background);
      expect([status, answer.status]).toEqual([200, "success"]);
      expect(printed.mock.calls).toHaveLength(1);
      expect(printedLines()).toContain(`Couldn't keep the answer for request ${answer.requestId}: Error: disk is full`);
      expect(await rows()).toMatchObject([{ request_id: answer.requestId, answer: null }]);
    });

    it("keeps and repeats the answer when clearing expired answers fails, and doesn't wait for it", async () => {
      const clearing = (sql: string) => sql.includes("ORDER BY expires_at DESC");
      await store.batch([plant("old", { bytes: 1, expiresAt: Date.now() - HOUR })]);
      beforeWrite = (sql) => (clearing(sql) ? Promise.reject(new Error("busy")) : undefined);
      const first = await send(HELLO, "k");
      await Promise.all(background);
      expect(printed.mock.calls).toHaveLength(1);
      expect(printedLines()).toContain(`Couldn't delete expired answers for request ${first.answer.requestId}: Error: busy`);
      expect((await rows()).map((r) => r.id)).toContain("old");
      beforeWrite = () => undefined;
      expect((await send(HELLO, "k")).answer.replayOf).toBe(first.answer.requestId);

      let release: () => void = () => undefined;
      const hung = new Promise<void>((resolve) => (release = resolve));
      beforeWrite = (sql) => (clearing(sql) ? hung : undefined);
      try {
        expect((await send(HELLO, "other")).status).toBe(200);
        expect((await send(HELLO, "other")).answer).toHaveProperty("replayOf");
      } finally {
        release();
      }
      expect(calls).toHaveLength(2);
    });

    it("counts bytes, not characters, and the limit is exact", async () => {
      const body = { ...HELLO, content: `${"語".repeat(40)}🚀é` };
      await send(body, "size");
      const [row] = await rows();
      const stored = String(row?.answer);
      const bytes = new TextEncoder().encode(stored).length;
      expect(row?.bytes).toBe(bytes);
      expect(bytes).toBeGreaterThan(stored.length + 80);

      for (const [most, fits] of [
        [bytes, true],
        [bytes - 1, false],
        [stored.length, false],
      ] as const) {
        await clearRows();
        printed.mockClear();
        const on = build({ translationLimits: { replayBytes: most } });
        expect((await send(body, `limit-${most}`, { on })).status).toBe(200);
        expect(
          (await rows()).map((r) => r.bytes),
          `${most}`,
        ).toEqual([fits ? bytes : 0]);
        expect(printedLines() === "", `${most}`).toBe(fits);
        // With nothing left, even a small answer finds no room.
        if (fits) expect((await send(HELLO, "more", { on })).status).toBe(200);
        if (fits) expect((await rows()).map((r) => r.bytes).sort()).toEqual([0, bytes]);
      }
    });

    it("clears expired answers before older ones, also marks and crashed locks, and never a live answer or lock", async () => {
      const gone = Date.now() - HOUR;
      const later = Date.now() + HOUR;
      await store.batch([
        ...Array.from({ length: 24 }, (_, i) => plant(`small-${i}`, { bytes: i + 1, expiresAt: gone })),
        ...Array.from({ length: 3 }, (_, i) => plant(`large-${i}`, { bytes: 1_000_000, expiresAt: gone + 1_000 })),
        ...Array.from({ length: 8 }, (_, i) => plant(`mark-${i}`, { answer: "", expiresAt: gone })),
        ...Array.from({ length: 8 }, (_, i) => plant(`crashed-${i}`, { answer: null, expiresAt: gone })),
        plant("live", { bytes: 5_000_000, expiresAt: later }),
        plant("running", { answer: null, expiresAt: later }),
      ]);
      const counts: number[] = [];
      for (let i = 0; i < 5; i++) {
        await send(HELLO, `steady-${i}`);
        await Promise.all(background);
        counts.push(await expiredCount(), (await rows()).length);
        if (i === 0) expect((await rows()).filter((r) => String(r.id).startsWith("large-"))).toEqual([]);
      }
      // Ten go per request, and each request adds one row of its own.
      expect(counts).toEqual([33, 36, 23, 27, 13, 18, 3, 9, 0, 7]);
      expect((await rows()).map((r) => r.id)).toEqual(expect.arrayContaining(["live", "running"]));
    });

    it.each([
      ["text", { content: "Hello\n\nBasket" }],
      ["markdown", { format: "markdown", fields: ["title"], content: "---\ntitle: Basket\n---\n\n# Hello\n\nBasket" }],
      ["mdx", { format: "mdx", fields: ["title"], content: "---\ntitle: Basket\n---\n\n<Note>Hello</Note>\n" }],
      ["json", { format: "json", fields: ["a", "list.*"], content: { a: "Basket", n: 1, none: null, list: ["Hello", "Bad {{x}}"] } }],
      ["yaml", { format: "yaml", fields: ["a", "list.*"], content: "a: Basket\nlist: [Hello, 'Bad {{x}}']\n" }],
      ["toml", { format: "toml", fields: ["a", "b"], content: 'a = "Basket"\nb = "Hello"\nn = 1\n' }],
      ["catalog", { format: "catalog", content: { a: "Basket", g: { b: "Hello", c: "Bad {{x}}" } } }],
    ])("reads back a %s answer with glossary details and a locale that failed", async (_format, rest) => {
      await setGrants(account, [grant(["translate", "glossary:read"])]);
      provider = (words, target) => {
        if (target === "pt-PT") throw new Error(PROVIDER_WORDS);
        return words.includes("Bad") ? "Cassé" : words.includes("Basket") ? "Votre sac" : `${target}: ${words}`;
      };
      const body = { ...HELLO, targetLocales: ["fr-FR", "pt-PT"], ...rest };
      const first = await send(body, "k");
      expect(first).toMatchObject({ status: 200, answer: { status: "partial" } });
      expect(first.answer.results["pt-PT"]).not.toHaveProperty("content");
      expect(first.text).toContain("Panier");
      const paid = calls.length;
      const again = await send(body, "k");
      expect(again.answer.replayOf).toBe(first.answer.requestId);
      expect(bare(again)).toBe(bare(first));
      expect(calls).toHaveLength(paid);
      expect(printedLines()).toBe("");
    });

    it("belongs to the service account, not to the API key it was sent with", async () => {
      const first = await send(HELLO, "k");
      const rotated = (await admin(`/api/service-accounts/${account.id}/keys`, { name: "New" })) as { secret: string };
      expect((await send(HELLO, "k", { as: rotated.secret })).answer.replayOf).toBe(first.answer.requestId);
      const other = await createAccount(grant(["translate"]));
      expect((await send(HELLO, "k", { as: other.secret })).answer).not.toHaveProperty("replayOf");
      expect((await send({ ...HELLO, content: "Other" }, "k", { as: other.secret })).answer.code).toBe("IDEMPOTENCY_KEY_REUSED");
    });

    it("checks the account's rights again before each replay", async () => {
      const body = { ...HELLO, targetLocales: ["fr-FR", "pt-PT"] };
      const first = await send(body, "k");
      const refusal = async (...grants: AccountGrant[]) => {
        await setGrants(account, grants);
        const { status, answer, text } = await send(body, "k");
        expect(text).not.toContain("fr-FR: Hello");
        return [status, answer.code];
      };
      expect(await refusal(grant(["glossary:read"]))).toEqual([403, "SOURCE_NOT_AVAILABLE"]);
      expect(await refusal(grant(["translate"], { project: "library" }))).toEqual([403, "SOURCE_NOT_AVAILABLE"]);
      expect(await refusal(grant(["translate"], { locale: "fr-FR" }))).toEqual([403, "TARGET_NOT_AVAILABLE"]);
      await setGrants(account, [grant(["translate"])], true);
      expect((await send(body, "k")).status).toBe(401);
      await setGrants(account, [grant(["translate"])]);
      expect((await send(body, "k")).answer.replayOf).toBe(first.answer.requestId);
    });

    it("checks them where the first request ran, when the request names no project", async () => {
      const { project: _, ...unnamed } = HELLO;
      const only = (id: string) => setGrants(account, [grant(["translate"], { project: id })]);
      await only("bookshop");
      const first = await send(unnamed, "k");
      expect(first.record.translation).toMatchObject({ project: "bookshop" });
      await only("library");
      expect((await send(unnamed, "k")).answer.code).toBe("SOURCE_NOT_AVAILABLE");
      expect((await send(unnamed, "new")).record.translation).toMatchObject({ project: "library" });
      await setGrants(account, [grant(["translate"])]);
      expect((await send(unnamed, "k")).answer.replayOf).toBe(first.answer.requestId);
    });

    it("shows a missed glossary entry by the account's rights at that moment, and never in the log", async () => {
      // One entry is an error, and the other only warns.
      provider = (text) => (text.includes("Basket") ? "Votre sac" : text.includes("Wishlist") ? "Vos favoris" : text);
      const body = { ...HELLO, content: "Your Basket\n\nYour Wishlist\n\nHello" };
      const problems = ({ answer }: Sent) => [answer.results["fr-FR"]?.errors, answer.results["fr-FR"]?.warnings];
      const message = "The translation doesn't follow the glossary";
      const hidden = [[{ code: "GLOSSARY_MISMATCH", message, segment: "1" }], [{ code: "GLOSSARY_MISMATCH", message, segment: "2" }]];
      const detailed = [
        [{ ...hidden[0]?.[0], details: [expect.stringContaining("Panier")] }],
        [{ ...hidden[1]?.[0], details: [expect.stringContaining("Souhaits")] }],
      ];
      const rights = (...permissions: Permission[]) => setGrants(account, [grant(permissions)]);

      const first = await send(body, "blind");
      expect(problems(first)).toEqual(hidden);
      expect(problems(await send(body, "blind"))).toEqual(hidden);
      await rights("translate", "glossary:read");
      expect(problems(await send(body, "blind"))).toEqual(detailed);

      expect(problems(await send(body, "reader"))).toEqual(detailed);
      expect(problems(await send(body, "reader"))).toEqual(detailed);
      await rights("translate");
      const lost = await send(body, "reader");
      expect(lost.answer.replayOf).toEqual(expect.any(String));
      expect(problems(lost)).toEqual(hidden);
      expect(lost.text).not.toMatch(/Panier|Souhaits/);
      expect(JSON.stringify(logged)).not.toMatch(/Panier|Souhaits|Votre sac|Basket/);
    });

    it("refuses a key it can't use, and never stores or repeats one", async () => {
      for (const bad of ["", "two words", "one, two", "k".repeat(256), "clé"]) {
        const { status, answer, text, record } = await send(HELLO, bad);
        expect([status, answer.code], bad).toEqual([400, "INVALID_REQUEST"]);
        expect(answer.error).toContain("Idempotency-Key must be 1 to 255");
        if (bad !== "") expect(text + JSON.stringify(record)).not.toContain(bad);
      }
      expect(calls).toEqual([]);
      const long = "!~Key/".repeat(43).slice(0, 255);
      await send(HELLO, long);
      expect((await send(HELLO, long)).answer).toHaveProperty("replayOf");
      expect((await send({ ...HELLO, content: "Other" }, long)).text).not.toContain("Key/");
      expect(JSON.stringify([await rows(), logged])).not.toContain("Key/");

      // The content is only there as a fingerprint, which differs by key: without the key, guessing a short text proves nothing.
      await send(HELLO, "k");
      expect(JSON.stringify(await rows())).not.toContain('"Hello"');
      expect(new Set((await rows()).map((r) => r.fingerprint)).size).toBe(2);
    });

    it("refuses content nested too deep to compare, like any other", async () => {
      const deep = `${'{"a":'.repeat(20_000)}"Hello"${"}".repeat(20_000)}`;
      const body = `{"project":"bookshop","format":"json","fields":["**"],"targetLocales":["fr-FR"],"content":${deep}}`;
      const headers = { ...JSON_BODY, authorization: `Bearer ${account.secret}`, "idempotency-key": "k" };
      const response = await app.fetch(new Request(`${ORIGIN}/api/v1/translate`, { method: "POST", headers, body }));
      expect([response.status, ((await response.json()) as Answer).code]).toEqual([400, "INVALID_CONTENT"]);
    });

    it("asks the database nothing more for a request without a key", async () => {
      // The first request of an app may also note when the API key was last used.
      await send(HELLO, undefined);
      statements = [];
      await send(HELLO, undefined);
      const plain = statements;
      statements = [];
      await send(HELLO, "k");
      const about = (sql: string) => sql.includes("translation_replays");
      expect(plain.filter(about)).toEqual([]);
      expect(statements.filter((sql) => !about(sql))).toEqual(plain);
      // Looking it up, claiming it, and saving the answer in one write with the cleanup.
      expect(statements.filter(about).map((sql) => sql.split(/\s/)[0])).toEqual(["SELECT", "INSERT", "UPDATE", "DELETE"]);
      expect(await rows()).toHaveLength(1);
    });

    it("holds the caller up until the request's time limit when the save never answers, and no longer", async () => {
      let release: () => void = () => undefined;
      const stuck = new Promise<void>((resolve) => (release = resolve));
      beforeWrite = (sql) => (sql.startsWith("UPDATE translation_replays") ? stuck : undefined);
      try {
        const { done, elapsed, timers } = await onFakeClock(() => send(HELLO, "k"));
        expect(done).toMatchObject({ status: 200, answer: { status: "success", results: { "fr-FR": { content: "fr-FR: Hello" } } } });
        expect(elapsed).toBe(DEFAULT_TRANSLATION_LIMITS.timeMs);
        expect(timers).toBe(0);
        expect((await send(HELLO, "k")).answer.code).toBe("REQUEST_IN_PROGRESS");
      } finally {
        release();
      }
      // A save that comes late still counts.
      await Promise.all(background);
      expect((await send(HELLO, "k")).answer).toHaveProperty("replayOf");
      expect(calls).toHaveLength(1);
    });

    it("keeps its data and takes keys after an upgrade from the schema without translation_replays", async () => {
      expect(await store.all("SELECT MAX(version) AS version FROM schema_version")).toEqual([{ version: 19 }]);
      await store.batch([
        { sql: "DROP TABLE translation_replays" },
        { sql: "DROP INDEX entities_layer" },
        { sql: "DROP INDEX drafts_layer" },
        { sql: "ALTER TABLE entities DROP COLUMN layer" },
        { sql: "ALTER TABLE drafts DROP COLUMN layer" },
        { sql: "ALTER TABLE requests DROP COLUMN summary" },
        { sql: "DROP TRIGGER drafts_version_new" },
        { sql: "DROP TRIGGER drafts_version_changed" },
        { sql: "ALTER TABLE drafts DROP COLUMN version" },
        { sql: "DELETE FROM schema_version WHERE version >= 15" },
      ]);
      const kept = await dataRows();
      expect(kept.service_accounts).not.toHaveLength(0);
      expect(kept.credentials).not.toHaveLength(0);
      expect(kept.entities).not.toHaveLength(0);

      const upgraded = build();
      await upgraded.fetch(new Request(`${ORIGIN}/api/state`));
      expect(await dataRows()).toEqual(kept);
      expect(await store.all("SELECT MAX(version) AS version FROM schema_version")).toEqual([{ version: 19 }]);
      expect(await store.all("SELECT name FROM sqlite_master WHERE name GLOB 'translation_replays*' ORDER BY name")).toEqual([
        { name: "translation_replays" },
        { name: "translation_replays_expiry" },
      ]);

      // The glossary term is still used, so the preferred translation of "Basket" is checked.
      provider = () => "Votre sac";
      const body = { ...HELLO, content: "Your Basket\n\nHello" };
      const first = await send(body, "after", { on: upgraded });
      expect(first.answer.results["fr-FR"]?.warnings.concat(first.answer.results["fr-FR"].errors)).toMatchObject([
        { code: "GLOSSARY_MISMATCH" },
      ]);
      const paid = calls.length;
      const again = await send(body, "after", { on: upgraded });
      expect(again.answer.replayOf).toBe(first.answer.requestId);
      expect(bare(again)).toBe(bare(first));
      expect(calls).toHaveLength(paid);
    });

    it("answers 504 and frees the key when nothing was finished in time, and keeps what was finished", async () => {
      provider = () => new Promise(() => undefined);
      const { stopAt } = callTimes(0, DEFAULT_TRANSLATION_LIMITS);
      const none = await onFakeClock(() => send(HELLO, "late"));
      expect(none.done).toMatchObject({ status: 504, answer: { code: "DEADLINE_EXCEEDED" } });
      expect(none.elapsed).toBe(stopAt);
      expect(await rows()).toEqual([]);
      provider = (text, target) => `${target}: ${text}`;
      const retry = await send(HELLO, "late");
      expect(retry.answer).toMatchObject({ status: "success", results: { "fr-FR": { content: "fr-FR: Hello" } } });
      expect(retry.answer).not.toHaveProperty("replayOf");
      expect(calls).toHaveLength(2);

      provider = (text, target) => (target === "pt-PT" ? new Promise(() => undefined) : `${target}: ${text}`);
      const body = { ...HELLO, targetLocales: ["fr-FR", "pt-PT"] };
      const { done: first } = await onFakeClock(() => send(body, "some"));
      expect(first).toMatchObject({
        status: 200,
        answer: {
          status: "partial",
          results: { "fr-FR": { content: "fr-FR: Hello" }, "pt-PT": { errors: [{ code: "DEADLINE_EXCEEDED" }] } },
        },
      });
      const paid = calls.length;
      const again = await send(body, "some");
      expect(again.answer.replayOf).toBe(first.answer.requestId);
      expect(bare(again)).toBe(bare(first));
      expect(calls).toHaveLength(paid);
    });

    it("gives the key back when a rate limit used up the time, so that the same request can be tried later", async () => {
      provider = () => Promise.reject(Object.assign(new Error("Slow down"), { providerError: { kind: "busy", status: 429 } }));
      // Many calls, because a small request has used all of its own before the time is up.
      const content = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`m${i}`, "word ".repeat(1500).trim()]));
      const body = { ...HELLO, format: "catalog", content, targetLocales: ["fr-FR", "pt-PT"] };
      const { done: limited } = await onFakeClock(() => send(body, "limited"));
      expect(limited).toMatchObject({ status: 504, answer: { code: "DEADLINE_EXCEEDED" } });
      expect(limited.answer.error).toContain("Try again later");
      expect(await rows()).toEqual([]);

      provider = (text, target) => `${target}: ${text}`;
      const later = await send(body, "limited");
      expect(later.answer.status).toBe("success");
      expect(later.answer).not.toHaveProperty("replayOf");
    });

    const damaged = (part: object) =>
      JSON.stringify({
        status: "success",
        usage: {},
        results: { "fr-FR": { status: "success", content: "STORED-WORDS", warnings: [], errors: [], ...part } },
      });
    it.each([
      ["a cut-off answer", `{"status":"success","results":{"fr-FR":{"content":"STORED-WORDS`],
      ["null", "null"],
      ["an empty object", "{}"],
      ["a list", `["STORED-WORDS"]`],
      ["a text", `"STORED-WORDS"`],
      ["results that aren't there", `{"status":"success","results":null,"note":"STORED-WORDS"}`],
      ["a list of results", `{"status":"success","usage":{},"results":["STORED-WORDS"]}`],
      ["a locale without a result", `{"status":"success","usage":{},"results":{"fr-FR":null},"note":"STORED-WORDS"}`],
      ["a locale that lost its parts", `{"status":"success","usage":{},"results":{"fr-FR":{"content":"STORED-WORDS"}}}`],
      ["a warning that is empty", damaged({ warnings: [null] })],
      ["an error without a code", damaged({ errors: [{ message: "STORED-WORDS" }] })],
      ["results without a status", `{"usage":{},"results":{},"note":"STORED-WORDS"}`],
    ])("refuses clearly, without a half answer or a call, when the stored answer is %s", async (_what, stored) => {
      const { requestId } = (await send(HELLO, "k")).answer;
      for (const permissions of [["translate"], ["translate", "glossary:read"]] as Permission[][]) {
        await setGrants(account, [grant(permissions)]);
        await store.batch([{ sql: "UPDATE translation_replays SET answer = ?", params: [stored] }]);
        const refused = await send(HELLO, "k");
        expect(refused).toMatchObject({ status: 409, retryAfter: null, answer: { code: "ANSWER_NOT_KEPT" } });
        expect(refused.answer.error).toContain(`${requestId}, finished and was paid for, but its answer can't be read back`);
        expect(Object.keys(refused.answer).sort()).toEqual(["code", "error", "requestId"]);
        expect(refused.text).not.toContain("STORED-WORDS");
        expect(printedLines()).toContain(`Couldn't read the stored answer of request ${requestId}`);
        expect(JSON.stringify(logged) + printedLines()).not.toContain("STORED-WORDS");
      }
      expect(calls).toHaveLength(1);
    });

    describe("repeats an answer byte for byte", () => {
      const fields = ["title", "10", "2", "n.*", "a.10", "a.2", "a.list.*"];
      const text = String.raw`Say \"hi\" \\ bye, 🚀 and A\u2028B\u2029C`;
      const request = (format: string, content: string, rest = "") =>
        `{"project":"bookshop","format":"${format}","targetLocales":["fr-FR","pt-PT"]${rest},"content":${content}}`;
      const catalog = String.raw`{"title":"${text}","10":"Ten","2":"Two","cart":{"10":"In ten","2":"In two","deep":{"__proto__":{"x":"Proto"},"bad":"Broken {{x}}"}},"__proto__":{"y":"Group"}}`;
      const json = String.raw`{"title":"${text}","n":[1,2.5,-0,1e21,0.1,null,true],"nothing":null,"10":"Ten","2":"Two","a":{"10":"In ten","2":"In two","__proto__":"Proto","list":["One","Two {{x}}"]},"__proto__":{"p":"Group"}}`;
      const markdown = JSON.stringify(
        [
          '---\ntitle: "Say \\"hi\\" \\\\ bye 🚀"\n10: ten\n---',
          "# Heading 🚀",
          'Words with "quotes", a backslash \\ and A\u2028B.',
          "> Quote\n>\n> - Item one\n>   - Broken {{x}}\n> - Item two",
          "1. First\n2. Second",
        ].join("\n\n"),
      );

      it.each([
        ["catalog", request("catalog", catalog), 2],
        ["json", request("json", json, `,"fields":${JSON.stringify(fields)}`), 2],
        ["markdown", request("markdown", markdown, `,"fields":["title"]`), 0],
      ])("for a %s with a failed text", async (_format, body, protoKeys) => {
        provider = (words, target) => (words.includes("{{x}}") && target === "fr-FR" ? "Cassé" : `${target}: ${words}`);
        const first = await send(body, "k");
        expect(first).toMatchObject({ status: 200, answer: { status: "partial" } });
        expect(first.answer.results["fr-FR"]?.errors).not.toEqual([]);
        expect(first.text).toContain("\u2028");
        expect(first.text).toContain("🚀");
        expect(first.text.split('"__proto__"').length - 1).toBe(protoKeys * 2);
        const paid = calls.length;
        const again = await send(body, "k");
        expect(again.answer.replayOf).toBe(first.answer.requestId);
        expect(bare(again)).toBe(bare(first));
        expect(calls).toHaveLength(paid);
      });
    });

    describe("a slow start", () => {
      const { lastCallAt, stopAt } = callTimes(0, DEFAULT_TRANSLATION_LIMITS);
      /** Every wait before the first call. A new one needs a line here, and has to go through `wait` in src/translation/setup.ts. */
      const STEPS: { step: string; asks: RegExp; /** What may still run once it comes back late. */ then?: RegExp }[] = [
        { step: "the migration", asks: /schema_version/, then: /schema_version/ },
        { step: "the deployment's own sign-in", asks: /^identity$/ },
        { step: "the credential", asks: /FROM credentials/ },
        { step: "the service account", asks: /FROM service_accounts/ },
        { step: "the credential's last use", asks: /^UPDATE credentials/ },
        { step: "the body", asks: /^body$/ },
        { step: "the prices", asks: /FROM model_prices/ },
        { step: "the projects", asks: /FROM entities/ },
        { step: "the deleted content sources", asks: /FROM retired_sources/ },
        { step: "the model settings", asks: /FROM model_settings/ },
        { step: "who has the Idempotency-Key", asks: /^SELECT \* FROM translation_replays/ },
        { step: "the pinned release", asks: /FROM source_delivery/ },
        { step: "the release", asks: /FROM releases/ },
        { step: "the glossary", asks: /^file .*(?<!default)\.json$/ },
        { step: "the glossary for other locales", asks: /^file .*default\.json$/ },
        // Only then can it be given back.
        { step: "taking the Idempotency-Key", asks: /^INSERT INTO translation_replays/, then: /^\s*DELETE FROM translation_replays/ },
        { step: "who took the Idempotency-Key first", asks: /^after a lost claim: SELECT/ },
      ];
      const SHORT_504 = {
        error: "Time ran out before the translation started, and nothing was sent to a model. Try again later",
        code: "DEADLINE_EXCEEDED",
      };

      /** What the app waited for, in order. */
      let waits: string[];
      /** The step that hangs, once: until `finish`, which can also make it fail. */
      let hung: { asks: RegExp; reached: boolean; until: Promise<void>; finish: (error?: Error) => void };
      function hang(asks: RegExp): void {
        let finish: (error?: Error) => void = () => undefined;
        const until = new Promise<void>((done, fail) => (finish = (error) => (error ? fail(error) : done())));
        hung = { asks, reached: false, until, finish };
      }
      async function reach(wait: string): Promise<void> {
        waits.push(wait);
        if (hung.reached || !hung.asks.test(wait)) return;
        hung.reached = true;
        await hung.until;
      }
      /** An app that has yet to migrate, as in a new process or Worker. */
      const coldApp = (): Constellation =>
        build({
          snapshots: { put: snapshots.put, get: (key) => reach(`file ${key}`).then(() => snapshots.get(key)) },
          identity: async () => {
            await reach("identity");
            return { machine: "ci" };
          },
        });
      const body = (): ReadableStream<Uint8Array> =>
        new ReadableStream({
          async pull(controller) {
            await reach("body");
            controller.enqueue(new TextEncoder().encode(JSON.stringify(HELLO)));
            controller.close();
          },
        });
      const settled = async (): Promise<void> => {
        for (let turn = 0; turn < 20; turn++) await new Promise((resume) => setTimeout(resume, 0));
        await Promise.all(background);
      };
      /** Lets another request with the same key win between this one's look at the key and its claim. */
      async function loseClaim(key: string): Promise<string> {
        beforeWrite = () => undefined;
        const { answer } = await send(HELLO, key);
        beforeWrite = (sql) => reach(sql.startsWith("SELECT * FROM translation_replays") ? `after a lost claim: ${sql}` : sql);
        return answer.requestId;
      }

      beforeAll(async () => {
        await admin(`/api/service-accounts/${account.id}/identities`, { name: "CI", subject: "ci" });
      });
      beforeEach(async () => {
        // Otherwise the app has no reason to save it.
        await store.batch([{ sql: "UPDATE credentials SET last_used_at = NULL" }]);
        waits = [];
        hang(/^nothing$/);
        beforeWrite = (sql) => reach(sql);
      });

      it("has every step in the list above", async () => {
        let beforeCalls: string[] = [];
        provider = (text) => {
          beforeCalls = beforeCalls.concat(waits);
          waits = [];
          return text;
        };
        expect((await send(body(), "by-key", { on: coldApp() })).status).toBe(200);
        waits = [];
        expect((await send(body(), "by-identity", { on: coldApp(), as: null })).status).toBe(200);
        const listed = STEPS.filter(({ step }) => step !== "who took the Idempotency-Key first");
        expect(beforeCalls.filter((wait) => !listed.some(({ asks }) => asks.test(wait)))).toEqual([]);
        expect(listed.filter(({ asks }) => !beforeCalls.some((wait) => asks.test(wait)))).toEqual([]);
      });

      describe.each([
        { end: "time runs out", late: "finishes" },
        { end: "time runs out", late: "fails" },
        { end: "the caller leaves", late: "finishes" },
      ])("when $end and the step $late later", ({ end, late }) => {
        it.each(STEPS)("answers without waiting for $step, and goes on with nothing", async ({ step, asks, then }) => {
          const on = coldApp();
          const as = step === "the deployment's own sign-in" ? null : account.secret;
          let winner: string | undefined;
          if (step === "who took the Idempotency-Key first")
            beforeWrite = async (sql) => {
              if (sql.startsWith("INSERT INTO translation_replays")) winner = await loseClaim("k");
            };
          hang(asks);
          const caller = new AbortController();
          const isStuck = (): boolean => {
            if (hung.reached && end === "the caller leaves") caller.abort();
            return hung.reached;
          };
          const { done, elapsed, timers } = await onFakeClock(() => send(body(), "k", { on, as, signal: caller.signal }), isStuck);
          const paid = winner === undefined ? 0 : 1;
          expect(calls).toHaveLength(paid);
          expect(timers).toBe(0);
          const { requestId } = done.answer;
          if (end === "time runs out") {
            expect([done.status, done.answer, elapsed]).toEqual([504, { ...SHORT_504, requestId }, stopAt]);
          } else {
            expect([done.status, done.answer.code, elapsed]).toEqual([499, "CANCELLED", 0]);
          }
          expect(done.record.translation).toEqual({ code: done.answer.code });

          // Not even a migration that still hangs holds up the next request.
          expect((await send(HELLO, undefined, { on })).status).toBe(200);
          expect(calls).toHaveLength(paid + 1);

          waits = [];
          hung.finish(late === "fails" ? new Error("connection lost") : undefined);
          await settled();
          expect(waits.filter((wait) => !then?.test(wait))).toEqual([]);
          expect(calls).toHaveLength(paid + 1);
          expect(logged.filter((record) => record.requestId === requestId)).toHaveLength(1);

          waits = [];
          const retry = await send(HELLO, "k", { on });
          expect([retry.status, retry.answer.replayOf]).toEqual([200, winner]);
          expect(waits.filter((wait) => wait.includes("schema_version"))).toEqual([]);
        });
      });

      // The time limit's timer can't fire while the app computes, so every wait looks at the clock itself.
      // Not the last two steps: with the key taken the next step is the first call, which the time of calls stops.
      it.each(STEPS.slice(0, -2))("starts nothing more when the app is busy past the time after $step", async ({ step, asks, then }) => {
        // Straight after the migration, so that the deployment's own sign-in comes next.
        const as = step === "the deployment's own sign-in" || step === "the migration" ? null : account.secret;
        const paid = calls.length;
        await clearRows();
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          hang(asks);
          const sent = send(body(), "k", { on: coldApp(), as });
          // The body hangs from the start, and is only read after the credential's last use.
          const isReached = () => hung.reached && (step !== "the body" || waits.some((wait) => /^UPDATE credentials/.test(wait)));
          // Waits at least once: a new stream starts on its body by itself, which isn't a wait the app started.
          do await new Promise((resume) => setTimeout(resume, 0));
          while (!isReached());
          const started = waits.length;
          vi.setSystemTime(Date.now() + stopAt);
          hung.finish();
          const { status, answer, record } = await sent;
          await settled();
          expect([status, answer, record.translation]).toEqual([
            504,
            { ...SHORT_504, requestId: answer.requestId },
            { code: "DEADLINE_EXCEEDED" },
          ]);
          expect(waits.slice(started).filter((wait) => !then?.test(wait))).toEqual([]);
          expect(calls).toHaveLength(paid);
          expect(await rows()).toEqual([]);
        } finally {
          vi.useRealTimers();
        }
      });

      it("keeps the give-back of a claim that landed late for waitUntil, until it is done", async () => {
        hang(/^INSERT INTO translation_replays/);
        await clearRows();
        const before = background.length;
        const { done } = await onFakeClock(
          () => send(body(), "k", { on: coldApp() }),
          () => hung.reached,
        );
        expect(done.status).toBe(504);
        const pending = Symbol("pending");
        const kept = Promise.all(background.slice(before));
        expect(await Promise.race([kept, new Promise((resume) => setTimeout(resume, 0, pending))])).toBe(pending);
        hung.finish();
        await kept;
        expect(await rows()).toEqual([]);
      });

      it("takes its time off the calls, and keeps what they finish", async () => {
        const signInTakes = (ms: number) => {
          hang(/FROM credentials/);
          beforeWrite = (sql) => {
            if (sql.includes("FROM credentials")) setTimeout(() => ((hung.reached = false), hung.finish()), ms);
            return reach(sql);
          };
        };
        const request = { ...HELLO, targetLocales: ["fr-FR", "pt-PT"] };
        const run = (key: string) => {
          waits = [];
          return onFakeClock(
            () => send(request, key),
            // Taking the key is the last step.
            () => hung.reached || waits.some((wait) => wait.startsWith("INSERT INTO translation_replays")),
          );
        };
        const calledAt: number[] = [];
        provider = (text, target) => {
          calledAt.push(Date.now());
          return target === "pt-PT" ? new Promise(() => undefined) : `${target}: ${text}`;
        };

        signInTakes(40_000);
        const start = Date.now();
        const slow = await run("slow");
        expect(slow.elapsed).toBe(stopAt);
        expect(calledAt).toHaveLength(2);
        for (const at of calledAt) expect(at - start).toBeGreaterThanOrEqual(40_000);
        expect(slow.done).toMatchObject({
          status: 200,
          answer: {
            status: "partial",
            results: { "fr-FR": { content: "fr-FR: Hello" }, "pt-PT": { errors: [{ code: "DEADLINE_EXCEEDED" }] } },
          },
        });
        expect((await send(request, "slow")).answer.replayOf).toBe(slow.done.answer.requestId);

        signInTakes(lastCallAt + 1);
        const tooSlow = await run("too-slow");
        expect(tooSlow.elapsed).toBe(stopAt);
        expect(tooSlow.done).toMatchObject({
          status: 504,
          answer: {
            error:
              "Time ran out before anything was translated. Nothing was sent to a model. Try again later, or send fewer texts if it keeps happening",
            code: "DEADLINE_EXCEEDED",
            usage: { calls: 0 },
          },
        });
        expect(calledAt).toHaveLength(2);
        // The key is free again, so trying again later works with the same one.
        provider = (text, target) => `${target}: ${text}`;
        const later = await send(request, "too-slow");
        expect([later.status, later.answer.status, later.answer.replayOf]).toEqual([200, "success", undefined]);
      });

      it("starts one new migration for one that hangs, whatever becomes of the old one", async () => {
        const on = coldApp();
        const migrations = (): number => waits.filter((wait) => wait.startsWith("CREATE TABLE IF NOT EXISTS schema_version")).length;
        const { setTimeout: realTimeout } = globalThis;
        const pass = async (ms: number): Promise<void> => {
          for (let turn = 0; turn < 20; turn++) await new Promise((resume) => realTimeout(resume, 0));
          await vi.advanceTimersByTimeAsync(ms);
          for (let turn = 0; turn < 20; turn++) await new Promise((resume) => realTimeout(resume, 0));
        };
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        try {
          hang(/schema_version/);
          const old = hung;
          const first = send(HELLO, undefined, { on });
          await pass(stopAt / 2);
          const second = send(HELLO, undefined, { on });
          await pass(stopAt / 2);
          expect((await first).status).toBe(504);
          expect(migrations()).toBe(1);

          hang(/schema_version/);
          const third = send(HELLO, undefined, { on });
          await pass(0);
          expect(migrations()).toBe(2);
          // The second request gives up on the old one while the new one runs, and then the old one fails.
          await pass(stopAt / 2);
          expect((await second).status).toBe(504);
          old.finish(new Error("connection lost"));
          const fourth = send(HELLO, undefined, { on });
          await pass(0);
          expect(migrations()).toBe(2);

          hung.finish();
          expect([(await third).status, (await fourth).status]).toEqual([200, 200]);
          expect((await send(HELLO, undefined, { on })).status).toBe(200);
          expect(migrations()).toBe(2);
          // Whoever gave up on the old one handed it to `waitUntil`, for others who still wait for it.
          expect(background).toHaveLength(2);
        } finally {
          vi.useRealTimers();
        }
      });

      it("reads nothing more for a caller without a valid key", async () => {
        const on = coldApp();
        await send(HELLO, undefined, { on });
        waits = [];
        const headers = { ...JSON_BODY, authorization: `Bearer cst_${"x".repeat(43)}` };
        const request = new Request(`${ORIGIN}/api/v1/translate`, { method: "POST", headers, body: JSON.stringify(HELLO) });
        expect([(await on.fetch(request)).status, request.bodyUsed]).toEqual([401, false]);
        expect(waits.filter((wait) => !wait.includes("FROM credentials"))).toEqual([]);
      });
    });
  });
}
