import { describe, expect, it } from "vitest";

import { sqlite } from "../src/node/index.js";
import { migrate } from "../src/server/sql.js";

describe("migrate", () => {
  it("renames the columns of a pre-rename schema", async () => {
    const db = sqlite();
    await db.batch([
      { sql: "CREATE TABLE schema_version (version INTEGER NOT NULL)" },
      ...[1, 2, 3, 4].map((version) => ({ sql: "INSERT INTO schema_version (version) VALUES (?)", params: [version] })),
      { sql: "CREATE TABLE recovery_links (hash TEXT PRIMARY KEY)" },
      { sql: "CREATE TABLE events (id TEXT PRIMARY KEY)" },
      { sql: "CREATE TABLE requests (id TEXT PRIMARY KEY, by TEXT NOT NULL, at TEXT NOT NULL, status TEXT NOT NULL)" },
      { sql: "CREATE TABLE releases (site TEXT NOT NULL, number INTEGER NOT NULL, PRIMARY KEY (site, number))" },
      { sql: "CREATE TABLE delivery (site TEXT PRIMARY KEY, token_hash TEXT, pin INTEGER)" },
      { sql: "INSERT INTO releases (site, number) VALUES ('blog', 1)" },
      { sql: "INSERT INTO delivery (site, pin) VALUES ('blog', 1)" },
    ]);

    await migrate(db);

    expect(await db.all("SELECT project, number FROM releases")).toEqual([{ project: "blog", number: 1 }]);
    expect(await db.all("SELECT project, pin FROM delivery")).toEqual([{ project: "blog", pin: 1 }]);
    expect(await db.all("SELECT MAX(version) AS version FROM schema_version")).toEqual([{ version: 10 }]);
  });

  it("creates project columns on a fresh database and can run twice", async () => {
    const db = sqlite();
    await migrate(db);
    await migrate(db);
    await db.batch([
      { sql: "INSERT INTO releases (project, number, snapshot, locales, note, by, at) VALUES ('blog', 1, '{}', '[]', '', 'a', 't')" },
    ]);
    expect(await db.all("SELECT project FROM delivery")).toEqual([]);
    expect(await db.all("SELECT project FROM releases")).toEqual([{ project: "blog" }]);
    expect(await db.all("SELECT project, source FROM retired_sources")).toEqual([]);
    expect(await db.all("SELECT number FROM publishes")).toEqual([]);
    expect(await db.all("SELECT ref FROM reviews")).toEqual([]);
    expect(await db.all("SELECT preview FROM requests")).toEqual([]);
    expect(await db.all("SELECT id, name, grants, disabled FROM service_accounts")).toEqual([]);
    await expect(db.all("SELECT token_hash FROM service_accounts")).rejects.toThrow(/token_hash/);
    expect(await db.all("SELECT id, account, kind, secret_hash, subject, last_used_at, expires_at, revoked_at FROM credentials")).toEqual(
      [],
    );
    expect(await db.all("SELECT credential FROM events")).toEqual([]);
    await expect(db.all("SELECT token_hash FROM delivery")).rejects.toThrow(/token_hash/);
  });

  it("does not fail when another isolate applied the rename first", async () => {
    const db = sqlite();
    await db.batch([
      { sql: "CREATE TABLE schema_version (version INTEGER NOT NULL)" },
      ...[1, 2, 3, 4].map((version) => ({ sql: "INSERT INTO schema_version (version) VALUES (?)", params: [version] })),
      { sql: "CREATE TABLE recovery_links (hash TEXT PRIMARY KEY)" },
      { sql: "CREATE TABLE events (id TEXT PRIMARY KEY)" },
      { sql: "CREATE TABLE requests (id TEXT PRIMARY KEY, by TEXT NOT NULL, at TEXT NOT NULL, status TEXT NOT NULL)" },
      { sql: "CREATE TABLE releases (site TEXT NOT NULL, number INTEGER NOT NULL)" },
      { sql: "CREATE TABLE delivery (site TEXT PRIMARY KEY, token_hash TEXT)" },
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
    expect(await db.all("SELECT MAX(version) AS version FROM schema_version")).toEqual([{ version: 10 }]);
  });

  it("keeps service accounts but drops their single token when keys arrive", async () => {
    const db = sqlite();
    const beforeKeys: typeof db = {
      all: (sql, params) => db.all(sql, params),
      batch: (statements) =>
        statements.some((s) => s.sql.includes("credentials")) ? Promise.reject(new Error("stop before keys")) : db.batch(statements),
    };
    await expect(migrate(beforeKeys)).rejects.toThrow("stop before keys");
    await db.batch([{ sql: "INSERT INTO service_accounts (id, name, grants, disabled, token_hash) VALUES ('a', 'CI', '[]', 1, 'hash')" }]);

    await migrate(db);

    expect(await db.all("SELECT * FROM service_accounts")).toEqual([{ id: "a", name: "CI", grants: "[]", disabled: 1 }]);
    expect(await db.all("SELECT * FROM credentials")).toEqual([]);
  });

  it("keeps pending requests and events, and gives old events no credential", async () => {
    const db = sqlite();
    const beforeKeys: typeof db = {
      all: (sql, params) => db.all(sql, params),
      batch: (statements) =>
        statements.some((s) => s.sql.includes("credentials")) ? Promise.reject(new Error("stop before keys")) : db.batch(statements),
    };
    await expect(migrate(beforeKeys)).rejects.toThrow("stop before keys");
    await db.batch([
      { sql: "INSERT INTO service_accounts (id, name, grants, disabled, token_hash) VALUES ('a', 'CI', '[]', 0, 'h')" },
      {
        sql: "INSERT INTO requests (id, by, at, note, changes, status, comment) VALUES ('r', 'service-account:a', '2026-01-01T00:00:00.000Z', '', '[]', 'pending', '')",
      },
      {
        sql: "INSERT INTO events (id, at, by, type, title, detail, request_id) VALUES ('e', '2026-01-01T00:00:00.000Z', 'service-account:a', 'request', 't', '', 'r')",
      },
    ]);

    await migrate(db);

    expect(await db.all("SELECT id, status FROM requests")).toEqual([{ id: "r", status: "pending" }]);
    expect(await db.all("SELECT id, credential FROM events")).toEqual([{ id: "e", credential: null }]);
    expect(await db.all("SELECT id, disabled FROM service_accounts")).toEqual([{ id: "a", disabled: 0 }]);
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
