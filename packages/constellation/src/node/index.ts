import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { SnapshotStore } from "../server/ports.js";
import type { SqlDatabase, SqlRow } from "../server/sql.js";

export { type NodeHandlerOptions, nodeHandler, send, toRequest } from "./http.js";

// The file keeps the pages of deleted rows and uses them again, so those don't count.
const USED_BYTES =
  "SELECT (page_count - freelist_count) * page_size AS bytes FROM pragma_page_count, pragma_freelist_count, pragma_page_size";

/** A SQLite file (or ":memory:") through Node's built-in driver. */
export function sqlite(path = ":memory:"): SqlDatabase {
  // Waits for another process's write (such as the recover command beside a running app) instead of failing at once.
  const db = new DatabaseSync(path, { timeout: 5_000 });
  return {
    async all(sql, params = []) {
      return db.prepare(sql).all(...params) as SqlRow[];
    },
    async batch(statements) {
      // IMMEDIATE takes the write lock up front, where the busy timeout applies, rather than failing mid-transaction.
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const s of statements) db.prepare(s.sql).run(...(s.params ?? []));
        db.exec("COMMIT");
      } catch (error) {
        // Some errors, such as a full disk, already ended the transaction; rolling back again would hide them.
        // Node before 22.16 has no `isTransaction`, and there an open transaction must still be rolled back.
        if (db.isTransaction !== false) db.exec("ROLLBACK");
        throw error;
      }
    },
    usedBytes: () => Number(db.prepare(USED_BYTES).get()?.bytes),
  };
}

/** Snapshots as files under `directory`. */
export function fileSnapshots(directory: string): SnapshotStore {
  return {
    async put(key, body) {
      const path = join(directory, ...key.split("/"));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, body);
    },
    async get(key) {
      try {
        return await readFile(join(directory, ...key.split("/")), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
  };
}
