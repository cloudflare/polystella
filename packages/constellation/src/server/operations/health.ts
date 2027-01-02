import * as z from "zod";
import { checkLimits } from "../../capacity/capacity.js";
import { json } from "../http.js";
import { errorDetail } from "../request-log.js";
import { type Services, defineOperation, errorAnswer } from "./operation.js";

/** What has to work before an installation is ready. Checks cost nothing: no model call. */
const checksOf = ({
  db,
  snapshots,
  admins,
  migrated,
  makeTranslators,
  capacity,
  modelIds,
}: Services): Record<string, () => Promise<unknown>> => ({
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

async function failedChecks(services: Services): Promise<string[]> {
  const checks = Object.entries(checksOf(services));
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

export const healthOperations = [
  defineOperation({
    id: "getHealth",
    method: "GET",
    path: "/health",
    params: {},
    audience: "public",
    signIn: "none",
    answers: { 200: { description: "The process runs.", schema: z.object({ status: z.literal("ok") }) } },
    handle: async () => json({ status: "ok" }),
  }),
  defineOperation({
    id: "getReadiness",
    method: "GET",
    path: "/ready",
    params: {},
    audience: "public",
    signIn: "none",
    answers: {
      200: { description: "Ready.", schema: z.object({ status: z.literal("ready") }) },
      503: errorAnswer("Not ready."),
    },
    async handle({ context }, services) {
      const failed = await failedChecks(services);
      if (failed.length === 0) return json({ status: "ready" });
      // The answer is open to anyone, so what failed only goes to the log.
      context.error = failed.join("\n");
      return json({ error: "Not ready" }, 503);
    },
  }),
];
