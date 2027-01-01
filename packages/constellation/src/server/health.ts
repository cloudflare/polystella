import { type Capacity, checkLimits } from "../capacity/capacity.js";
import { json } from "./http.js";
import type { SnapshotStore } from "./ports.js";
import { type RequestContext, errorDetail } from "./request-log.js";
import type { SqlDatabase } from "./sql.js";

interface Installation {
  db: SqlDatabase;
  snapshots: SnapshotStore;
  admins: string[];
  migrated: () => Promise<void>;
  /** Makes a translator for every model offered, as a request with no stored model settings would; nothing when translation is off. */
  makeTranslators: () => void;
  capacity: Capacity | undefined;
  /** Every model offered. */
  modelIds: string[];
}

/** What has to work before an installation is ready. Checks cost nothing: no model call. */
const checksOf = ({
  db,
  snapshots,
  admins,
  migrated,
  makeTranslators,
  capacity,
  modelIds,
}: Installation): Record<string, () => Promise<unknown>> => ({
  settings: async () => {
    if (!admins.some((email) => email.trim() !== "")) throw new Error("admins is empty");
  },
  database: async () => {
    await migrated();
    await db.all("SELECT version FROM schema_version LIMIT 1");
  },
  // A missing key answers null, so this fails only when the store itself does.
  "snapshot store": async () => snapshots.get("ready"),
  // A factory throws when its provider's settings are incomplete, which a Worker can't find out at startup.
  translator: async () => makeTranslators(),
  // By what the coordinator runs with, which can be older than this app for some minutes after a deploy.
  capacity: async () => {
    if (!capacity) return;
    const { problemWith } = checkLimits((await capacity.status()).limits);
    const problems = new Set(modelIds.flatMap((id) => problemWith(id) ?? []));
    if (problems.size > 0) throw new Error([...problems].join("; "));
  },
});

async function failedChecks(installation: Installation): Promise<string[]> {
  const checks = Object.entries(checksOf(installation));
  const results = await Promise.all(
    checks.map(([name, check]) =>
      check().then(
        () => [],
        (error: unknown) => [`${name}: ${errorDetail(error)}`],
      ),
    ),
  );
  return results.flat();
}

/** GET /health and /ready, which need no sign-in; null for every other request. */
export async function healthRoute(request: Request, context: RequestContext, installation: Installation): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const { pathname } = new URL(request.url);
  if (pathname === "/health") return json({ status: "ok" });
  if (pathname !== "/ready") return null;
  const failed = await failedChecks(installation);
  if (failed.length === 0) return json({ status: "ready" });
  // The answer is open to anyone, so what failed only goes to the log.
  context.error = failed.join("\n");
  return json({ error: "Not ready" }, 503);
}
