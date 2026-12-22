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
      { sql: "CREATE TABLE requests (id TEXT PRIMARY KEY)" },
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
    expect(await db.all("SELECT MAX(version) AS version FROM schema_version")).toEqual([{ version: 9 }]);
  });

  it("gives existing releases, pins and fetches to the default source and keeps tokens per project", async () => {
    const db = sqlite();
    await db.batch([
      { sql: "CREATE TABLE schema_version (version INTEGER NOT NULL)" },
      ...[1, 2, 3, 4, 5, 6, 7, 8].map((version) => ({ sql: "INSERT INTO schema_version (version) VALUES (?)", params: [version] })),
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
    expect(await db.all("SELECT * FROM delivery ORDER BY project")).toEqual([
      { project: "blog", token_hash: "hash" },
      { project: "www", token_hash: "other" },
    ]);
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
    expect(await db.all("SELECT project FROM delivery")).toEqual([]);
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
  });

  it("does not fail when another isolate applied the rename first", async () => {
    const db = sqlite();
    await db.batch([
      { sql: "CREATE TABLE schema_version (version INTEGER NOT NULL)" },
      ...[1, 2, 3, 4].map((version) => ({ sql: "INSERT INTO schema_version (version) VALUES (?)", params: [version] })),
      { sql: "CREATE TABLE recovery_links (hash TEXT PRIMARY KEY)" },
      { sql: "CREATE TABLE requests (id TEXT PRIMARY KEY)" },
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
    expect(await db.all("SELECT MAX(version) AS version FROM schema_version")).toEqual([{ version: 9 }]);
  });

  it("keeps releases as they are when another isolate already moved them to sources", async () => {
    const db = sqlite();
    await db.batch([
      { sql: "CREATE TABLE schema_version (version INTEGER NOT NULL)" },
      ...[1, 2, 3, 4, 5, 6, 7, 8].map((version) => ({ sql: "INSERT INTO schema_version (version) VALUES (?)", params: [version] })),
      {
        sql: "CREATE TABLE releases (project TEXT NOT NULL, number INTEGER NOT NULL, locales TEXT NOT NULL, note TEXT NOT NULL, by TEXT NOT NULL, at TEXT NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY (project, number))",
      },
      { sql: "CREATE TABLE delivery (project TEXT PRIMARY KEY, token_hash TEXT, pin INTEGER, fetched_at TEXT, fetched_release INTEGER)" },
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
    expect(await db.all("SELECT MAX(version) AS version FROM schema_version")).toEqual([{ version: 9 }]);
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
