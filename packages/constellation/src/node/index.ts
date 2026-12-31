import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { JobFiles } from "../server/ports.js";
import type { SqlDatabase, SqlRow } from "../server/sql.js";

export { nodeCapacity } from "../capacity/node-store.js";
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
        const rows = statements.map((s) => db.prepare(s.sql).all(...(s.params ?? [])) as SqlRow[]);
        db.exec("COMMIT");
        return rows;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // A full disk, for one, already ended the transaction. `error` says what went wrong.
        }
        throw error;
      }
    },
    usedBytes: () => Number(db.prepare(USED_BYTES).get()?.bytes),
  };
}

/** Snapshots as files under `directory`. */
export function fileSnapshots(directory: string): JobFiles {
  const pathOf = (key: string): string => join(directory, ...key.split("/"));
  return {
    async put(key, body) {
      const path = pathOf(key);
      await mkdir(dirname(path), { recursive: true });
      // Whole and on the disk before it has its name, so that a crash can't leave a row without its file, or with half of it.
      const unfinished = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(unfinished, body, { flush: true });
        await rename(unfinished, path);
      } catch (error) {
        // Only the first error says what went wrong.
        await rm(unfinished, { force: true }).catch(() => {});
        throw error;
      }
    },
    async get(key) {
      try {
        return await readFile(pathOf(key), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    async deleteFolder(folder) {
      // Without this, no name at all would mean every file, and dots could lead out of the directory.
      if (folder.split("/").some((part) => ["", ".", ".."].includes(part))) throw new Error(`[constellation] "${folder}" isn't a folder`);
      await rm(pathOf(folder), { recursive: true, force: true });
    },
  };
}
