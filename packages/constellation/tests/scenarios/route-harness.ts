// Web APIs only. What the route table and route flows share: an app whose answers are written down as one line each, with
// the headers, the database writes and the log record that came with them.
import { expect } from "vitest";

import type {
  Constellation,
  ConstellationOptions,
  SnapshotStore,
  SqlDatabase,
  createConstellation,
  passkeys,
} from "../../src/server/index.js";

export interface RouteHost {
  createConstellation: typeof createConstellation;
  passkeys: typeof passkeys;
  storage(): { db: SqlDatabase; snapshots: SnapshotStore };
}

export const ORIGIN = "https://constellation.test";
export const ADMIN = "inger@example.com";
/** Signed in, with no grants. */
export const NOBODY = "noor@example.com";
export const SUBJECT = `${"a".repeat(32)}.access`;
export const WRONG_KEY = `cst_${"b".repeat(43)}`;

/** What an answer should say, what it should write to storage, and what its log record holds beside the route. */
export interface Cell {
  says: string;
  writes?: string[];
  log?: string;
}

export const fail = (status: number, error: string, code?: string): Cell => ({
  says: `${status} "${error}"${code ? ` [${code}]` : ""}`,
});
/** A JSON answer, by its top-level fields. */
export const ok = (fields: string): Cell => ({ says: `200 {${fields}}` });

export const NOT_FOUND = fail(404, "Not found");
export const SIGN_IN = fail(401, "Sign in to use Constellation", "SIGN_IN_REQUIRED");
export const NO_KEY = fail(401, "Send a service account key as a Bearer token");
export const BROKE: Cell = { ...fail(500, "Something went wrong"), log: "error" };
export const OLD_PAGE = fail(400, "This page is from before an update. Reload it, then try again.");

export function line(cell: Cell, route: string, { writes = [], account = false }: { writes?: string[]; account?: boolean } = {}): string {
  const all = [...new Set([...writes, ...(cell.writes ?? [])])].sort();
  return [
    cell.says,
    all.length > 0 ? `writes ${all.join(" ")}` : "",
    `@${route}`,
    account ? "+account" : "",
    cell.log ? `+${cell.log}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** The headers of every JSON answer, left out of a line. */
const JSON_HEADERS = "cache-control: no-store; content-type: application/json; charset=utf-8";

const WRITE = /^\s*(INSERT|UPDATE|DELETE)\s+(?:OR\s+\w+\s+)?(?:INTO\s+|FROM\s+)?(\w+)/i;
const SIGNS: Record<string, string> = { INSERT: "+", UPDATE: "~", DELETE: "-" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface Sent {
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array> | null | undefined;
  signal?: AbortSignal | undefined;
}

export interface Answered {
  line: string;
  status: number;
  headers: Headers;
  text: string;
  body: Record<string, unknown>;
  /** A HEAD answer without a body, which is all a caller ever sees of one. */
  bodiless: boolean;
}

/** Puts a HEAD answer's line together without its body, so a router that drops it passes too. */
export const withoutBody = (text: string): string => text.replace(/^(\d+) (?:"[^"]*"(?: \[\w+\])?|\{[^}]*\})/, "$1");

/** Test sign-in: a header names the person, or the machine identity the deployment verified. */
export const headerIdentity: ConstellationOptions["identity"] = async (request) => {
  const email = request.headers.get("x-test-person");
  if (email) return { email };
  const machine = request.headers.get("x-test-machine");
  return machine ? { machine } : null;
};

export function harness(host: RouteHost) {
  const storage = host.storage();
  const written = new Set<string>();
  const records: Record<string, unknown>[] = [];
  const later: Promise<unknown>[] = [];
  /** The service account the lines' `+account` stands for. */
  let accountId = "";

  const note = (sql: string): void => {
    const [, verb = "", table] = WRITE.exec(sql) ?? [];
    if (table) written.add(`${SIGNS[verb.toUpperCase()]}${table}`);
  };
  /** Writes down what is asked of `inner`, done or not. A test's own database goes through it too. */
  const recording = (inner: SqlDatabase): SqlDatabase => ({
    all: (sql, params) => (note(sql), inner.all(sql, params)),
    batch: (statements) => (statements.forEach(({ sql }) => note(sql)), inner.batch(statements)),
  });
  const db = recording(storage.db);
  const snapshots: SnapshotStore = {
    get: (key) => storage.snapshots.get(key),
    put: (key, body) => (written.add("+snapshot"), storage.snapshots.put(key, body)),
  };

  const app = (options: Partial<ConstellationOptions> = {}): Constellation =>
    host.createConstellation({
      db,
      snapshots,
      admins: [ADMIN],
      identity: headerIdentity,
      log: (record) => records.push({ ...record }),
      waitUntil: (work) => later.push(work),
      ...options,
    });

  /** So the writes of one answer don't depend on the ones before: the visit, the key's last use and the price refresh. */
  async function forget(): Promise<void> {
    await storage.db.batch([
      { sql: "DELETE FROM people WHERE email IN (?, ?)", params: [ADMIN, NOBODY] },
      { sql: "UPDATE credentials SET last_used_at = NULL" },
      { sql: "DELETE FROM model_price_refreshes" },
    ]);
  }

  async function ask(on: Constellation, { method = "GET", path, headers = {}, body = null, signal }: Sent): Promise<Answered> {
    written.clear();
    records.length = 0;
    const stream = body instanceof ReadableStream ? { duplex: "half" } : {};
    const init = { method, headers, body, ...(signal ? { signal } : {}), ...stream };
    const response = await on.fetch(new Request(`${ORIGIN}${path}`, init));
    await Promise.all(later.splice(0));
    const text = await response.text();
    const json = response.headers.get("content-type")?.startsWith("application/json") === true;
    const parsed = (json && text ? JSON.parse(text) : {}) as Record<string, unknown>;
    const id = response.headers.get("x-request-id") ?? "";
    const problems = UUID.test(id) ? [] : ["without a request id"];

    let says = "(file)";
    if (text === "") says = "";
    else if (json && response.status >= 400) {
      const { error, code, requestId, ...rest } = parsed;
      if (requestId !== id) problems.push("with another requestId than its header");
      const extra = Object.keys(rest).sort().join(",");
      says = `"${String(error).replace(/\d+ seconds?/, "N seconds")}"${code ? ` [${String(code)}]` : ""}${extra ? ` {${extra}}` : ""}`;
    } else if (json) {
      if ("requestId" in parsed && parsed.requestId !== id) problems.push("with another requestId than its header");
      says = `{${Object.keys(parsed).sort().join(",")}}`;
    }

    // "N" says the header agrees with the wait the message names, however long it is.
    const wait = /(\d+) seconds?/.exec(String(parsed.error))?.[1];
    const shown = [...response.headers]
      .filter(([name]) => name !== "x-request-id")
      .map(([name, value]) => {
        if (name === "set-cookie") return `${name}: ${value.replace(/=[\w-]{20,};/, "=TOKEN;")}`;
        return `${name}: ${name === "retry-after" && value === wait ? "N" : value}`;
      })
      .sort()
      .join("; ");

    const [record, ...more] = records;
    const { requestId, route, status, durationMs, serviceAccountId, translation, error, ...unknown } = record ?? {};
    if (!record || more.length > 0) problems.push(`with ${records.length} log records`);
    else if (requestId !== id || status !== response.status || typeof durationMs !== "number")
      problems.push("with a log record of another answer");
    if (record && unknown.method !== method) problems.push(`logged as ${String(unknown.method)}`);
    if (Object.keys(unknown).some((key) => key !== "method")) problems.push("with new log fields");
    const what = translation as { code?: string; status?: string; replayOf?: string } | undefined;

    const answered = line(
      {
        says: [response.status, says, shown === JSON_HEADERS ? "" : `<${shown}>`, ...problems].filter((part) => part !== "").join(" "),
        writes: [...written],
        log: [what ? `translation=${what.code ?? what.status ?? (what.replayOf ? "replay" : "?")}` : "", error === undefined ? "" : "error"]
          .filter(Boolean)
          .join(" +"),
      },
      String(route),
      { account: serviceAccountId !== undefined && serviceAccountId === accountId },
    );
    return {
      line: answered,
      status: response.status,
      headers: response.headers,
      text,
      body: parsed,
      bodiless: method === "HEAD" && text === "",
    };
  }

  /** A request that has to work, for setting up what the tables look at. */
  async function must(on: Constellation, path: string, body?: unknown, headers: Record<string, string> = { "x-test-person": ADMIN }) {
    const sent =
      body === undefined
        ? { path, headers }
        : { method: "POST", path, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) };
    const answer = await ask(on, sent);
    expect(answer.status, `${path} ${answer.text}`).toBe(200);
    return answer.body;
  }

  /** The bookshop, published once with a draft on top, and a service account with a key and a linked machine identity. */
  async function seed(on: Constellation) {
    const global = { project: "shared", source: "all", locale: "global" };
    const items = [
      {
        kind: "project",
        value: {
          id: "bookshop",
          name: "Bookshop",
          locales: ["pt-PT", "fr-FR"],
          sourceLocale: "en-GB",
          useShared: { rules: true, dnt: true, terms: true },
          sources: [
            { id: "default", name: "Default" },
            { id: "help", name: "Help" },
          ],
        },
      },
      {
        kind: "rule",
        value: {
          id: "tone",
          ruleId: "tone",
          scope: global,
          category: "tone",
          instruction: "Be warm.",
          send: "always",
          terms: [],
          pattern: "",
        },
      },
      { kind: "dnt", value: { id: "d1", scope: global, term: "Bookshop" } },
    ];
    const saved = await must(on, "/api/drafts", { items: items.map((after) => ({ after, base: null })) });
    const preview = await must(on, "/api/preview", { drafts: saved.drafts });
    await must(on, "/api/publish?answer=overview", preview.publish);
    const grants = [{ project: "bookshop", source: "*", locale: "*", permissions: ["glossary:read", "glossary:draft", "translate"] }];
    const account = await must(on, "/api/service-accounts", { name: "Build", grants, key: { name: "CI" } });
    accountId = String(account.id);
    await must(on, `/api/service-accounts/${accountId}/identities?answer=overview`, { name: "Deploy", subject: SUBJECT });
    await must(on, "/api/drafts", { items: [{ after: { kind: "dnt", value: { id: "d2", scope: global, term: "Draft" } }, base: null }] });
    return { accountId, key: (account.key as { secret: string }).secret };
  }

  return { db: storage.db, snapshots: storage.snapshots, recording, app, ask, forget, must, seed, records };
}

export type Harness = ReturnType<typeof harness>;
