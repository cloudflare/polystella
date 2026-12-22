import type { PluginCapability, PluginDescriptor, PluginStorageConfig, ResolvedPlugin } from "emdash";
import { definePlugin } from "emdash";

import packageManifest from "../package.json" with { type: "json" };
import { AI_TRANSLATION_PENDING_COLLECTION, AI_TRANSLATIONS_COLLECTION } from "./ai-translations.js";
import { POLYSTELLA_PLUGIN_ID } from "./contracts.js";
import { MCP_TOOLS } from "./mcp-tools.js";
import { clearEditedAiTranslation, confirmPendingAiTranslation } from "./server/ai-translation-hooks.js";
import { createPluginRoutes } from "./server/routes/routes.js";
import {
  deserializeOptions,
  localeInflectionRules,
  serializeOptions,
  validatePolystellaEmdashOptions,
  type PolystellaEmdashOptions,
} from "./server/options.js";

export {
  applyCatalogOverrides,
  catalogOverrideId,
  catalogOverrideState,
  serializeCatalog,
  type CatalogOverride,
  type CatalogOverrideState,
} from "./catalog.js";
export {
  setPolystellaEventSink,
  type BatchResultEvent,
  type PolystellaEvent,
  type PolystellaEventSink,
  type PolystellaEventSurface,
  type ProviderCallErrorKind,
  type ProviderCallEvent,
} from "./server/events.js";
export {
  type BlockFieldPath,
  type EmDashCatalogLocale,
  type EmDashCatalogOptions,
  type EmDashWorkersAIProvider,
  type GlossaryDefault,
  type PolystellaEmdashOptions,
  validatePolystellaEmdashOptions,
} from "./server/options.js";

const ENTRYPOINT = "@cloudflare/polystella-emdash";
const ADMIN_ENTRY = "@cloudflare/polystella-emdash/admin";
const version = packageManifest.version;

const STORAGE = {
  catalog_overrides: { indexes: ["locale"] },
  batch_jobs: { indexes: ["createdAt"] },
  batch_results: { indexes: ["jobId", "outcome"] },
  [AI_TRANSLATIONS_COLLECTION]: { indexes: ["locale"] },
  [AI_TRANSLATION_PENDING_COLLECTION]: { indexes: [] },
} satisfies PluginStorageConfig;

// `content:revisions:read` lets the AI-translated flag fingerprint an unpublished draft.
const CAPABILITIES: PluginCapability[] = ["content:read", "content:revisions:read", "schema:read"];

// `group` makes EmDash 1.6+ show the pages in one PolyStella sidebar folder; older versions list them flat.
const ADMIN_PAGES = [
  { path: "/settings", label: "Settings", icon: "gear", group: "PolyStella" },
  { path: "/catalog", label: "Catalog", icon: "book-open-text", group: "PolyStella" },
  { path: "/batch-translation", label: "Batch translation", icon: "translate", group: "PolyStella" },
];

export function polystellaEmdash(options: PolystellaEmdashOptions): PluginDescriptor<{ serialized: string }> {
  validatePolystellaEmdashOptions(options);
  // Once at config time, not per translation; every locale of one bundle carries the same rules.
  const replaced = new Set(
    Object.keys(options.glossaryDefaults ?? {}).flatMap((locale) => localeInflectionRules(options, locale).replaced),
  );
  for (const lists of replaced) console.warn(`[polystella-emdash] glossaryInflectionRules replaces the glossary bundle's ${lists}`);
  return {
    id: POLYSTELLA_PLUGIN_ID,
    version,
    format: "native",
    entrypoint: ENTRYPOINT,
    adminEntry: ADMIN_ENTRY,
    adminPages: ADMIN_PAGES,
    options: serializeOptions(options),
    capabilities: CAPABILITIES,
    storage: STORAGE,
  };
}

export function createPlugin(runtimeOptions: { serialized: string }): ResolvedPlugin<typeof STORAGE> {
  const options = deserializeOptions(runtimeOptions);
  return definePlugin({
    id: POLYSTELLA_PLUGIN_ID,
    version,
    capabilities: CAPABILITIES,
    storage: STORAGE,
    routes: createPluginRoutes(options),
    mcp: { tools: MCP_TOOLS },
    admin: { entry: ADMIN_ENTRY, pages: ADMIN_PAGES },
    hooks: {
      "content:afterSave": async (event, ctx) => {
        const storage = ctx.storage[AI_TRANSLATIONS_COLLECTION];
        // Kept apart, so a failed confirmation can't skip the edit check below.
        try {
          await confirmPendingAiTranslation(event.content, ctx.storage[AI_TRANSLATION_PENDING_COLLECTION], storage);
        } catch (error) {
          ctx.log.error("[polystella-emdash] could not confirm a pending AI translation", error);
        }
        await clearEditedAiTranslation(event.content, storage, ctx.settings);
      },
      // A restored revision skips the save hooks, so it is checked when published.
      "content:afterPublish": (event, ctx) =>
        clearEditedAiTranslation(event.content, ctx.storage[AI_TRANSLATIONS_COLLECTION], ctx.settings),
    },
  });
}

export default createPlugin;
