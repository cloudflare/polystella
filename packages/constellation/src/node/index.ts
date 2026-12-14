import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { SnapshotStore } from "../server/ports.js";
import type { SqlDatabase, SqlRow } from "../server/sql.js";

export { type NodeHandlerOptions, nodeHandler, send, toRequest } from "./http.js";

/** A SQLite file (or ":memory:") through Node's built-in driver. */
export function sqlite(path = ":memory:"): SqlDatabase {
  const db = new DatabaseSync(path);
  return {
    async all(sql, params = []) {
      return db.prepare(sql).all(...params) as SqlRow[];
    },
    async batch(statements) {
      db.exec("BEGIN");
      try {
        for (const s of statements) db.prepare(s.sql).run(...(s.params ?? []));
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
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
