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
  modelViews,
  settingText,
  withinLimit,
} from "../../src/index.js";
import type { ConstellationOverview } from "../../src/server/index.js";
import { MAX_PRICE } from "../../src/server/parse.js";
import { plural } from "./describe";
import { showsSources } from "./sources";

export type PriceOrigin = ConstellationOverview["modelPrices"]["from"][number];

/** `n` as people type it: JavaScript writes 0.0000001 as "1e-7". */
const plainNumber = (n: number): string => (String(n).includes("e") ? n.toFixed(20).replace(/\.?0+$/, "") : String(n));

// Cents always show; smaller fractions only when the price has them. A tiny price never shows as 0, which means free.
function usd(n: number): string {
  if (n > 0 && n < 0.0001) return `$${plainNumber(Number(n.toPrecision(2)))}`;
  return `$${Number.isInteger(Math.round(n * 1e6) / 1e4) ? n.toFixed(2) : String(Number(n.toFixed(4)))}`;
}

/** "$0.27 in · $1.1 out per million tokens", or null when the model has no price. */
export function priceText(price: ModelPrice | undefined): string | null {
  if (!price) return null;
  const cached = price.cachedInputPerMillion === undefined ? "" : ` · ${usd(price.cachedInputPerMillion)} cached in`;
  return `${usd(price.inputPerMillion)} in${cached} · ${usd(price.outputPerMillion)} out per million tokens`;
}

function ageText(iso: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${plural(minutes, "minute")} ago`;
  if (minutes < 24 * 60) return `${plural(Math.floor(minutes / 60), "hour")} ago`;
  return `${plural(Math.floor(minutes / (24 * 60)), "day")} ago`;
}

const priceSourceName = (source: string): string =>
  source === "workers-ai" ? "Workers AI" : source.replace(/^models\.dev\/(.+)$/, "models.dev ($1)");

/** "Workers AI, 5 hours ago". */
export function priceOriginText({ source, updatedAt }: PriceOrigin, now = Date.now()): string {
  const from = source === "screen" ? "Entered here" : source === "code" ? "From the code" : priceSourceName(source);
  return updatedAt === null ? from : `${from}, ${ageText(updatedAt, now)}`;
}

/** What to say after a refetch, given the sources that failed. */
export const refetchText = (failed: string[]): string =>
  failed.length === 0 ? "Prices updated." : `Couldn't read prices from ${failed.map(priceSourceName).join(" and ")}. The last ones stay.`;

/** A price as the form edits it, in US dollars per million tokens. */
export type PriceForm = Record<keyof ModelPrice, string>;

export function priceFormOf(price: ModelPrice | undefined): PriceForm {
  const typed = (n: number | undefined): string => (n === undefined ? "" : plainNumber(n));
  return {
    inputPerMillion: typed(price?.inputPerMillion),
    outputPerMillion: typed(price?.outputPerMillion),
    cachedInputPerMillion: typed(price?.cachedInputPerMillion),
  };
}

export const PRICE_HINT = "Enter a number such as 0.27";

/** Why a typed amount can't be saved. An empty one has no problem yet, since it may still be on its way. */
export function priceFieldProblem(text: string): string | undefined {
  if (text.trim() === "") return undefined;
  if (!/^(\d+\.?\d*|\.\d+)$/.test(text.trim())) return PRICE_HINT;
  return Number(text) > MAX_PRICE ? `At most ${MAX_PRICE.toLocaleString("en")}` : undefined;
}

/** The price the form describes, or null while it can't be saved. Empty is never 0, which would mean free. */
export function priceOfForm(form: PriceForm): ModelPrice | null {
  const { inputPerMillion: input, outputPerMillion: output, cachedInputPerMillion: cached } = form;
  if (input.trim() === "" || output.trim() === "" || [input, output, cached].some((text) => priceFieldProblem(text))) return null;
  return {
    inputPerMillion: Number(input),
    outputPerMillion: Number(output),
    ...(cached.trim() === "" ? {} : { cachedInputPerMillion: Number(cached) }),
  };
}

/** Whether a translation request can name `locale`: content's own language counts even when no project lists it. */
export const requestsCanName = (ws: Pick<Workspace, "projects">, locale: string): boolean =>
  modelViews(ws).some((view) => view.locale === locale);

/** One warning per stored value above the deployment's limit, on a live layer or a shared one that requests still read. */
export const ignoredWarnings = (catalog: ModelCatalog, ws: Pick<Workspace, "projects">, rows: LayerModelSettings[]): string[] =>
  rows
    .filter((r) => liveLayer(ws, r.scope) || (r.scope.project === SHARED && requestsCanName(ws, r.scope.locale)))
    .flatMap((r) =>
      ignoredSettings(catalog, r.settings).map(
        (key) =>
          `${layerName(ws, r.scope)}: ${MODEL_SETTING_NAMES[key]} ${settingText(key, r.settings[key] ?? null)} is above this installation's limit of ${settingText(key, catalog.limits[key])}, so the next layer's value applies.`,
      ),
    );

/** Stored rows the pickers can't select in `draft`, such as a removed locale's or a lone default source's. */
export function unpickableRows(
  draft: Pick<Workspace, "projects">,
  sourcesWithEntries: string[],
  rows: LayerModelSettings[],
): LayerModelSettings[] {
  const locales = allLocales(draft);
  return rows.filter(({ scope }) => {
    const project = draft.projects[scope.project];
    if (scope.project !== SHARED && !project) return true;
    if (scope.locale !== ALL_LOCALES && !locales.includes(scope.locale)) return true;
    // The same checks App uses to send a view back from a source the picker can't show.
    return (
      scope.source !== ALL_SOURCES && (!project?.sources.some((s) => s.id === scope.source) || !showsSources(sourcesWithEntries, project))
    );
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
