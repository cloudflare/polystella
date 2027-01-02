import {
  GLOSSARY_ENTRY_FLAGS,
  type GlossaryEntryFlags,
  type ModelPrice,
  glossaryInflectionRulesProblem,
  modelPriceProblem,
} from "@cloudflare/polystella-core";
import { parsePath } from "@cloudflare/polystella-core/adapters";
import type { Entity } from "../changes.js";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  type AccountGrant,
  CONTENT_FORMATS,
  type ContentFormat,
  type ContentSource,
  DEFAULT_SOURCE,
  FIELD_FORMATS,
  MAX_FIELDS,
  INFLECTION_SCOPE,
  type InflectionRules,
  type ListKind,
  MESSAGE_SYNTAXES,
  PERMISSIONS,
  type PublishGrant,
  accountGrantProblem,
  hasFrontMatter,
  SHARED,
  type Scope,
  type SendMode,
  languageOf,
  rulePattern,
  sameScope,
  scopeKey,
} from "../model.js";
import { MODEL_LIMIT_KEYS, type ModelCatalog, type ModelSettings, limitRange, withinLimit } from "../models.js";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** For a caller that has to tell this error from others with the same status. */
    readonly code?: string,
    /** For the Retry-After header. */
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

const fail = (message: string): never => {
  throw new HttpError(400, message);
};

type Fields = Record<string, unknown>;

export const object = (value: unknown, at: string): Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : fail(`${at} must be an object`);

export const string = (value: unknown, at: string, max = 50_000): string =>
  typeof value === "string" && value.length <= max ? value : fail(`${at} must be a string of at most ${max} characters`);

const boolean = (value: unknown, at: string): boolean => (typeof value === "boolean" ? value : fail(`${at} must be true or false`));
const optionalBoolean = (value: unknown, at: string): boolean | undefined => (value === undefined ? undefined : boolean(value, at));

/** The matching flags of a Do not translate entry or preferred translation; an unset flag keeps PolyStella's default. */
const entryFlags = (v: Fields, at: string): GlossaryEntryFlags =>
  Object.fromEntries(GLOSSARY_ENTRY_FLAGS.map((flag) => [flag, optionalBoolean(v[flag], `${at}.${flag}`)]));

const strings = (value: unknown, at: string): string[] =>
  Array.isArray(value) && value.length <= 1000
    ? value.map((v, i) => string(v, `${at}[${i}]`, 500))
    : fail(`${at} must be a list of at most 1000 strings`);

const nonEmpty = (value: unknown, at: string, max: number): string => {
  const s = string(value, at, max);
  return s.trim() === "" ? fail(`${at} can't be empty`) : s;
};

const otherTranslations = (value: unknown): string[] | undefined => {
  if (value === undefined) return undefined;
  const list = strings(value, "term.otherTranslations").map((t, i) => nonEmpty(t, `term.otherTranslations[${i}]`, 500));
  return list.length > 0 ? list : undefined;
};

const optional = (value: unknown, at: string): string | undefined => (value === undefined || value === "" ? undefined : string(value, at));

export const ID = /^[A-Za-z0-9_-]{1,100}$/;
/** An entry's ref: its kind, and then an id, a language or a layer's three. */
export const REF = /^[a-z]+:[A-Za-z0-9_:-]{1,300}$/;

export const id = (value: unknown, at: string): string => {
  const s = string(value, at, 100);
  return ID.test(s) ? s : fail(`${at} may only contain letters, digits, - and _`);
};

const LOCALE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;

/** Canonical casing, so de-de and de-DE are the same layer. Null when `s` isn't a locale tag. */
export function canonicalLocale(s: string): string | null {
  try {
    return (s.length <= 35 && LOCALE.test(s) && Intl.getCanonicalLocales(s)[0]) || null;
  } catch {
    return null;
  }
}

export const locale = (value: unknown, at: string): string =>
  canonicalLocale(string(value, at, 35)) ?? fail(`${at} must be a locale tag like de-DE`);

/** Source ids belong to their project, so a grant naming one also names its project. */
export function publishGrant(value: unknown, at: string): PublishGrant {
  const g = object(value, at);
  const project = g.project === "*" || g.project === SHARED ? g.project : id(g.project, `${at}.project`);
  // "all" passes as an id and looks like it covers the project's own layers, which only "*" does.
  if (g.source === ALL_SOURCES) fail(`${at}.source can't be "${ALL_SOURCES}": use "*" for a whole project`);
  const source = g.source === "*" ? "*" : id(g.source, `${at}.source`);
  if (source !== "*" && (project === "*" || project === SHARED)) fail(`${at}.source must be "*" unless ${at}.project names one project`);
  const loc = g.locale === "*" || g.locale === ALL_LOCALES ? g.locale : locale(g.locale, `${at}.locale`);
  return { project, source, locale: loc };
}

export function accountGrant(value: unknown, at: string): AccountGrant {
  const grant = publishGrant(value, at);
  const listed = object(value, at).permissions;
  const permissions =
    Array.isArray(listed) && listed.length > 0 && listed.length <= PERMISSIONS.length
      ? listed.map(
          (p, i) => PERMISSIONS.find((known) => known === p) ?? fail(`${at}.permissions[${i}] must be one of ${PERMISSIONS.join(", ")}`),
        )
      : fail(`${at}.permissions must list between 1 and ${PERMISSIONS.length} permissions`);
  const parsed = { ...grant, permissions: [...new Set(permissions)] };
  const problem = accountGrantProblem(parsed);
  return problem ? fail(`${at}: ${problem}`) : parsed;
}

/** A key's or identity's name, and an optional expiry in the future (`now` in ms), normalized to ISO. `prefix` names nested fields. */
export function credentialFields(value: unknown, prefix: string, now: number): { name: string; expiresAt: string | null } {
  const v = object(value, prefix.replace(/\.$/, "") || "body");
  const name = nonEmpty(v.name, `${prefix}name`, 100).trim();
  if (v.expiresAt === undefined || v.expiresAt === null) return { name, expiresAt: null };
  const expires = Date.parse(string(v.expiresAt, `${prefix}expiresAt`, 40));
  if (!Number.isFinite(expires) || expires <= now) fail(`${prefix}expiresAt must be a date and time in the future`);
  return { name, expiresAt: new Date(expires).toISOString() };
}

/** A machine identity as a deployment's verifier reports it, such as an Access service token's Client ID. */
export const machineSubject = (value: unknown, at: string): string => {
  const s = string(value, at, 200).trim();
  return /^[\x21-\x7e]+$/.test(s) ? s : fail(`${at} must be a Client ID like 0123abcd.access, without spaces`);
};

export function scope(value: unknown, at: string): Scope {
  const v = object(value, at);
  const project = v.project === SHARED ? SHARED : id(v.project, `${at}.project`);
  const source = v.source === ALL_SOURCES ? ALL_SOURCES : id(v.source, `${at}.source`);
  if (project === SHARED && source !== ALL_SOURCES)
    fail(`Shared layers belong to no content source, so ${at}.source must be "${ALL_SOURCES}"`);
  const loc = v.locale === ALL_LOCALES ? ALL_LOCALES : locale(v.locale, `${at}.locale`);
  return { project, source, locale: loc };
}

/** A view has six layers, so this is plenty for one answer. */
export const MAX_LAYERS = 100;

/** The `layer` parameters of `GET /api/glossary`, each written as `scopeKey` writes it. */
export function layerKeys(values: string[]): string[] {
  const example = "project:source:locale, such as blog:all:de-DE";
  if (values.length === 0 || values.length > MAX_LAYERS) fail(`Send between 1 and ${MAX_LAYERS} layers, each as layer=${example}`);
  const keys = values.map((value) => {
    const [project, source, loc, ...rest] = string(value, "layer", 250).split(":");
    if (loc === undefined || rest.length > 0) fail(`A layer is ${example}`);
    return scopeKey(scope({ project, source, locale: loc }, "layer"));
  });
  const twice = keys.find((key, i) => keys.indexOf(key) !== i);
  if (twice !== undefined) fail(`The layer ${twice} is sent twice`);
  return keys;
}

/** What `GET /api/glossary/same` asks: an entry's ref, and the project or shared layer whose content sources get it. */
export function sameTextQuery(params: URLSearchParams): { entry: string; view: Scope } {
  // Refused rather than left unread, as someone who names a content source would take the answer for that one's.
  if (params.has("source")) fail("This always looks in every content source, so leave source out");
  const entry = string(params.get("entry"), "entry", 300);
  if (!/^(rule|dnt|term|marker):./.test(entry)) fail("entry must be the ref of a rule, dnt, term or marker, such as dnt:8f1c");
  return { entry, view: scope({ project: params.get("project"), source: ALL_SOURCES, locale: params.get("locale") }, "query") };
}

export const TOO_MANY_FIELDS = `Use at most ${MAX_FIELDS} fields. One with a wildcard, such as products.*.name, covers many texts`;

/** Why a format can't take a key path, or null when it can. */
export function fieldProblem(path: string, format: ContentFormat | undefined): string | null {
  try {
    const { segments, hasWildcard } = parsePath(path);
    if (!hasFrontMatter(format)) return null;
    const [key] = segments;
    return segments.length === 1 && typeof key === "string" && !hasWildcard
      ? null
      : `"${path}" isn't a top-level front matter field, such as title. Nested fields and wildcards don't work in front matter`;
  } catch (e) {
    return (e instanceof Error ? e.message : String(e)).replace(/^\[polystella\] /, "");
  }
}

const oneOf = <T extends string>(value: unknown, at: string, choices: readonly T[]): T | undefined =>
  value === undefined ? undefined : (choices.find((c) => c === value) ?? fail(`${at} must be one of ${choices.join(", ")}`));

/** What a source's content looks like, in the order `ContentSource` lists it. Settings its format can't use are refused. */
function contentSettings(s: Fields, at: string): Pick<ContentSource, "sourceLocale" | "format" | "fields" | "messageSyntax"> {
  const format = oneOf(s.format, `${at}.format`, CONTENT_FORMATS);
  const fields = s.fields === undefined ? [] : [...new Set(strings(s.fields, `${at}.fields`))];
  if (fields.length > 0 && !(format && FIELD_FORMATS.includes(format)))
    fail(`${at}.fields needs ${at}.format to be one of ${FIELD_FORMATS.join(", ")}`);
  if (fields.length > MAX_FIELDS) fail(`${at}.fields: ${TOO_MANY_FIELDS}`);
  const problem = fields.map((path) => fieldProblem(path, format)).find((p) => p !== null);
  if (problem) fail(`${at}.fields: ${problem}`);
  const messageSyntax = oneOf(s.messageSyntax, `${at}.messageSyntax`, MESSAGE_SYNTAXES);
  if (messageSyntax && format !== "catalog") fail(`${at}.messageSyntax needs ${at}.format to be catalog`);
  return {
    sourceLocale: s.sourceLocale === undefined ? undefined : locale(s.sourceLocale, `${at}.sourceLocale`),
    format,
    fields: fields.length > 0 ? fields : undefined,
    messageSyntax,
  };
}

// A project is one stored value, twice in a draft (before and after), so this keeps it far below a database value limit.
const MAX_FIELD_CHARACTERS = 100_000;

/** Sources of one project: valid permanent ids, always the default one, and only the project's locales. */
function sources(value: unknown, projectLocales: string[]): ContentSource[] {
  const list: unknown[] =
    Array.isArray(value) && value.length > 0 && value.length <= 100 ? value : fail("project.sources must be a list of 1 to 100 sources");
  const parsed = list.map((item, i): ContentSource => {
    const at = `project.sources[${i}]`;
    const s = object(item, at);
    const sourceId = id(s.id, `${at}.id`);
    if (sourceId === ALL_SOURCES) fail(`"${ALL_SOURCES}" is reserved for the layers every source shares`);
    const locales =
      s.locales === undefined
        ? undefined
        : [...new Set(strings(s.locales, `${at}.locales`).map((l, j) => locale(l, `${at}.locales[${j}]`)))];
    const extra = locales?.find((l) => !projectLocales.includes(l));
    if (extra) fail(`Source ${sourceId} can't use ${extra}: add it to the project first`);
    if (locales?.length === 0) fail(`Source ${sourceId} needs at least one locale`);
    return { id: sourceId, name: nonEmpty(s.name, `${at}.name`, 200), locales, ...contentSettings(s, at) };
  });
  if (JSON.stringify(parsed.map((s) => s.fields)).length > MAX_FIELD_CHARACTERS)
    fail(`The fields of all of a project's sources together can't exceed ${MAX_FIELD_CHARACTERS} characters`);
  const ids = parsed.map((s) => s.id);
  const repeated = ids.find((sourceId, i) => ids.indexOf(sourceId) !== i);
  if (repeated) fail(`Two sources use the id ${repeated}`);
  if (!ids.includes(DEFAULT_SOURCE)) fail(`Every project needs its "${DEFAULT_SOURCE}" source, which can't be deleted`);
  return parsed;
}

// A term pays only for the suffix rules its ending meets. With 1,000 inflected entries on 10k characters, 40 mixed
// rules and 300 word groups match in about 25 ms; every cap reached at once, which no real language needs, takes about 350 ms.
const MAX_SUFFIXES = 60;
const MAX_WORD_GROUPS = 1000;
const MAX_GROUP_WORDS = 8;
const MAX_RULE_TEXT = 30;
// Keeps a draft (before and after) far below a database value limit, and a bundle of many languages below PolyStella's 8 MiB.
const MAX_RULES_CHARACTERS = 100_000;

const ruleTexts = (value: unknown, at: string, max: number): string[] =>
  Array.isArray(value) && value.length <= max && value.every((s) => typeof s === "string" && s.length <= MAX_RULE_TEXT)
    ? (value as string[])
    : fail(`${at} must be a list of at most ${max} items, each at most ${MAX_RULE_TEXT} characters`);

const ruleList = <T>(value: unknown, at: string, max: number, item: (v: unknown, at: string) => T): T[] | undefined =>
  value === undefined
    ? undefined
    : Array.isArray(value) && value.length <= max
      ? value.map((v, i) => item(v, `${at}[${i}]`))
      : fail(`${at} must be a list of at most ${max} items`);

/** One language's rules, checked by PolyStella's own validator after the size limits. */
function inflectionRules(v: Fields): InflectionRules {
  const language = string(v.language, "inflection.language", 8);
  if (language === "" || languageOf(language) !== language || language !== language.toLowerCase())
    fail(`inflection.language must be a language code like "pt", not a locale like pt-BR`);
  if (!sameScope(scope(v.scope, "inflection.scope"), INFLECTION_SCOPE)) fail("Inflection rules belong to the shared layer for all locales");
  const suffixes = ruleList(v.suffixes, "inflection.suffixes", MAX_SUFFIXES, (pair, at) => ruleTexts(pair, at, 2) as [string, string]);
  const words = ruleList(v.words, "inflection.words", MAX_WORD_GROUPS, (group, at) => ruleTexts(group, at, MAX_GROUP_WORDS));
  if (!suffixes && !words)
    fail("Inflection rules need suffix rules, whole-word rules or both; delete them to use PolyStella's built-in ones");
  const rules = { language, scope: INFLECTION_SCOPE, suffixes, words };
  const problem = glossaryInflectionRulesProblem({ [language]: { ...(suffixes ? { suffixes } : {}), ...(words ? { words } : {}) } });
  if (problem) fail(`Inflection rules: ${problem}`);
  // One group per word: a word in several groups would multiply the forms PolyStella checks.
  const seen = new Set<string>();
  for (const word of (words ?? []).flatMap((group) => [...new Set(group)])) {
    if (seen.has(word)) fail(`"${word}" is in more than one whole-word rule; put all its forms in one`);
    seen.add(word);
  }
  if (JSON.stringify(rules).length > MAX_RULES_CHARACTERS)
    fail(`A language's inflection rules can't exceed ${MAX_RULES_CHARACTERS} characters`);
  return rules;
}

const SEND_MODES: SendMode[] = ["always", "contains", "matches"];
const LISTS: ListKind[] = ["rules", "dnt", "terms"];

/** Validates an entity from a request and rebuilds it with a fixed key order, so equal entities serialize equally. */
export function parseEntity(value: unknown): Entity {
  const e = object(value, "entity");
  const v = object(e.value, "entity.value");
  switch (e.kind) {
    case "rule": {
      const send = SEND_MODES.find((m) => m === v.send) ?? fail(`rule.send must be one of ${SEND_MODES.join(", ")}`);
      const rule = {
        id: id(v.id, "rule.id"),
        ruleId: id(v.ruleId, "rule.ruleId"),
        scope: scope(v.scope, "rule.scope"),
        category: string(v.category, "rule.category", 200),
        instruction: string(v.instruction, "rule.instruction"),
        send,
        terms: strings(v.terms, "rule.terms"),
        pattern: string(v.pattern, "rule.pattern", 1000),
      };
      if (send === "contains" && rule.terms.length === 0) fail("A rule sent when the text contains terms needs at least one term");
      if (send === "matches" && !rulePattern(rule.pattern)) fail(`rule.pattern is not a valid regular expression: ${rule.pattern}`);
      return { kind: "rule", value: rule };
    }
    case "dnt":
      return {
        kind: "dnt",
        value: {
          id: id(v.id, "dnt.id"),
          scope: scope(v.scope, "dnt.scope"),
          term: nonEmpty(v.term, "dnt.term", 500),
          ...entryFlags(v, "dnt"),
        },
      };
    case "marker": {
      const list = LISTS.find((l) => l === v.list) ?? fail(`marker.list must be one of ${LISTS.join(", ")}`);
      const markerScope = scope(v.scope, "marker.scope");
      if (markerScope.project === SHARED && markerScope.locale === ALL_LOCALES) fail("Nothing is inherited below Global to turn on or off");
      if (list === "terms" && markerScope.locale === ALL_LOCALES) fail("A preferred translation marker needs a locale");
      // Only the link and the state: an on marker follows the version below it and never keeps a copy.
      return {
        kind: "marker",
        value: {
          id: id(v.id, "marker.id"),
          scope: markerScope,
          list,
          key: list === "rules" ? id(v.key, "marker.key") : nonEmpty(v.key, "marker.key", 500),
          ignoreCase:
            list === "rules" && v.ignoreCase !== undefined
              ? fail("A marker for a rule can't have marker.ignoreCase")
              : optionalBoolean(v.ignoreCase, "marker.ignoreCase"),
          state: v.state === "on" ? "on" : v.state === "off" ? "off" : fail("marker.state must be on or off"),
        },
      };
    }
    case "term": {
      const termScope = scope(v.scope, "term.scope");
      if (termScope.locale === ALL_LOCALES) fail("A term needs a locale");
      return {
        kind: "term",
        value: {
          id: id(v.id, "term.id"),
          scope: termScope,
          source: nonEmpty(v.source, "term.source", 500),
          translation: nonEmpty(v.translation, "term.translation", 500),
          otherTranslations: otherTranslations(v.otherTranslations),
          ...entryFlags(v, "term"),
          warning: optional(v.warning, "term.warning"),
        },
      };
    }
    case "readme":
      return { kind: "readme", value: { scope: scope(v.scope, "readme.scope"), body: string(v.body, "readme.body", 100_000) } };
    case "project": {
      const useShared = object(v.useShared, "project.useShared");
      const projectId = id(v.id, "project.id");
      if (projectId === SHARED) fail(`"${SHARED}" is reserved for the shared layers`);
      const locales = [...new Set(strings(v.locales, "project.locales").map((l, i) => locale(l, `project.locales[${i}]`)))];
      return {
        kind: "project",
        value: {
          id: projectId,
          name: string(v.name, "project.name", 200),
          locales,
          sourceLocale:
            canonicalLocale(string(v.sourceLocale ?? "", "project.sourceLocale", 35)) ??
            fail("Set the project's source locale, such as en-US"),
          useShared: Object.fromEntries(LISTS.map((list) => [list, boolean(useShared[list], `project.useShared.${list}`)])) as Record<
            ListKind,
            boolean
          >,
          sources: sources(v.sources, locales),
        },
      };
    }
    case "inflection":
      return { kind: "inflection", value: inflectionRules(v) };
    default:
      return fail("entity.kind must be rule, dnt, term, readme, marker, project or inflection");
  }
}

const modelList = (value: unknown, at: string): string[] => {
  const list = strings(value, at);
  if (list.length > 100) fail(`${at} can list at most 100 models`);
  const repeated = list.find((m, i) => list.indexOf(m) !== i);
  return repeated === undefined ? list : fail(`${at} lists ${repeated} twice`);
};

/** Above any list price, so a larger one is a typo or another unit. In US dollars per million tokens. */
export const MAX_PRICE = 10_000;

export function modelPrice(value: unknown, at: string): ModelPrice {
  const problem = modelPriceProblem(value);
  if (problem) fail(`${at} ${problem}`);
  const price = value as ModelPrice;
  if (Math.max(price.inputPerMillion, price.outputPerMillion, price.cachedInputPerMillion ?? 0) > MAX_PRICE)
    fail(`${at} can't be above ${MAX_PRICE} US dollars per million tokens`);
  return price;
}

/** A layer's model settings from a request, each value within the deployment's limits, rebuilt with a fixed key order. */
export function modelSettings(value: unknown, catalog: ModelCatalog): ModelSettings {
  const v = object(value, "settings");
  const known = new Set<string>(["chain", "allowed", ...MODEL_LIMIT_KEYS]);
  const unknown = Object.keys(v).find((key) => !known.has(key));
  if (unknown !== undefined) fail(`settings.${unknown} is not a model setting`);
  const settings: ModelSettings = {};
  if (v.chain !== undefined) settings.chain = modelList(v.chain, "settings.chain");
  if (v.allowed !== undefined) settings.allowed = modelList(v.allowed, "settings.allowed");
  for (const key of MODEL_LIMIT_KEYS) {
    const setting = v[key];
    if (setting === undefined) continue;
    if (key === "temperature" && setting === null) {
      settings.temperature = null;
      continue;
    }
    if (withinLimit(key, setting, catalog.limits)) settings[key] = setting;
    else fail(`settings.${key} must be ${limitRange(key, catalog.limits)}`);
  }
  return settings;
}
