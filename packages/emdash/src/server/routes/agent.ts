import { PluginRouteError, type PluginRoute, type RouteContext } from "emdash";
import type { z } from "zod";

import { isSeoField, type AgentTranslateEntryResponse } from "../../contracts.js";
import {
  CATALOG_STATUS_FILTERS,
  CATALOG_STATUS_PAGE_SIZE,
  MAX_CATALOG_STATUS_PAGE_SIZE,
  outputs,
  type CatalogStatusFilter,
} from "../../operations.js";
import { readBatchJob } from "../batch.js";
import type { PolystellaEmdashOptions } from "../options.js";
import { effectiveModelChoice, enabledCollectionPolicy, storedTranslationSettings } from "../settings-storage.js";
import type { PluginRouteDependencies } from "./provider.js";
import {
  describeTranslateEntryPlan,
  executeTranslateEntry,
  parseTranslateEntryRequest,
  prepareTranslateEntry,
  translateEntryConfirmation,
  type TranslateEntryHelpers,
} from "./translate-entry.js";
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
export function createAgentRoutes(
  base: Record<string, PluginRoute>,
  options: PolystellaEmdashOptions,
  dependencies: PluginRouteDependencies,
  translateEntryHelpers: TranslateEntryHelpers,
): Record<string, PluginRoute> {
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
    // The full catalog can be thousands of keys, too large for a tool result, so agents get filtered pages.
    "agent/catalog-status": {
      permission: "plugins:manage",
      methods: ["POST"],
      async handler(ctx) {
        const input = readRecord(ctx.input, "request body");
        const locale = readLocale(input.locale, "locale");
        const only = input.only === undefined ? undefined : readCatalogFilter(input.only);
        const group = input.group === undefined ? undefined : readString(input.group, "group");
        const cursor = input.cursor === undefined ? undefined : readString(input.cursor, "cursor");
        const limit = input.limit === undefined ? CATALOG_STATUS_PAGE_SIZE : readCatalogLimit(input.limit);
        const view = outputs.catalog.parse(await delegate("catalog", ctx, { locale }));
        const matches = (entry: CatalogEntry) =>
          (group === undefined || entry.key.split(".", 1)[0] === group) &&
          (only === undefined || (only === "untranslated" ? isUntranslated(entry) : entry.override !== null));
        const matching = view.entries.filter(matches);
        const after = cursor === undefined ? 0 : matching.findIndex((entry) => entry.key > cursor);
        const start = after === -1 ? matching.length : after;
        const entries = matching.slice(start, start + limit);
        return {
          defaultLocale: view.defaultLocale,
          locale: view.locale,
          messageSyntax: view.messageSyntax,
          groups: view.groups,
          counts: {
            keys: view.entries.length,
            untranslated: view.entries.filter(isUntranslated).length,
            overridden: view.entries.filter((entry) => entry.override !== null).length,
            matching: matching.length,
          },
          entries,
          nextCursor: start + limit < matching.length ? (entries.at(-1)?.key ?? null) : null,
        } satisfies z.output<typeof outputs.catalogStatus>;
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
    "agent/translate-entry": {
      permission: "plugins:manage",
      methods: ["POST"],
      async handler(ctx) {
        const input = readRecord(ctx.input, "request body");
        const request = parseTranslateEntryRequest(input);
        const stored = await storedTranslationSettings(options, ctx.settings);
        const hasSeo = request.action !== "check" && request.fields.some(isSeoField);
        // Checked before reading or planning so a disabled collection or a refused switch fails on the first call.
        if (request.action === "updateDraft" || request.publish || hasSeo) {
          await enabledCollectionPolicy(ctx.settings, request.collection);
        }
        if (request.action === "updateDraft" && !stored.agentsMayUpdateExisting) {
          throw agentsNotAllowed("update existing translations");
        }
        if (request.publish && !stored.agentsMayPublish) throw agentsNotAllowed("publish translations");
        if (hasSeo && !stored.agentsMayPublish) throw agentsNotAllowed("translate SEO text");
        const prepared = await prepareTranslateEntry(ctx, options, dependencies, translateEntryHelpers, request);
        if (request.action === "updateDraft" || request.publish) {
          const confirm = await translateEntryConfirmation(ctx.user?.id ?? null, prepared);
          if (input.confirm !== confirm) {
            return {
              outcome: "confirmation_required",
              summary: describeTranslateEntryPlan(prepared),
              confirm,
            } satisfies AgentTranslateEntryResponse;
          }
        }
        return executeTranslateEntry(ctx, options, dependencies, translateEntryHelpers, prepared);
      },
    },
  };
}

type CatalogEntry = z.output<typeof outputs.catalog>["entries"][number];

/** A key with source text but no deployed text and no override. An empty source marks an intentionally blank label. */
function isUntranslated(entry: CatalogEntry): boolean {
  return entry.source !== null && entry.source !== "" && (entry.deployed ?? "") === "" && entry.override === null;
}

function readCatalogFilter(value: unknown): CatalogStatusFilter {
  const filter = CATALOG_STATUS_FILTERS.find((candidate) => candidate === value);
  if (filter === undefined) throw PluginRouteError.badRequest(`only must be one of ${CATALOG_STATUS_FILTERS.join(", ")}`);
  return filter;
}

function readCatalogLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_CATALOG_STATUS_PAGE_SIZE) {
    throw PluginRouteError.badRequest(`limit must be an integer from 1 to ${MAX_CATALOG_STATUS_PAGE_SIZE}`);
  }
  return value;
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
  const count = entryIds === undefined ? 0 : new Set(entryIds).size;
  const scope =
    entryIds === undefined ? `every entry of "${collection}"` : `${count} selected ${count === 1 ? "entry" : "entries"} of "${collection}"`;
  return [
    `Translate ${scope} into ${[...new Set(locales)].join(", ")}.`,
    updateExisting ? "Existing translations are retranslated and their text replaced." : "Existing translations are skipped.",
    publish ? "Each translation is published as soon as it is saved, without review." : "Translations are saved as drafts.",
    "Send the same call with this confirm value to start the job.",
  ].join(" ");
}
