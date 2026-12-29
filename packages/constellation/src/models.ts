import { type ModelPrice, modelPriceProblem } from "@cloudflare/polystella-core";
import { modelAcceptsTemperature } from "@cloudflare/polystella-core/providers";

import {
  ALL_LOCALES,
  ALL_SOURCES,
  SHARED,
  type Scope,
  type Workspace,
  allLocales,
  layersFor,
  requestLocales,
  sameScope,
  scopeKey,
  sourceLocales,
} from "./model.js";

/** PolyStella's floors and ceilings, used for any limit the deployment leaves unset. The same as EmDash's. */
export const MIN_MAX_TOKENS = 256;
export const MAX_MAX_TOKENS = 131_072;
export const MAX_TEMPERATURE = 2;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 600_000;

export const MODEL_LIMIT_KEYS = ["maxTokens", "temperature", "timeoutMs", "firstTokenTimeoutMs", "idleTimeoutMs"] as const;
export type ModelLimitKey = (typeof MODEL_LIMIT_KEYS)[number];
export type ModelLimits = Record<ModelLimitKey, number>;

const CEILINGS: ModelLimits = {
  maxTokens: MAX_MAX_TOKENS,
  temperature: MAX_TEMPERATURE,
  timeoutMs: MAX_TIMEOUT_MS,
  firstTokenTimeoutMs: MAX_TIMEOUT_MS,
  idleTimeoutMs: MAX_TIMEOUT_MS,
};
const FLOORS: ModelLimits = {
  maxTokens: MIN_MAX_TOKENS,
  temperature: 0,
  timeoutMs: MIN_TIMEOUT_MS,
  firstTokenTimeoutMs: MIN_TIMEOUT_MS,
  idleTimeoutMs: MIN_TIMEOUT_MS,
};

/** A model the deployment offers. `price` is its list price, shown next to it when given. */
export interface DeploymentModel {
  id: string;
  label?: string | undefined;
  price?: ModelPrice | undefined;
}

/** The deployment's `models` option: what people may choose from, and upper bounds no setting or request can pass. */
export interface DeploymentModels {
  /** In order; with no settings anywhere, every one is allowed and the first is the default. */
  available: DeploymentModel[];
  limits?: Partial<ModelLimits> | undefined;
}

/** `DeploymentModels` checked, with PolyStella's ceiling for every limit left unset. */
export interface ModelCatalog {
  available: DeploymentModel[];
  limits: ModelLimits;
}

/** One layer's model settings. A field left out inherits; `temperature: null` sends none, overriding an inherited one. */
export interface ModelSettings {
  /** First used, the rest fallbacks. Replaces the chain below as a whole. */
  chain?: string[] | undefined;
  /** Narrows the models the layers below this one allow. */
  allowed?: string[] | undefined;
  maxTokens?: number | undefined;
  temperature?: number | null | undefined;
  timeoutMs?: number | undefined;
  firstTokenTimeoutMs?: number | undefined;
  idleTimeoutMs?: number | undefined;
}

export interface LayerModelSettings {
  scope: Scope;
  settings: ModelSettings;
  /** The settings change that wrote this row, so an edit made from an older view can be refused. */
  revision: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `value` is a valid setting for `key` within `limits`. */
export function withinLimit(key: ModelLimitKey, value: unknown, limits: ModelLimits): value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < FLOORS[key] || value > limits[key]) return false;
  return key === "temperature" || Number.isInteger(value);
}

/** The accepted range for `key`, for error messages. */
export const limitRange = (key: ModelLimitKey, limits: ModelLimits): string =>
  key === "temperature" ? `a number from 0 to ${limits.temperature}` : `a whole number from ${FLOORS[key]} to ${limits[key]}`;

/** Checks the deployment's `models` option. Throws on anything wrong, so a bad config stops the app at startup. */
export function modelCatalog(input: DeploymentModels): ModelCatalog {
  const fail = (message: string): never => {
    throw new Error(`[constellation] models: ${message}`);
  };
  if (!isRecord(input) || !Array.isArray(input.available) || input.available.length === 0) fail("available must list at least one model");
  const available = input.available.map((model: unknown, i): DeploymentModel => {
    if (!isRecord(model) || typeof model.id !== "string" || model.id.trim() === "" || model.id.length > 200)
      return fail(`available[${i}].id must be a model id`);
    if (model.label !== undefined && (typeof model.label !== "string" || model.label.trim() === ""))
      fail(`available[${i}].label must be a non-empty string`);
    const problem = model.price === undefined ? undefined : modelPriceProblem(model.price);
    if (problem) fail(`available[${i}].price ${problem}`);
    return { id: model.id, label: model.label as string | undefined, price: model.price as ModelPrice | undefined };
  });
  const repeated = available.find((m, i) => available.findIndex((o) => o.id === m.id) !== i);
  if (repeated) fail(`${repeated.id} is listed twice`);
  const limits = { ...CEILINGS };
  if (input.limits !== undefined) {
    if (!isRecord(input.limits)) fail("limits must be an object");
    for (const [key, value] of Object.entries(input.limits ?? {})) {
      const known = MODEL_LIMIT_KEYS.find((k) => k === key) ?? fail(`limits.${key} is not a limit`);
      if (value === undefined) continue;
      if (!withinLimit(known, value, CEILINGS)) fail(`limits.${key} must be ${limitRange(known, CEILINGS)}`);
      limits[known] = value as number;
    }
  }
  return { available, limits };
}

export const modelLabel = (catalog: ModelCatalog | null, id: string): string => catalog?.available.find((m) => m.id === id)?.label ?? id;

/** "DeepSeek, then GPT, then Llama". */
export const chainText = (catalog: ModelCatalog | null, chain: string[]): string =>
  chain.map((id) => modelLabel(catalog, id)).join(", then ");

export const isTimeout = (key: ModelLimitKey): boolean => key === "timeoutMs" || key === "firstTokenTimeoutMs" || key === "idleTimeoutMs";

export const MODEL_SETTING_NAMES: Record<ModelLimitKey, string> = {
  maxTokens: "Max output tokens",
  temperature: "Temperature",
  timeoutMs: "Total timeout",
  firstTokenTimeoutMs: "First-token timeout",
  idleTimeoutMs: "Idle timeout",
};

/** "12 s" for timeouts, the number otherwise, and "model's default" for a temperature of null. */
export const settingText = (key: ModelLimitKey, value: number | null): string =>
  value === null ? "model's default" : isTimeout(key) ? `${value / 1000} s` : String(value);

/** "Chain: DeepSeek, then GPT · Allowed: DeepSeek, GPT · Max output tokens 4096", or "" when the layer sets nothing. */
export function modelSettingsSummary(catalog: ModelCatalog | null, settings: ModelSettings): string {
  const parts: string[] = [];
  if (settings.chain) parts.push(`Chain: ${chainText(catalog, settings.chain)}`);
  if (settings.allowed) parts.push(`Allowed: ${settings.allowed.map((id) => modelLabel(catalog, id)).join(", ")}`);
  for (const key of MODEL_LIMIT_KEYS) {
    const value = settings[key];
    if (value !== undefined) parts.push(`${MODEL_SETTING_NAMES[key]} ${settingText(key, value)}`);
  }
  return parts.join(" · ");
}

/** Each layer's settings by `scopeKey`, so many views can look layers up without scanning every row. */
export type ModelSettingsIndex = ReadonlyMap<string, ModelSettings>;

export const modelSettingsIndex = (rows: LayerModelSettings[]): ModelSettingsIndex =>
  new Map(rows.map((r) => [scopeKey(r.scope), r.settings]));

/** The stored values the deployment's current limits exclude. Each is ignored, so the next layer's value applies. */
export const ignoredSettings = (catalog: ModelCatalog, settings: ModelSettings): ModelLimitKey[] =>
  MODEL_LIMIT_KEYS.filter((key) => {
    const value = settings[key];
    return value !== undefined && value !== null && !withinLimit(key, value, catalog.limits);
  });

export interface EffectiveModelSettings {
  /** Deployment models every layer allows, in deployment order. */
  allowed: string[];
  chain: string[];
  /** The layer the chain comes from; null for the deployment's default, the first allowed model. */
  chainFrom: Scope | null;
  /** The value of each setting and the layer it comes from; unset ones are left to PolyStella's default for the model. */
  values: Partial<Record<ModelLimitKey, { value: number | null; from: Scope }>>;
}

/** What applies at `scope`, a layer or a full view, from its own layer and the ones below it. */
export function effectiveModelSettings(
  catalog: ModelCatalog,
  rows: LayerModelSettings[] | ModelSettingsIndex,
  scope: Scope,
): EffectiveModelSettings {
  const index = Array.isArray(rows) ? modelSettingsIndex(rows) : rows;
  const layers = layersFor(scope).flatMap((layer) => {
    const settings = index.get(scopeKey(layer));
    return settings ? [{ layer, settings }] : [];
  });
  const allowed = catalog.available.map((m) => m.id).filter((id) => layers.every(({ settings }) => settings.allowed?.includes(id) ?? true));
  const withChain = layers.find(({ settings }) => settings.chain !== undefined);
  const values: EffectiveModelSettings["values"] = {};
  for (const key of MODEL_LIMIT_KEYS) {
    const found = layers.find(({ settings }) => {
      const value = settings[key];
      return (key === "temperature" && value === null) || withinLimit(key, value, catalog.limits);
    });
    if (found) values[key] = { value: found.settings[key] ?? null, from: found.layer };
  }
  return {
    allowed,
    chain: withChain?.settings.chain ?? allowed.slice(0, 1),
    chainFrom: withChain?.layer ?? null,
    values,
  };
}

export type ModelSettingsProblem = "no-models" | "unavailable" | "not-allowed" | "temperature";

/** Why requests for `view` would fail. */
export interface ModelSettingsBreak {
  view: Scope;
  problem: ModelSettingsProblem;
  models: string[];
  /** The layer whose chain (or, for "temperature", whose temperature) causes it; null for the deployment's default chain. */
  from: Scope | null;
  /** For "no-models": the layers whose allowed lists exclude every model, broadest first. */
  excludedBy?: Scope[] | undefined;
}

/** The layers whose allowed lists leave `view` no model: those that allow nothing offered, or else all that leave something out. */
function excludingLayers(catalog: ModelCatalog, index: ModelSettingsIndex, view: Scope): Scope[] {
  const offered = catalog.available.length;
  const lists = layersFor(view)
    .reverse()
    .map((layer) => {
      const allowed = index.get(scopeKey(layer))?.allowed;
      return { layer, left: allowed ? catalog.available.filter((m) => allowed.includes(m.id)).length : offered };
    });
  const empty = lists.filter(({ left }) => left === 0);
  return (empty.length > 0 ? empty : lists.filter(({ left }) => left < offered)).map(({ layer }) => layer);
}

function breaksAt(catalog: ModelCatalog, index: ModelSettingsIndex, view: Scope): ModelSettingsBreak[] {
  const { allowed, chain, chainFrom, values } = effectiveModelSettings(catalog, index, view);
  // Requests fail on an empty allowed list before the chain matters, so it's its own break even beside a failing chain.
  const breaks: ModelSettingsBreak[] =
    allowed.length === 0 ? [{ view, problem: "no-models", models: [], from: null, excludedBy: excludingLayers(catalog, index, view) }] : [];
  if (chain.length === 0) return breaks;
  const unavailable = chain.filter((id) => !catalog.available.some((m) => m.id === id));
  if (unavailable.length > 0) breaks.push({ view, problem: "unavailable", models: unavailable, from: chainFrom });
  const notAllowed = chain.filter((id) => !unavailable.includes(id) && !allowed.includes(id));
  if (notAllowed.length > 0) breaks.push({ view, problem: "not-allowed", models: notAllowed, from: chainFrom });
  const temperature = values.temperature;
  const refusing = chain.filter((id) => !modelAcceptsTemperature(id));
  if (temperature && temperature.value !== null && refusing.length > 0)
    breaks.push({ view, problem: "temperature", models: refusing, from: temperature.from });
  return breaks;
}

/** Every project, source and locale a request can name. */
export function modelViews(ws: Pick<Workspace, "projects">): Scope[] {
  return Object.values(ws.projects).flatMap((project) =>
    project.sources.flatMap((source) =>
      requestLocales(project, source.id).map((locale) => ({ project: project.id, source: source.id, locale })),
    ),
  );
}

/** Every view whose requests would fail with these settings. */
export function modelSettingsBreaks(
  catalog: ModelCatalog,
  ws: Pick<Workspace, "projects">,
  rows: LayerModelSettings[],
): ModelSettingsBreak[] {
  const index = modelSettingsIndex(rows);
  return modelViews(ws).flatMap((view) => breaksAt(catalog, index, view));
}

/** The breaks to tell people about: "not allowed" follows from "no model left" on the same view, so it's left out there. */
export const shownBreaks = (breaks: ModelSettingsBreak[]): ModelSettingsBreak[] =>
  breaks.filter((b) => b.problem !== "not-allowed" || !breaks.some((o) => o.problem === "no-models" && sameScope(o.view, b.view)));

/** "Bookshop · Mobile app · fr-FR", "Shared · de-DE", "Global". */
export function layerName(ws: Pick<Workspace, "projects">, scope: Scope): string {
  if (scope.project === SHARED) return scope.locale === ALL_LOCALES ? "Global" : `Shared · ${scope.locale}`;
  const project = ws.projects[scope.project];
  const parts = [project?.name ?? scope.project];
  if (scope.source !== ALL_SOURCES) parts.push(project?.sources.find((s) => s.id === scope.source)?.name ?? scope.source);
  if (scope.locale !== ALL_LOCALES) parts.push(scope.locale);
  return parts.join(" · ");
}

/** One plain sentence: what breaks and how to fix it. `editing` is the layer whose edit would cause it, if any. */
export function describeBreak(catalog: ModelCatalog, ws: Pick<Workspace, "projects">, b: ModelSettingsBreak, editing?: Scope): string {
  const where = layerName(ws, b.view);
  const models = b.models.map((id) => modelLabel(catalog, id)).join(", ");
  const from = b.from ? layerName(ws, b.from) : "the deployment";
  // A fix only works on a layer narrower than the one it overrides, so it lands on the edited layer only when that is.
  const narrower = (a: Scope, than: Scope) => !sameScope(a, than) && layersFor(a).some((l) => sameScope(l, than));
  // A layer that can only be reset is no place for a fix either.
  const edited = editing && liveLayer(ws, editing) && (!b.from || narrower(editing, b.from)) ? editing : undefined;
  // Nobody can save a layer for a locale that content is only written in, so name the narrowest layer they can.
  const own = layersFor(b.view).find((layer) => liveLayer(ws, layer)) ?? b.view;
  const origin = b.from && liveLayer(ws, b.from) ? b.from : own;
  switch (b.problem) {
    case "no-models": {
      const layers = b.excludedBy ?? [];
      if (layers.length === 0) return `${where} has no model to use: this installation offers none.`;
      const names = new Intl.ListFormat("en-GB").format(layers.map((layer) => layerName(ws, layer)));
      const [lists, those] = layers.length === 1 ? ["list", "that list"] : ["lists", "those lists, broadest first,"];
      const change = layers.every((layer) => liveLayer(ws, layer)) ? "Change or reset" : "Reset";
      return `${where} has no model left to use: every model is excluded by the allowed ${lists} on ${names}. ${change} ${those} until a model is left.`;
    }
    case "unavailable":
      return `${where} uses the chain set on ${from}, but this installation no longer offers ${models}. ${b.from && origin !== b.from ? `Set another chain on ${layerName(ws, own)}` : "Change that chain"}.`;
    case "not-allowed":
      return `${where} uses the chain set on ${from}, but ${models} isn't allowed there. Change the chain on ${layerName(ws, edited ?? origin)} to allowed models, or keep ${models} allowed.`;
    case "temperature":
      return `${where} uses the temperature set on ${from}, but ${models} doesn't accept a temperature. Choose to send no temperature on ${layerName(ws, edited ?? own)}, or remove ${models} from its chain.`;
  }
}

/** Whether `b` was already failing before: the same view had the same problem with at least these models. */
const alreadyBroken = (before: ModelSettingsBreak[], b: ModelSettingsBreak): boolean =>
  before.some((old) => sameScope(old.view, b.view) && old.problem === b.problem && b.models.every((id) => old.models.includes(id)));

/** Whether `scope` is a layer that exists in `ws`: its project, source and locale are in use. */
export function liveLayer(ws: Pick<Workspace, "projects">, scope: Scope): boolean {
  if (scope.project === SHARED)
    return scope.source === ALL_SOURCES && (scope.locale === ALL_LOCALES || allLocales(ws).includes(scope.locale));
  const project = ws.projects[scope.project];
  if (!project) return false;
  const locales = scope.source === ALL_SOURCES ? project.locales : sourceLocales(project, scope.source);
  if (scope.source !== ALL_SOURCES && locales.length === 0) return false;
  return scope.locale === ALL_LOCALES || locales.includes(scope.locale);
}

export interface ModelSettingsEdit {
  /** What's wrong with the layer's own settings. */
  problems: string[];
  /** Views the edit would break that weren't broken already. */
  breaks: ModelSettingsBreak[];
  /** The rows after the edit. */
  rows: LayerModelSettings[];
}

/**
 * Checks setting `scope`'s model settings to `settings` (null resets the layer). The allowed list may only narrow what
 * the layers below allow, and the chain must stay within what this layer allows. An edit may not break another view;
 * views already broken, say by a model the deployment dropped, don't block it.
 */
export function checkModelSettingsEdit(
  catalog: ModelCatalog,
  ws: Pick<Workspace, "projects">,
  rows: LayerModelSettings[],
  scope: Scope,
  settings: ModelSettings | null,
): ModelSettingsEdit {
  const others = rows.filter((r) => !sameScope(r.scope, scope));
  // Leftovers already stored on this layer, such as a model the deployment dropped, don't block an unrelated edit.
  const stored = rows.find((r) => sameScope(r.scope, scope))?.settings;
  const isNew = (id: string, list: "allowed" | "chain") => !(stored?.[list]?.includes(id) ?? false);
  const next = settings === null ? others : [...others, { scope, settings, revision: 0 }];
  const problems: string[] = [];
  if (settings) {
    const below = effectiveModelSettings(catalog, others, scope).allowed;
    const label = (id: string) => modelLabel(catalog, id);
    const offered = (id: string) => catalog.available.some((m) => m.id === id);
    const notOffered = [
      ...(settings.allowed ?? []).filter((id) => isNew(id, "allowed")),
      ...(settings.chain ?? []).filter((id) => isNew(id, "chain")),
    ].filter((id) => !offered(id));
    if (notOffered.length > 0) problems.push(`This installation doesn't offer ${[...new Set(notOffered)].join(", ")}.`);
    const wider = (settings.allowed ?? []).filter((id) => offered(id) && isNew(id, "allowed") && !below.includes(id));
    if (wider.length > 0) problems.push(`${wider.map(label).join(", ")} can't be allowed here: a layer below doesn't allow it.`);
    if (settings.allowed?.length === 0) problems.push("Allow at least one model, or inherit the allowed models.");
    if (settings.chain?.length === 0) problems.push("A chain needs at least one model, or inherit the chain.");
    const own = effectiveModelSettings(catalog, next, scope);
    const ownBefore = effectiveModelSettings(catalog, rows, scope);
    // A stored chain model the layer already excluded before this edit is a leftover; excluded by this edit, it's flagged.
    const outside = (settings.chain ?? []).filter(
      (id) => offered(id) && (isNew(id, "chain") || ownBefore.allowed.includes(id)) && !own.allowed.includes(id),
    );
    if (outside.length > 0) problems.push(`The chain uses ${outside.map(label).join(", ")}, which this layer doesn't allow.`);
    const refusing = own.chain.filter((id) => !modelAcceptsTemperature(id));
    if (typeof settings.temperature === "number" && refusing.length > 0)
      problems.push(
        `${refusing.map(label).join(", ")} doesn't accept a temperature. Remove the temperature, or that model from the chain.`,
      );
  }
  // Partly repairing or reordering a failing chain isn't a new break, so fixes can go one step at a time. A view with
  // no allowed model fails whatever its chain, so it stays an old break while the edit leaves it with none.
  const before = modelSettingsBreaks(catalog, ws, rows);
  const [indexBefore, indexAfter] = [modelSettingsIndex(rows), modelSettingsIndex(next)];
  const noModels = (index: ModelSettingsIndex, view: Scope) => effectiveModelSettings(catalog, index, view).allowed.length === 0;
  const breaks = modelSettingsBreaks(catalog, ws, next).filter(
    (b) =>
      !alreadyBroken(before, b) &&
      !((b.problem === "no-models" || b.problem === "not-allowed") && noModels(indexBefore, b.view) && noModels(indexAfter, b.view)),
  );
  return { problems, breaks, rows: next };
}

export type ModelSettingsErrorCode = "unknown-view" | "model-not-allowed" | "model-unavailable" | "no-models" | "limit" | "temperature";

export class ModelSettingsError extends Error {
  constructor(
    readonly code: ModelSettingsErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** What a request may set for itself, within the deployment's limits. */
export interface ModelRequest {
  /** An explicit model. It runs alone unless `fallback` is true; it is never swapped for another. */
  model?: string | undefined;
  /** With `model`: fall back to the rest of the effective chain. Without: false uses only the chain's first. Never adds models. */
  fallback?: boolean | undefined;
  maxTokens?: number | undefined;
  /** `null` sends none. */
  temperature?: number | null | undefined;
  timeoutMs?: number | undefined;
  firstTokenTimeoutMs?: number | undefined;
  idleTimeoutMs?: number | undefined;
}

/** What a translation call uses: the models to try in order, and the settings for every call. Unset settings keep PolyStella's defaults. */
export interface ResolvedModelSettings {
  chain: string[];
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  firstTokenTimeoutMs?: number;
  idleTimeoutMs?: number;
}

/**
 * The model settings for a request to `project`, `source` and `locale`: the effective chain (or the explicit model),
 * checked against the effective allowed list, and each setting from the request, else the nearest layer.
 * Throws `ModelSettingsError` instead of choosing a model the caller or the settings didn't.
 */
export function resolveModelSettings(input: {
  catalog: ModelCatalog;
  settings: LayerModelSettings[];
  workspace: Pick<Workspace, "projects">;
  project: string;
  source: string;
  locale: string;
  request?: ModelRequest | undefined;
}): ResolvedModelSettings {
  const { catalog, settings, workspace: ws, project, source, locale, request = {} } = input;
  const view: Scope = { project, source, locale };
  const where = `source "${source}" in project "${project}"`;
  const config = ws.projects[project];
  if (!config?.sources.some((s) => s.id === source) || !requestLocales(config, source).includes(locale))
    throw new ModelSettingsError("unknown-view", `There's no locale ${locale} in ${where}`);
  const effective = effectiveModelSettings(catalog, settings, view);
  if (effective.allowed.length === 0) throw new ModelSettingsError("no-models", `No model is allowed for ${where}`);
  let chain = effective.chain;
  if (request.model !== undefined) {
    if (!effective.allowed.includes(request.model)) {
      const offered = catalog.available.some((m) => m.id === request.model);
      throw new ModelSettingsError(
        "model-not-allowed",
        `Model "${request.model}" ${offered ? "isn't allowed" : "isn't offered by this installation, so it isn't allowed"} for ${where}`,
      );
    }
    chain = request.fallback ? [request.model, ...chain.filter((id) => id !== request.model)] : [request.model];
  } else if (request.fallback === false) {
    chain = chain.slice(0, 1);
  }
  const from = effective.chainFrom ? layerName(ws, effective.chainFrom) : "the deployment";
  for (const id of chain) {
    if (!catalog.available.some((m) => m.id === id))
      throw new ModelSettingsError(
        "model-unavailable",
        `Model "${id}" in the chain set on ${from} is no longer offered by this installation; someone who can publish that layer must change it`,
      );
    if (!effective.allowed.includes(id))
      throw new ModelSettingsError("model-not-allowed", `Model "${id}" in the chain set on ${from} isn't allowed for ${where}`);
  }
  const resolved: ResolvedModelSettings = { chain };
  for (const key of MODEL_LIMIT_KEYS) {
    const asked = request[key];
    if (asked !== undefined && !(key === "temperature" && asked === null) && !withinLimit(key, asked, catalog.limits))
      throw new ModelSettingsError("limit", `${key} must be ${limitRange(key, catalog.limits)}`);
    const value = asked !== undefined ? asked : effective.values[key]?.value;
    if (typeof value === "number") resolved[key] = value;
  }
  if (resolved.temperature !== undefined) {
    const refusing = chain.find((id) => !modelAcceptsTemperature(id));
    if (refusing)
      throw new ModelSettingsError("temperature", `Model "${refusing}" doesn't accept a temperature; remove the temperature for ${where}`);
  }
  return resolved;
}
