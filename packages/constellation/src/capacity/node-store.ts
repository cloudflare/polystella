import type { SqlDatabase, SqlStatement } from "../server/sql.js";
import { LONGEST_TIMER_MS } from "./capacity.js";
import { CapacityCoordinator, type CapacityOptions, type CapacityStore } from "./coordinator.js";
import type { BackgroundWaiter } from "./decisions.js";

const STATE = "state";
/** A new value with every save, so a process that has an old state in memory can't save over a newer one. */
const LAST_SAVE = "last-save";
const WAITING = "waiting:";

const put = (key: string, value: string): SqlStatement => ({
  sql: "INSERT INTO capacity (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
  params: [key, value],
});

function sqlStore(db: SqlDatabase, tick: () => Promise<void>): CapacityStore {
  let lastSave: string | null = null;
  let timer: NodeJS.Timeout | undefined;
  return {
    async load() {
      await db.batch([{ sql: "CREATE TABLE IF NOT EXISTS capacity (key TEXT PRIMARY KEY, value TEXT NOT NULL)" }]);
      const rows = new Map((await db.all("SELECT key, value FROM capacity")).map(({ key, value }) => [String(key), String(value)]));
      lastSave = rows.get(LAST_SAVE) ?? null;
      const state = rows.get(STATE);
      const waiting = new Map<string, BackgroundWaiter>();
      for (const [key, value] of rows)
        if (key.startsWith(WAITING)) waiting.set(key.slice(WAITING.length), JSON.parse(value) as BackgroundWaiter);
      return { state: state === undefined ? undefined : (JSON.parse(state) as unknown), waiting };
    },
    async save({ state, waiting }) {
      const thisSave = crypto.randomUUID();
      await db.batch([
        // Fails on the NULL, and with it the whole save, when another process saved since this one read.
        {
          sql: "INSERT INTO capacity (key, value) SELECT 'conflict', NULL WHERE (SELECT value FROM capacity WHERE key = ?) IS NOT ?",
          params: [LAST_SAVE, lastSave],
        },
        put(LAST_SAVE, thisSave),
        put(STATE, JSON.stringify(state)),
        ...[...waiting].map(([key, waiter]) =>
          waiter === undefined
            ? { sql: "DELETE FROM capacity WHERE key = ?", params: [WAITING + key] }
            : put(WAITING + key, JSON.stringify(waiter)),
        ),
      ]);
      lastSave = thisSave;
    },
    async schedule(at) {
      clearTimeout(timer);
      // It never keeps a process alive that has nothing else to do.
      timer =
        at === undefined
          ? undefined
          : setTimeout(() => void tick().catch(() => undefined), Math.min(at - Date.now(), LONGEST_TIMER_MS)).unref();
    },
  };
}

/**
 * The coordinator of an app in one Node process. It keeps its state in a table of its own in `db`. Two processes at once, as during a
 * restart, never exceed a limit, but one of them can fail once or take the other's permit for over.
 */
export function nodeCapacity(db: SqlDatabase, options: CapacityOptions): CapacityCoordinator {
  const coordinator: CapacityCoordinator = new CapacityCoordinator({ ...options, store: sqlStore(db, () => coordinator.tick()) });
  // Wakes who was in line before a restart.
  void coordinator.tick().catch(() => undefined);
  return coordinator;
}
