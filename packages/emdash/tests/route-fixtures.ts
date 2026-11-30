import type { KVAccess, PluginRoute, RouteContext, SettingsAccess, StorageCollection } from "emdash";

import type { PolystellaEmdashOptions } from "../src/index.js";
import type { PluginRouteDependencies } from "../src/server/routes/routes.js";

// Copied from routes.test.ts so the API-surface tests build the same fakes without importing a test file.

export function options(): PolystellaEmdashOptions {
  return {
    provider: { kind: "workers-ai-binding", binding: "AI" },
    batchQueueBinding: "BATCH_QUEUE",
    catalogs: {
      defaultLocale: "en-US",
      locales: {
        "en-US": { dictionary: { greeting: "Hello" }, filePath: "src/i18n/en-US.json" },
        "fr-FR": { dictionary: { greeting: "Bonjour" }, filePath: "src/i18n/fr-FR.json" },
        "de-DE": { dictionary: { greeting: "Hallo" }, filePath: "src/i18n/de-DE.json" },
      },
    },
    models: { allowed: ["model-a", "model-b"], defaults: { default: "model-a", "fr-FR": "model-b" } },
  };
}

export function dependencies(env: Record<string, unknown> = {}): PluginRouteDependencies {
  return {
    getEnv: async () => ({ AI: { run: async () => ({ response: "@@sandbox:0@@\nBonjour" }) }, ...env }),
    now: () => new Date("2026-09-03T00:00:00.000Z"),
  };
}

// Revisioned in-memory rows shared by the KV, settings, and storage fakes.
function createRows() {
  const rows = new Map<string, { value: unknown; revision: string }>();
  let clock = 0;
  const write = (key: string, value: unknown): string => {
    const revision = String(++clock);
    rows.set(key, { value, revision });
    return revision;
  };
  return {
    rows,
    write,
    getVersioned: async <T>(key: string) => {
      const row = rows.get(key);
      return row === undefined ? null : { value: row.value as T, revision: row.revision };
    },
    compareAndSet: async (key: string, expectedRevision: string | null, value: unknown) =>
      (rows.get(key)?.revision ?? null) === expectedRevision
        ? { applied: true as const, revision: write(key, value) }
        : { applied: false as const },
    compareAndDelete: async (key: string, expectedRevision: string) => ({
      applied: rows.get(key)?.revision === expectedRevision && rows.delete(key),
    }),
  };
}

export function createKv(): KVAccess {
  const { rows, write, getVersioned, compareAndSet, compareAndDelete } = createRows();
  return {
    get: async <T>(key: string) => (rows.has(key) ? (rows.get(key)?.value as T) : null),
    getVersioned,
    compareAndSet,
    compareAndDelete,
    set: async (key, value) => {
      write(key, value);
    },
    delete: async (key) => rows.delete(key),
    list: async (prefix = "") => [...rows].filter(([key]) => key.startsWith(prefix)).map(([key, row]) => ({ key, value: row.value })),
  };
}

// Mirrors EmDash: `ctx.settings.<key>` and `ctx.kv["settings:<key>"]` are the same row.
export function settingsFor(kv: KVAccess): SettingsAccess {
  const key = (name: string) => `settings:${name}`;
  return {
    get: (name) => kv.get(key(name)),
    getVersioned: (name) => kv.getVersioned(key(name)),
    compareAndSet: (name, revision, value) => kv.compareAndSet(key(name), revision, value),
    compareAndDelete: (name, revision) => kv.compareAndDelete(key(name), revision),
    set: (name, value) => kv.set(key(name), value),
    delete: (name) => kv.delete(key(name)),
    list: async (prefix = "") =>
      (await kv.list(key(prefix))).map((entry) => ({ key: entry.key.slice("settings:".length), value: entry.value })),
  };
}

export function createStorage(): StorageCollection {
  const { rows, write, getVersioned, compareAndSet, compareAndDelete } = createRows();
  return {
    get: async (id) => rows.get(id)?.value ?? null,
    getVersioned,
    compareAndSet,
    compareAndDelete,
    updateIf: async () => {
      throw new Error("updateIf is not used by PolyStella");
    },
    put: async (id, data) => {
      write(id, data);
    },
    delete: async (id) => rows.delete(id),
    exists: async (id) => rows.has(id),
    getMany: async (ids) => new Map(ids.flatMap((id) => (rows.has(id) ? [[id, rows.get(id)?.value]] : []))),
    putMany: async (items) => {
      for (const item of items) write(item.id, item.data);
    },
    deleteMany: async (ids) => {
      let count = 0;
      for (const id of ids) if (rows.delete(id)) count++;
      return count;
    },
    query: async (query = {}) => ({ items: matchingRows(query.where), hasMore: false }),
    count: async (where) => matchingRows(where).length,
  };

  function matchingRows(where: Record<string, unknown> = {}): Array<{ id: string; data: unknown }> {
    return [...rows]
      .filter(([, row]) => Object.entries(where).every(([field, value]) => isRecord(row.value) && matches(row.value[field], value)))
      .map(([id, row]) => ({ id, data: row.value }));
  }
}

function matches(actual: unknown, expected: unknown): boolean {
  if (isRecord(expected) && "lt" in expected) return typeof actual === "string" && typeof expected.lt === "string" && actual < expected.lt;
  return actual === expected;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function context(
  input: unknown,
  kv: KVAccess,
  batch: { jobs: StorageCollection; results: StorageCollection },
  userId = "user-1",
  url = "https://example.com",
): RouteContext {
  return {
    plugin: { id: "polystella", version: "0.0.0" },
    storage: { catalog_overrides: createStorage(), batch_jobs: batch.jobs, batch_results: batch.results },
    content: {
      getTranslations: async (_collection, id) => ({ translationGroup: id, translations: [] }),
      get: async () => null,
      list: async () => ({ items: [], hasMore: false }),
    },
    schema: { listCollections: async () => [], getCollection: async () => null },
    kv,
    settings: settingsFor(kv),
    log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    site: { url: "https://example.com", name: "Test", locale: "en-US" },
    url: (path) => new URL(path, "https://example.com").toString(),
    input,
    request: new Request(url, { method: "POST" }),
    requestMeta: { ip: null, userAgent: null, referer: null, geo: null },
    user: { id: userId, email: "admin@example.com", name: "Admin", role: 50, createdAt: "2026-09-03T00:00:00.000Z" },
  };
}

export function route(routes: Record<string, PluginRoute>, name: string): PluginRoute {
  const value = routes[name];
  if (value === undefined) throw new Error(`missing route ${name}`);
  return value;
}
