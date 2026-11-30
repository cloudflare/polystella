import { PluginRouteError, type PluginRoute, type RouteContext } from "emdash";

import { readBatchJob } from "../batch.js";
import type { PolystellaEmdashOptions } from "../options.js";
import { effectiveModelChoice, enabledCollectionPolicy, storedTranslationSettings } from "../settings-storage.js";
import { readBoolean, readLocale, readRecord, readString, readStringArray } from "./validators.js";

interface AgentBatchRequest {
  collection: string;
  locales: string[];
  entryIds?: string[];
  publish: boolean;
  updateExisting: boolean;
}

/**
 * The routes behind the MCP tools that start or retry work. A model picks their arguments, so publishing and
 * overwriting need an administrator's switch plus a confirmation; the REST routes they call stay unchanged.
 */
export function createAgentRoutes(base: Record<string, PluginRoute>, options: PolystellaEmdashOptions): Record<string, PluginRoute> {
  const delegate = (name: string, ctx: RouteContext, input: object) => {
    const route = base[name];
    if (route === undefined) throw PluginRouteError.internal(`route ${name} is unavailable`);
    return route.handler({ ...ctx, input });
  };

  return {
    "agent/batch-start": {
      permission: "plugins:manage",
      methods: ["POST"],
      async handler(ctx) {
        const input = readRecord(ctx.input, "request body");
        const request = readBatchRequest(input);
        if (request.publish || request.updateExisting) {
          // Checked before the plan so a disabled collection or a refused switch fails on the first call.
          await enabledCollectionPolicy(ctx.settings, request.collection);
          const stored = await storedTranslationSettings(options, ctx.settings);
          if (request.publish && !stored.agentsMayPublish) throw agentsNotAllowed("publish translations");
          if (request.updateExisting && !stored.agentsMayUpdateExisting) throw agentsNotAllowed("update existing translations");
          const confirm = await planConfirmation(ctx.user?.id ?? null, request);
          if (input.confirm !== confirm) return { started: false, summary: describePlan(request), confirm };
        }
        return { started: true, job: await delegate("batch/start", ctx, request) };
      },
    },
    "agent/batch-retry": {
      permission: "plugins:manage",
      methods: ["POST"],
      async handler(ctx) {
        const jobId = readString(readRecord(ctx.input, "request body").jobId, "jobId");
        const jobs = ctx.storage.batch_jobs;
        if (jobs === undefined) throw PluginRouteError.internal("batch job storage is unavailable");
        const original = await readBatchJob(jobs, jobId);
        if (original === null) throw PluginRouteError.notFound("batch job not found");
        // A retry keeps the original job's publish and update settings.
        const stored = await storedTranslationSettings(options, ctx.settings);
        if (original.publish && !stored.agentsMayPublish) throw agentsNotAllowed("retry a job that publishes translations");
        if (original.updateExisting && !stored.agentsMayUpdateExisting)
          throw agentsNotAllowed("retry a job that updates existing translations");
        return delegate("batch/retry", ctx, { jobId });
      },
    },
    "agent/translate-text": {
      permission: "plugins:manage",
      methods: ["POST"],
      async handler(ctx) {
        const input = readRecord(ctx.input, "request body");
        const targetLocale = readLocale(input.targetLocale, "targetLocale");
        const model =
          input.model ?? effectiveModelChoice(options, await storedTranslationSettings(options, ctx.settings), targetLocale).model;
        const response = await delegate("translation-sandbox", ctx, {
          text: input.text,
          targetLocale,
          model,
          ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
        });
        // Debug traces hold full prompts and raw replies: too large for a tool result.
        if (typeof response !== "object" || response === null || !("debug" in response)) return response;
        const { debug: _debug, ...withoutDebug } = response;
        return withoutDebug;
      },
    },
  };
}

/** Only these keys reach `batch/start`, so an agent can't pass job settings such as a model. */
function readBatchRequest(input: Record<string, unknown>): AgentBatchRequest {
  return {
    collection: readString(input.collection, "collection"),
    locales: readStringArray(input.locales, "locales", false),
    ...(input.entryIds === undefined ? {} : { entryIds: readStringArray(input.entryIds, "entryIds", false) }),
    publish: input.publish === undefined ? false : readBoolean(input.publish, "publish"),
    updateExisting: input.updateExisting === undefined ? false : readBoolean(input.updateExisting, "updateExisting"),
  };
}

function agentsNotAllowed(action: string): PluginRouteError {
  return PluginRouteError.forbidden(
    `An administrator has not allowed agents to ${action}. They can allow it in PolyStella's Translation settings.`,
  );
}

/**
 * Guards against mistakes, not a hostile caller: anyone who knows the user id can compute it, and it never expires.
 * The administrator switches are the control.
 */
async function planConfirmation(userId: string | null, request: AgentBatchRequest): Promise<string> {
  const unique = (values: readonly string[]) => [...new Set(values)].sort();
  const canonical = JSON.stringify([
    userId,
    request.collection,
    unique(request.locales),
    request.entryIds === undefined ? null : unique(request.entryIds),
    request.publish,
    request.updateExisting,
  ]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));
  return Array.from(digest.slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function describePlan({ collection, locales, entryIds, publish, updateExisting }: AgentBatchRequest): string {
  const scope = entryIds === undefined ? `every entry of "${collection}"` : `${entryIds.length} selected entries of "${collection}"`;
  return [
    `Translate ${scope} into ${[...new Set(locales)].join(", ")}.`,
    updateExisting ? "Existing translations are retranslated and their text replaced." : "Existing translations are skipped.",
    publish ? "Each translation is published as soon as it is saved, without review." : "Translations are saved as drafts.",
    "Send the same call with this confirm value to start the job.",
  ].join(" ");
}
