import { PluginRouteError, type LogAccess, type PluginRoute } from "emdash";

import type { CollectionPolicyResponse, ModelReasoningResponse } from "../../contracts.js";
import { targetLocales, type PolystellaEmdashOptions } from "../options.js";
import type { ReasoningCapability } from "../reasoning.js";
import {
  collectionPolicies,
  collectionSettings,
  readCollectionPolicies,
  readRevision,
  saveCollectionPolicies,
  saveTranslationSettings,
  storedTranslationSettings,
  translationSettingsView,
} from "../settings-storage.js";
import type { PluginRouteDependencies } from "./provider.js";
import type { TranslateEntryHelpers } from "./translate-entry.js";
import { readLocale, readRecord, readString } from "./validators.js";

/** What the settings routes share with the other plugin routes, bound to their options and dependencies. */
export interface SettingsRouteHelpers extends Pick<TranslateEntryHelpers, "contentLocale" | "collectionSchema"> {
  localeTags(): Record<string, string>;
  sourceContentLocale(): string;
  readReasoningCapability(env: Record<string, unknown> | undefined, model: string, log: LogAccess): Promise<ReasoningCapability | null>;
}

/** The admin's collection and translation settings, the editor's collection policy and a model's thinking efforts. */
export function createSettingsRoutes(
  options: PolystellaEmdashOptions,
  dependencies: PluginRouteDependencies,
  helpers: SettingsRouteHelpers,
): Record<string, PluginRoute> {
  const { localeTags } = helpers;

  return {
    "settings/collections": {
      permission: "plugins:manage",
      methods: ["GET", "PUT"],
      async handler(ctx) {
        if (ctx.request.method === "GET") return { ...(await collectionSettings(options, ctx.settings)), localeTags: localeTags() };
        const input = readRecord(ctx.input, "request body");
        const revision = readRevision(input.revision);
        await saveCollectionPolicies(ctx.settings, revision, readCollectionPolicies(input.policies));
        return { ...(await collectionSettings(options, ctx.settings)), localeTags: localeTags() };
      },
    },
    "settings/translation": {
      permission: "plugins:manage",
      methods: ["GET", "PUT"],
      async handler(ctx) {
        if (ctx.request.method === "GET") {
          const { glossarySource } = readRecord(ctx.input, "query");
          const sourceLocale = glossarySource === undefined ? null : readLocale(glossarySource, "glossarySource");
          return { ...(await translationSettingsView(options, ctx.settings, sourceLocale)), localeTags: localeTags() };
        }
        const env = await dependencies.getEnv();
        await saveTranslationSettings(options, ctx.settings, readRecord(ctx.input, "request body"), async (model, effort, label) => {
          const capability = await helpers.readReasoningCapability(env, model, ctx.log);
          if (capability?.has(effort) !== true) throw PluginRouteError.badRequest(`${label} is not a thinking effort ${model} accepts`);
        });
        return { ...(await translationSettingsView(options, ctx.settings)), localeTags: localeTags() };
      },
    },
    policy: {
      permission: "content:edit_any",
      methods: ["GET", "POST"],
      async handler(ctx) {
        const collection = readString(readRecord(ctx.input, "query").collection, "collection");
        const policies = await collectionPolicies(ctx.settings);
        const policy = Object.hasOwn(policies, collection) ? policies[collection] : undefined;
        // So a misspelled slug isn't mistaken for a collection that is switched off.
        if (policy === undefined) await helpers.collectionSchema(ctx, collection);
        return {
          enabled: policy !== undefined,
          sourceLocale: policy !== undefined ? helpers.sourceContentLocale() : null,
          targetLocales: policy === undefined ? [] : targetLocales(options).map((code) => ({ locale: helpers.contentLocale(code), code })),
          fields: policy === undefined ? [] : [...policy.fields],
          subFields: policy?.subFields ?? {},
          translateSeoWhenPublished: (await storedTranslationSettings(options, ctx.settings)).translateSeoWhenPublished,
          localeTags: localeTags(),
        } satisfies CollectionPolicyResponse;
      },
    },
    "models/reasoning": {
      permission: "plugins:manage",
      methods: ["GET"],
      async handler(ctx) {
        const model = readString(readRecord(ctx.input, "query").model, "model");
        if (!options.models.allowed.includes(model)) throw PluginRouteError.badRequest("model must be allowed by deployment configuration");
        try {
          const capability = await helpers.readReasoningCapability(await dependencies.getEnv(), model, ctx.log);
          return { efforts: capability === null ? null : [...capability.keys()] } satisfies ModelReasoningResponse;
        } catch (error) {
          if (!(error instanceof PluginRouteError)) throw error;
          return { efforts: null, error: error.message } satisfies ModelReasoningResponse;
        }
      },
    },
  };
}
