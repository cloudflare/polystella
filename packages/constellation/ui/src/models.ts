import type { ModelPrice } from "@cloudflare/polystella-core";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  type LayerModelSettings,
  MIN_MAX_TOKENS,
  MIN_TIMEOUT_MS,
  MODEL_SETTING_NAMES,
  type ModelLimitKey,
  type ModelCatalog,
  type ModelLimits,
  type ModelSettings,
  SHARED,
  type Workspace,
  allLocales,
  ignoredSettings,
  isTimeout,
  layerName,
  liveLayer,
  settingText,
  withinLimit,
} from "../../src/index.js";
import { showsSources } from "./sources";

// Cents always show; smaller fractions only when the price has them.
const usd = (n: number): string => `$${Number.isInteger(Math.round(n * 1e6) / 1e4) ? n.toFixed(2) : String(Number(n.toFixed(4)))}`;

/** "$0.27 in · $1.1 out per million tokens", or null when the deployment gives no price. */
export const priceText = (price: ModelPrice | undefined): string | null =>
  price ? `${usd(price.inputPerMillion)} in · ${usd(price.outputPerMillion)} out per million tokens` : null;

/** One warning per stored value above the deployment's limit. Rows of layers no longer live apply nowhere, so they're left out. */
export const ignoredWarnings = (catalog: ModelCatalog, ws: Workspace, rows: LayerModelSettings[]): string[] =>
  rows
    .filter((r) => liveLayer(ws, r.scope))
    .flatMap((r) =>
      ignoredSettings(catalog, r.settings).map(
        (key) =>
          `${layerName(ws, r.scope)}: ${MODEL_SETTING_NAMES[key]} ${settingText(key, r.settings[key] ?? null)} is above this installation's limit of ${settingText(key, catalog.limits[key])}, so the next layer's value applies.`,
      ),
    );

/** Stored rows the pickers can't select in `draft`, such as a removed locale's or a lone default source's. */
export function unpickableRows(draft: Workspace, rows: LayerModelSettings[]): LayerModelSettings[] {
  const locales = allLocales(draft);
  return rows.filter(({ scope }) => {
    const project = draft.projects[scope.project];
    if (scope.project !== SHARED && !project) return true;
    if (scope.locale !== ALL_LOCALES && !locales.includes(scope.locale)) return true;
    // The same checks App uses to send a view back from a source the picker can't show.
    return scope.source !== ALL_SOURCES && (!project?.sources.some((s) => s.id === scope.source) || !showsSources(draft, project));
  });
}

const TIMEOUTS = ["timeoutMs", "firstTokenTimeoutMs", "idleTimeoutMs"] as const;

/** A layer's settings as the form edits them: null lists and empty fields inherit, and timeouts are in seconds. */
export interface ModelSettingsForm {
  chain: string[] | null;
  allowed: string[] | null;
  /** Send no temperature, overriding an inherited one. */
  noTemperature: boolean;
  fields: Record<ModelLimitKey, string>;
}

export function formOf(settings: ModelSettings | undefined): ModelSettingsForm {
  const s = settings ?? {};
  const text = (key: ModelLimitKey): string => {
    const value = s[key];
    if (value === undefined || value === null) return "";
    return isTimeout(key) ? String(value / 1000) : String(value);
  };
  return {
    chain: s.chain ?? null,
    allowed: s.allowed ?? null,
    noTemperature: s.temperature === null,
    fields: {
      maxTokens: text("maxTokens"),
      temperature: text("temperature"),
      timeoutMs: text("timeoutMs"),
      firstTokenTimeoutMs: text("firstTokenTimeoutMs"),
      idleTimeoutMs: text("idleTimeoutMs"),
    },
  };
}

/** The settings the form describes, or the first value outside the deployment's limits. */
export function settingsOf(form: ModelSettingsForm, limits: ModelLimits): { settings: ModelSettings } | { error: string } {
  const settings: ModelSettings = {};
  if (form.chain) settings.chain = form.chain;
  if (form.allowed) settings.allowed = form.allowed;
  for (const key of ["maxTokens", "temperature", ...TIMEOUTS] as const) {
    const text = form.fields[key].trim();
    if (key === "temperature" && form.noTemperature) {
      settings.temperature = null;
      continue;
    }
    if (text === "") continue;
    const timeout = isTimeout(key);
    const value = timeout ? Math.round(Number(text) * 1000) : Number(text);
    if (!withinLimit(key, value, limits)) {
      const range =
        key === "temperature"
          ? `a number from 0 to ${limits.temperature}`
          : timeout
            ? `from ${MIN_TIMEOUT_MS / 1000} to ${limits[key] / 1000} seconds`
            : `a whole number from ${MIN_MAX_TOKENS} to ${limits[key]}`;
      return { error: `${MODEL_SETTING_NAMES[key]} must be ${range}.` };
    }
    settings[key] = value;
  }
  return { settings };
}

/** `list` with the item at `index` moved one place up (-1) or down (1). */
export function move<T>(list: T[], index: number, delta: -1 | 1): T[] {
  const to = index + delta;
  if (to < 0 || to >= list.length) return list;
  const next = [...list];
  [next[index], next[to]] = [next[to] as T, next[index] as T];
  return next;
}
