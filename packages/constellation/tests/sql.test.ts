import { describe, expect, it } from "vitest";

import { type ApprovalRequest, type Entity, entityRef, entityScope } from "../src/changes.js";
import { scopeKey } from "../src/model.js";
import { sqlite } from "../src/node/index.js";
import { type SqlStatement, TOO_MANY_REQUESTS, migrate } from "../src/server/sql.js";
import {
  insertModelSettingChange,
  insertPublish,
  insertRelease,
  lastPublish,
  loadModelSettings,
  loadReleases,
  loadRequest,
  loadRequests,
  loadWorkspace,
  publishEntities,
  saveModelSettings,
  saveRequest,
} from "../src/server/store.js";
import { BLOG_DE, GLOBAL, at, change, dnt, inflection, marker, project, rule, summaryOf, term } from "./fixtures.js";

/** `tables` as they read after the upgrade: releases gain an empty `dropped` and requests no `summary`, since nothing older recorded them. */
const upgraded = (tables: Record<string, unknown>[][]) =>
  tables.map((rows) =>
    rows.map((row) => ("snapshot" in row ? { ...row, dropped: "[]" } : "changes" in row ? { ...row, summary: null } : row)),
  );

/** The first migration's tables that a later one changes, for schemas built by hand. */
const ENTRY_TABLES = [
  { sql: "CREATE TABLE entities (ref TEXT PRIMARY KEY, position INTEGER NOT NULL, entity TEXT NOT NULL)" },
  {
    sql: "CREATE TABLE drafts (ref TEXT PRIMARY KEY, id TEXT NOT NULL, scope TEXT NOT NULL, before TEXT, after TEXT, by TEXT NOT NULL, at TEXT NOT NULL)",
  },
];

describe("migrate", () => {
  it("renames the columns of a pre-rename schema", async () => {
    const db = sqlite();
    await db.batch([
      { sql: "CREATE TABLE schema_version (version INTEGER NOT NULL)" },
      ...ENTRY_TABLES,
      ...[1, 2, 3, 4].map((version) => ({ sql: "INSERT INTO schema_version (version) VALUES (?)", params: [version] })),
      { sql: "CREATE TABLE recovery_links (hash TEXT PRIMARY KEY)" },
      { sql: "CREATE TABLE events (id TEXT PRIMARY KEY)" },
      { sql: "CREATE TABLE requests (id TEXT PRIMARY KEY, by TEXT NOT NULL, at TEXT NOT NULL, status TEXT NOT NULL)" },
      {
        sql: "CREATE TABLE releases (site TEXT NOT NULL, number INTEGER NOT NULL, locales TEXT NOT NULL DEFAULT '[]', note TEXT NOT NULL DEFAULT '', by TEXT NOT NULL DEFAULT '', at TEXT NOT NULL DEFAULT '', snapshot TEXT NOT NULL DEFAULT '', PRIMARY KEY (site, number))",
      },
      { sql: "CREATE TABLE delivery (site TEXT PRIMARY KEY, token_hash TEXT, pin INTEGER, fetched_at TEXT, fetched_release INTEGER)" },
      { sql: "INSERT INTO releases (site, number) VALUES ('blog', 1)" },
      { sql: "INSERT INTO delivery (site, pin) VALUES ('blog', 1)" },
    ]);

    await migrate(db);

    expect(await db.all("SELECT project, source, number FROM releases")).toEqual([{ project: "blog", source: "default", number: 1 }]);
    expect(await db.all("SELECT project, source, pin FROM source_delivery")).toEqual([{ project: "blog", source: "default", pin: 1 }]);
    expect(await db.all("SELECT MAX(version) AS version FROM schema_version")).toEqual([{ version: 19 }]);
  });

  it("gives existing releases, pins and fetches to the default source and drops project tokens", async () => {
    const db = sqlite();
    await db.batch([
      { sql: "CREATE TABLE schema_version (version INTEGER NOT NULL)" },
      ...ENTRY_TABLES,
      ...[1, 2, 3, 4, 5, 6, 7, 8].map((version) => ({ sql: "INSERT INTO schema_version (version) VALUES (?)", params: [version] })),
      { sql: "CREATE TABLE requests (id TEXT PRIMARY KEY, by TEXT NOT NULL, at TEXT NOT NULL, status TEXT NOT NULL)" },
      { sql: "CREATE TABLE events (id TEXT PRIMARY KEY)" },
      {
        sql: "CREATE TABLE releases (project TEXT NOT NULL, number INTEGER NOT NULL, locales TEXT NOT NULL, note TEXT NOT NULL, by TEXT NOT NULL, at TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY (project, number))",
      },
      { sql: "CREATE TABLE delivery (project TEXT PRIMARY KEY, token_hash TEXT, pin INTEGER, fetched_at TEXT, fetched_release INTEGER)" },
      {
        sql: "INSERT INTO releases VALUES ('blog', 1, '[\"de-DE\"]', 'n', 'a', 't', 'bundles/blog/1-x.json'), ('blog', 2, '[]', '', 'a', 't', 'bundles/blog/2-x.json')",
      },
      { sql: "INSERT INTO delivery VALUES ('blog', 'hash', 1, 'then', 2), ('www', 'other', NULL, NULL, NULL)" },
    ]);

    await migrate(db);

    expect(await db.all("SELECT project, source, number, snapshot FROM releases ORDER BY number")).toEqual([
      { project: "blog", source: "default", number: 1, snapshot: "bundles/blog/1-x.json" },
      { project: "blog", source: "default", number: 2, snapshot: "bundles/blog/2-x.json" },
    ]);
    expect(await db.all("SELECT * FROM source_delivery")).toEqual([
      { project: "blog", source: "default", pin: 1, fetched_at: "then", fetched_release: 2, highest_release: 2 },
    ]);
    await expect(db.all("SELECT * FROM delivery")).rejects.toThrow(/no such table/);
  });

  it("upgrades main's schema with real rows: project tokens go, everything else stays", async () => {
    const db = sqlite();
    // Every earlier migration, as main ran them.
    const main: typeof db = {
      all: (sql, params) => db.all(sql, params),
      batch: (statements) =>
        statements.some((s) => s.sql.includes("service_accounts")) ? Promise.reject(new Error("not yet")) : db.batch(statements),
    };
    await expect(migrate(main)).rejects.toThrow("not yet");
    expect(await db.all("SELECT MAX(version) AS version FROM schema_version")).toEqual([{ version: 9 }]);
    const request: ApprovalRequest = {
      id: "r1",
      by: "roberta@example.com",
      at: "2026-01-01T00:00:00.000Z",
      note: "Please",
      changes: [],
      status: "pending",
      settledBy: null,
      settledAt: null,
      comment: "",
      preview: "digest",
    };
    await db.batch([
      { sql: "INSERT INTO delivery (project, token_hash) VALUES ('blog', 'hash'), ('www', NULL)" },
      { sql: "INSERT INTO source_delivery VALUES ('blog', 'default', 1, 'then', 2, 2), ('blog', 'mobile', NULL, 'now', 1, 1)" },
      {
        sql: "INSERT INTO releases (project, source, number, locales, note, by, at, snapshot) VALUES ('blog', 'default', 1, '[]', '', 'a', 't', 'k1'), ('blog', 'default', 2, '[]', '', 'a', 't', 'k2'), ('blog', 'mobile', 1, '[]', '', 'a', 't', 'm1')",
      },
      {
        sql: "INSERT INTO requests (id, by, at, note, changes, status, comment, preview) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params: [
          request.id,
          request.by,
          request.at,
          request.note,
          JSON.stringify(request.changes),
          request.status,
          request.comment,
          request.preview,
        ],
      },
      {
        sql: "INSERT INTO events (id, at, by, type, title, detail, request_id) VALUES ('e', 't', 'roberta@example.com', 'request', 'x', '', 'r1')",
      },
    ]);
    const kept = ["SELECT * FROM source_delivery ORDER BY project, source", "SELECT * FROM releases ORDER BY project, source, number"];
    const before = await Promise.all(kept.map((sql) => db.all(sql)));

    await migrate(db);

    expect(await db.all("SELECT MAX(version) AS version FROM schema_version")).toEqual([{ version: 19 }]);
    expect(await Promise.all(kept.map((sql) => db.all(sql)))).toEqual(upgraded(before));
    expect(await loadRequests(db)).toEqual([summaryOf(request)]);
    expect(await loadRequest(db, "r1")).toEqual(request);
    await expect(db.all("SELECT * FROM delivery")).rejects.toThrow(/no such table/);
    expect(await db.all("SELECT * FROM service_accounts")).toEqual([]);
    expect(await db.all("SELECT * FROM credentials")).toEqual([]);
    expect(await db.all("SELECT id, by, title, request_id, credential FROM events")).toEqual([
      { id: "e", by: "roberta@example.com", title: "x", request_id: "r1", credential: null },
    ]);
    // The request cap applies to service accounts only.
    const by = (who: string, i: number) =>
      saveRequest({ ...request, id: `${who}-${i}`, by: who, at: `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z` });
    await db.batch(Array.from({ length: 20 }, (_, i) => by("service-account:ci", i)));
    await expect(db.batch([by("service-account:ci", 20)])).rejects.toThrow(TOO_MANY_REQUESTS);
    await db.batch(Array.from({ length: 21 }, (_, i) => by("roberta@example.com", i)));
  });

  it("upgrades a schema with service accounts and real rows through model settings and keys, keeping every row", async () => {
    const db = sqlite();
    // Every earlier migration, as main ran them.
    const main: typeof db = {
      all: (sql, params) => db.all(sql, params),
      batch: (statements) =>
        statements.some((s) => s.sql.includes("model_settings")) ? Promise.reject(new Error("not yet")) : db.batch(statements),
    };
    await expect(migrate(main)).rejects.toThrow("not yet");
    expect(await db.all("SELECT MAX(version) AS version FROM schema_version")).toEqual([{ version: 10 }]);
    await db.batch([
      { sql: "INSERT INTO service_accounts (id, name, grants, disabled, token_hash) VALUES ('ci', 'CI', '[]', 1, 'h')" },
      {
        sql: "INSERT INTO requests (id, by, at, note, changes, status, comment) VALUES ('r', 'service-account:ci', '2026-01-01T00:00:00.000Z', '', '[]', 'pending', '')",
      },
      { sql: "INSERT INTO people (email, name, grants) VALUES ('inger@example.com', 'Inger', '[]')" },
      { sql: "INSERT INTO source_delivery VALUES ('blog', 'default', 1, 'then', 2, 2)" },
      {
        sql: "INSERT INTO releases (project, source, number, locales, note, by, at, snapshot) VALUES ('blog', 'default', 1, '[]', '', 'a', 't', 'k1')",
      },
      { sql: "INSERT INTO publishes (number) VALUES (1), (2)" },
      { sql: "INSERT INTO retired_sources VALUES ('blog', 'mobile')" },
      {
        sql: "INSERT INTO events (id, at, by, type, title, detail, request_id) VALUES ('e', 't', 'service-account:ci', 'delivery', 'x', '', NULL)",
      },
    ]);
    // Keys drop the single token and give events a credential; every other column stays.
    const kept = [
      "SELECT id, name, grants, disabled FROM service_accounts",
      ...["requests", "people", "source_delivery", "releases", "publishes", "retired_sources"].map((table) => `SELECT * FROM ${table}`),
      "SELECT id, at, by, type, title, detail, request_id FROM events",
    ];
    const before = await Promise.all(kept.map((sql) => db.all(sql)));

    await migrate(db);

    expect(await db.all("SELECT MAX(version) AS version FROM schema_version")).toEqual([{ version: 19 }]);
    expect(await Promise.all(kept.map((sql) => db.all(sql)))).toEqual(upgraded(before));
    await expect(db.all("SELECT token_hash FROM service_accounts")).rejects.toThrow(/token_hash/);
    expect(await db.all("SELECT * FROM credentials")).toEqual([]);
    expect(await db.all("SELECT id, credential FROM events")).toEqual([{ id: "e", credential: null }]);
    // The guard reads the existing publishes: a change checked against the last one writes, an older one doesn't.
    const scope = { project: "blog", source: "default", locale: "global" };
    await db.batch([insertModelSettingChange(1, 2), saveModelSettings({ scope, settings: { maxTokens: 1024 }, revision: 1 })]);
    await expect(db.batch([insertModelSettingChange(2, 1)])).rejects.toThrow(/model_setting_changes.publish/);
    expect(await loadModelSettings(db)).toEqual([{ scope, settings: { maxTokens: 1024 }, revision: 1 }]);
  });

  it("reads releases from before `dropped` as dropping nothing, and stores it for new ones", async () => {
    const db = sqlite();
    const behind: typeof db = {
      all: (sql, params) => db.all(sql, params),
      batch: (statements) =>
        statements.some((s) => s.sql.includes("ADD COLUMN dropped")) ? Promise.reject(new Error("not yet")) : db.batch(statements),
    };
    await expect(migrate(behind)).rejects.toThrow("not yet");
    expect(await db.all("SELECT MAX(version) AS version FROM schema_version")).toEqual([{ version: 12 }]);
    await db.batch([
      {
        sql: "INSERT INTO releases (project, source, number, locales, note, by, at, snapshot) VALUES ('blog', 'default', 1, '[\"de-DE\"]', '', 'a', 't', 'k1')",
      },
    ]);

    await migrate(db);

    const meta = { project: "blog", source: "default", locales: [], note: "", by: "a", at: "t" };
    await db.batch([insertRelease({ ...meta, number: 2, dropped: ["ja-JP"], snapshot: "k2" })]);
    expect((await loadReleases(db)).map((r) => [r.number, r.locales, r.dropped])).toEqual([
      [1, ["de-DE"], []],
      [2, [], ["ja-JP"]],
    ]);
  });

  it("gives every stored entry and draft its layer, and the version before still writes both", async () => {
    const db = sqlite();
    const behind: typeof db = {
      all: (sql, params) => db.all(sql, params),
      batch: (statements) =>
        statements.some((s) => s.sql.includes("ADD COLUMN layer")) ? Promise.reject(new Error("not yet")) : db.batch(statements),
    };
    await expect(migrate(behind)).rejects.toThrow("not yet");
    const entities: Entity[] = [
      { kind: "project", value: project("blog", ["de-DE"]) },
      { kind: "rule", value: rule("r", "voice", GLOBAL, "Be warm.") },
      { kind: "dnt", value: dnt("d", at("blog", "global", "mobile"), "Acme") },
      { kind: "term", value: term("t", BLOG_DE, "Cart", "Warenkorb") },
      { kind: "readme", value: { scope: at("shared", "de-DE"), body: "Hi" } },
      { kind: "marker", value: marker("m", BLOG_DE, "terms", "Cart", "off") },
      { kind: "inflection", value: inflection("de", { suffixes: [["", "s"]] }) },
    ];
    // Exactly as the version before writes them, so on the upgraded database too.
    const store = (prefix: string) =>
      entities.flatMap((e, i) => [
        {
          sql: "INSERT INTO entities (ref, position, entity) VALUES (?, ?, ?)",
          params: [`${prefix}${entityRef(e)}`, i, JSON.stringify(e)],
        },
        {
          sql: "INSERT INTO drafts (ref, id, scope, before, after, by, at) VALUES (?, 'id', ?, ?, NULL, 'inger', 't')",
          params: [`${prefix}${entityRef(e)}`, JSON.stringify(entityScope(e)), JSON.stringify(e)],
        },
      ]);
    await db.batch(store("old "));

    await migrate(db);
    await db.batch(store("new "));

    for (const table of ["entities", "drafts"]) {
      const layers = await db.all(`SELECT ref, layer FROM ${table}`);
      expect(new Map(layers.map((r) => [r.ref, r.layer]))).toEqual(
        new Map(["old ", "new "].flatMap((prefix) => entities.map((e) => [`${prefix}${entityRef(e)}`, scopeKey(entityScope(e))]))),
      );
      const [plan] = await db.all(`EXPLAIN QUERY PLAN SELECT ref FROM ${table} WHERE layer = 'blog:all:de-DE' AND ref GLOB 'marker:*'`);
      expect(plan?.detail).toMatch(/^SEARCH .*\(layer=\? AND ref>\? AND ref<\?\)$/);
    }
  });

  it("keeps the order things were published in when the version before and this one take turns", async () => {
    const db = sqlite();
    await migrate(db);
    const entry = (id: string, instruction = id): Entity => ({ kind: "rule", value: rule(id, id, GLOBAL, instruction) });
    // The version before took the highest position plus one. Older ones still did, without a row in `publishes`.
    const before = (...ids: string[]) =>
      ids.map((id) => ({
        sql: `INSERT INTO entities (ref, position, entity) VALUES (?, (SELECT COALESCE(MAX(position), 0) + 1 FROM entities), ?)
              ON CONFLICT(ref) DO UPDATE SET entity = excluded.entity`,
        params: [`rule:${id}`, JSON.stringify(entry(id))],
      }));
    const publish = async (statements: (number: number) => SqlStatement[]) => {
      const number = (await lastPublish(db)) + 1;
      await db.batch([insertPublish(number), ...statements(number)]);
    };
    await db.batch(before("a", "b", "c"));
    await publish((n) => publishEntities([change(null, entry("d")), change(null, entry("e"))], n));
    await publish(() => before("f", "g"));
    // An edit stays in place, and an entry that is deleted and added again goes last.
    await publish((n) =>
      publishEntities([change(entry("b"), entry("b", "edited")), change(null, entry("h")), change(entry("a"), null)], n),
    );
    await publish((n) => publishEntities([change(null, entry("a"))], n));
    await publish(() => before("i"));
    await publish((n) => publishEntities([change(null, entry("j"))], n));
    expect((await loadWorkspace(db)).rules.map((r) => r.instruction)).toEqual(["edited", "c", "d", "e", "f", "g", "h", "a", "i", "j"]);
    const positions = await db.all("SELECT typeof(position) AS type, COUNT(DISTINCT position) AS places FROM entities GROUP BY 1");
    expect(positions).toEqual([{ type: "integer", places: 10 }]);
  });

  it("creates project columns on a fresh database and can run twice", async () => {
    const db = sqlite();
    await migrate(db);
    await migrate(db);
    await db.batch([
      {
        sql: "INSERT INTO releases (project, source, number, snapshot, locales, note, by, at) VALUES ('blog', 'default', 1, '{}', '[]', '', 'a', 't')",
      },
    ]);
    expect(await db.all("SELECT project, source FROM source_delivery")).toEqual([]);
    expect(await db.all("SELECT project, source FROM releases")).toEqual([{ project: "blog", source: "default" }]);
    // Release numbers are per source, and two projects can share source ids.
    const insert = (project: string, source: string) => ({
      sql: "INSERT INTO releases (project, source, number, snapshot, locales, note, by, at) VALUES (?, ?, 1, '{}', '[]', '', 'a', 't')",
      params: [project, source],
    });
    await db.batch([insert("blog", "mobile"), insert("www", "default")]);
    await expect(db.batch([insert("blog", "mobile")])).rejects.toThrow();
    expect(await db.all("SELECT project, source FROM retired_sources")).toEqual([]);
    expect(await db.all("SELECT number FROM publishes")).toEqual([]);
    expect(await db.all("SELECT ref FROM reviews")).toEqual([]);
    expect(await db.all("SELECT preview FROM requests")).toEqual([]);
    expect(await db.all("SELECT project, source, locale, settings, revision FROM model_settings")).toEqual([]);
    expect(await db.all("SELECT number, publish FROM model_setting_changes")).toEqual([]);
    expect(await db.all("SELECT id, name, grants, disabled FROM service_accounts")).toEqual([]);
    await expect(db.all("SELECT token_hash FROM service_accounts")).rejects.toThrow(/token_hash/);
    expect(await db.all("SELECT id, account, kind, secret_hash, subject, last_used_at, expires_at, revoked_at FROM credentials")).toEqual(
      [],
    );
    expect(await db.all("SELECT credential FROM events")).toEqual([]);
    await expect(db.all("SELECT * FROM delivery")).rejects.toThrow(/no such table/);
  });

  it("does not fail when another isolate applied the rename first", async () => {
    const db = sqlite();
    await db.batch([
      { sql: "CREATE TABLE schema_version (version INTEGER NOT NULL)" },
      ...ENTRY_TABLES,
      ...[1, 2, 3, 4].map((version) => ({ sql: "INSERT INTO schema_version (version) VALUES (?)", params: [version] })),
      { sql: "CREATE TABLE recovery_links (hash TEXT PRIMARY KEY)" },
      { sql: "CREATE TABLE events (id TEXT PRIMARY KEY)" },
      { sql: "CREATE TABLE requests (id TEXT PRIMARY KEY, by TEXT NOT NULL, at TEXT NOT NULL, status TEXT NOT NULL)" },
      {
        sql: "CREATE TABLE releases (site TEXT NOT NULL, number INTEGER NOT NULL, locales TEXT, note TEXT, by TEXT, at TEXT, snapshot TEXT)",
      },
      { sql: "CREATE TABLE delivery (site TEXT PRIMARY KEY, token_hash TEXT, pin INTEGER, fetched_at TEXT, fetched_release INTEGER)" },
    ]);
    let raced = false;
    const losing: typeof db = {
      all: (sql, params) => db.all(sql, params),
      async batch(statements) {
        if (!raced && statements.some((s) => s.sql.includes("RENAME COLUMN"))) {
          raced = true;
          await db.batch(statements);
        }
        return db.batch(statements);
      },
    };

    await expect(migrate(losing)).resolves.toBeUndefined();

    expect(raced).toBe(true);
    expect(await db.all("SELECT MAX(version) AS version FROM schema_version")).toEqual([{ version: 19 }]);
  });

  it("keeps releases as they are when another isolate already moved them to sources", async () => {
    const db = sqlite();
    await db.batch([
      { sql: "CREATE TABLE schema_version (version INTEGER NOT NULL)" },
      ...ENTRY_TABLES,
      ...[1, 2, 3, 4, 5, 6, 7, 8].map((version) => ({ sql: "INSERT INTO schema_version (version) VALUES (?)", params: [version] })),
      {
        sql: "CREATE TABLE releases (project TEXT NOT NULL, number INTEGER NOT NULL, locales TEXT NOT NULL, note TEXT NOT NULL, by TEXT NOT NULL, at TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY (project, number))",
      },
      { sql: "CREATE TABLE delivery (project TEXT PRIMARY KEY, token_hash TEXT, pin INTEGER, fetched_at TEXT, fetched_release INTEGER)" },
      { sql: "CREATE TABLE requests (id TEXT PRIMARY KEY, by TEXT NOT NULL, at TEXT NOT NULL, status TEXT NOT NULL)" },
      { sql: "CREATE TABLE events (id TEXT PRIMARY KEY)" },
      { sql: "INSERT INTO releases VALUES ('blog', 1, '[]', '', 'a', 't', 'k')" },
    ]);
    let raced = false;
    const losing: typeof db = {
      all: (sql, params) => db.all(sql, params),
      async batch(statements) {
        if (!raced && statements.some((s) => s.sql.includes("releases_by_source"))) {
          raced = true;
          await db.batch(statements);
          // The winner's publish lands before the loser's batch runs.
          await db.batch([{ sql: "INSERT INTO releases VALUES ('blog', 'mobile', 1, '[]', '', 'a', 't', 'm')" }]);
        }
        return db.batch(statements);
      },
    };

    await expect(migrate(losing)).resolves.toBeUndefined();

    expect(raced).toBe(true);
    expect(await db.all("SELECT project, source, number FROM releases ORDER BY source")).toEqual([
      { project: "blog", source: "default", number: 1 },
      { project: "blog", source: "mobile", number: 1 },
    ]);
    expect(await db.all("SELECT MAX(version) AS version FROM schema_version")).toEqual([{ version: 19 }]);
  });

  it("keeps the winner's service accounts when another isolate already dropped project tokens", async () => {
    const db = sqlite();
    const main: typeof db = {
      all: (sql, params) => db.all(sql, params),
      batch: (statements) =>
        statements.some((s) => s.sql.includes("service_accounts")) ? Promise.reject(new Error("not yet")) : db.batch(statements),
    };
    await expect(migrate(main)).rejects.toThrow("not yet");
    let raced = false;
    const losing: typeof db = {
      all: (sql, params) => db.all(sql, params),
      async batch(statements) {
        if (!raced && statements.some((s) => s.sql.includes("service_accounts"))) {
          raced = true;
          await db.batch(statements);
          // An admin creates an account on the winner before the loser's batch runs.
          await db.batch([{ sql: "INSERT INTO service_accounts (id, name, grants, token_hash) VALUES ('a', 'CI', '[]', 'h')" }]);
        }
        return db.batch(statements);
      },
    };

    await expect(migrate(losing)).resolves.toBeUndefined();

    expect(raced).toBe(true);
    expect(await db.all("SELECT id, name FROM service_accounts")).toEqual([{ id: "a", name: "CI" }]);
    expect(await db.all("SELECT MAX(version) AS version FROM schema_version")).toEqual([{ version: 19 }]);
  });

  it("still fails when a migration breaks and the database stays behind", async () => {
    const db = sqlite();
    const broken: typeof db = {
      all: (sql, params) => db.all(sql, params),
      batch: (statements) =>
        statements.some((s) => s.sql.includes("passkeys")) ? Promise.reject(new Error("boom")) : db.batch(statements),
    };

    await expect(migrate(broken)).rejects.toThrow("boom");
  });
});

describe("sqlite", () => {
  it("reports a full database as that, writes nothing, and takes smaller writes afterwards", async () => {
    const db = sqlite();
    await db.batch([{ sql: "CREATE TABLE notes (text TEXT)" }]);
    await db.all("PRAGMA max_page_count = 10");
    const note = (size: number) => ({ sql: "INSERT INTO notes (text) VALUES (?)", params: ["x".repeat(size)] });

    // SQLite ends the transaction itself here, so there is nothing left to roll back.
    await expect(db.batch([note(1), note(100_000)])).rejects.toThrow("database or disk is full");
    expect(await db.all("SELECT * FROM notes")).toEqual([]);

    await db.batch([note(1)]);
    expect(await db.all("SELECT * FROM notes")).toEqual([{ text: "x" }]);
    await expect(db.batch([note(1), { sql: "INSERT INTO missing VALUES (1)" }])).rejects.toThrow(/no such table/);
    expect(await db.all("SELECT * FROM notes")).toHaveLength(1);
  });
});
