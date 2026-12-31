import { isLiteralElement, isPluralElement, isSelectElement, type MessageFormatElement } from "@formatjs/icu-messageformat-parser";
import pRetry, { AbortError as StopRetrying } from "p-retry";

import { DEFAULT_MAX_PROMPT_TOKENS, estimatePromptTokens, packGroupsIntoBatches } from "../batch.js";
import { withCheckpoints, type CheckpointOptions, type Checkpoints } from "../checkpoint.js";
import { formatCorrections, type TranslationCorrection } from "../corrections.js";
import { isDeadlineExceededError, withDeadline, type Deadline } from "../deadline.js";
import type { Glossary, GlossaryInflectionRules } from "../glossary.js";
import type { TokenUsage } from "../cost.js";
import { checkGlossaryOutput } from "../glossary-check.js";
import { createAttemptLedger, requestFailure, type TranslationFailureCode, type TranslationOutcome } from "../outcomes.js";
import { createAttemptBudget, splitOnOutputExhaustion, switchModelAfter, takeCall } from "../output-exhaustion.js";
import { assertUniqueSegmentIds, type Segment } from "../segment.js";
import {
  buildBatchPrompt,
  splitToPromptCeiling,
  translateBatchPerRequest,
  type TranslateBatchAttemptEvent,
  type TranslateBatchRetryEvent,
} from "../translate-batch.js";
import { PromptTooLargeError } from "../translate-segments.js";
import { isOutputExhaustedError, isPermanentProviderError, OutputExhaustedError, type Translator } from "../translator.js";
import { createUntranslatedCheck, UNTRANSLATED_REASON } from "../untranslated-check.js";
import { blockingProblems, runTranslationValidator, type TranslationFinding, type TranslationValidator } from "../validator.js";

import { pluralCategories, requiredPluralCategories } from "./locale-tags.js";
import {
  argumentKinds,
  DEFAULT_MESSAGE_SYNTAX,
  MessageSyntaxError,
  messageText,
  parseMessage,
  placeholderText,
  removePluralBranches,
  walk,
  type MessageSyntax,
} from "./message.js";
import { hasTextPlaceholder, placeholderCountProblems, withoutPercentPlaceholders } from "./placeholder-checks.js";

const TOKEN_RE = /\{\{(\w+)\}\}/g;

export const DEFAULT_UI_STRING_BATCH_SIZE = 25;

export function extractTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const match of text.matchAll(TOKEN_RE)) {
    if (match[1] !== undefined) tokens.add(match[1]);
  }
  return tokens;
}

export interface TokenValidationIssue {
  key: string;
  missing: string[];
  spurious: string[];
  /** Problems beyond placeholder names: message structure (syntax, plural/select branches, types), glossary misses and untranslated text. */
  problems?: string[] | undefined;
  /** Set for `"icu"` messages, so placeholders are described as `{name}`. */
  messageSyntax?: MessageSyntax | undefined;
}

export function validateTokenPreservation(key: string, source: string, translation: string): TokenValidationIssue | null {
  const sourceTokens = extractTokens(source);
  const translationTokens = extractTokens(translation);
  const missing = [...sourceTokens].filter((token) => !translationTokens.has(token)).sort();
  const spurious = [...translationTokens].filter((token) => !sourceTokens.has(token)).sort();
  return missing.length === 0 && spurious.length === 0 ? null : { key, missing, spurious };
}

/** Problems in one message on its own: invalid syntax, or plural branches `tag` never selects. */
export function validateMessage(template: string, tag: string, syntax: MessageSyntax = DEFAULT_MESSAGE_SYNTAX): string[] {
  let ast: MessageFormatElement[];
  try {
    ast = parseMessage(template, syntax);
  } catch (error) {
    return [describeSyntaxError(error)];
  }
  return [...swallowedPlaceholderProblems(template, ast, syntax, undefined), ...branchProblems(ast, undefined, tag, false, syntax)];
}

/**
 * Validates a catalog translation against its source message: it parses, uses the same placeholder
 * names, types and counts, keeps `%{name}` and numbered tags (`<0>…</0>`, `<1/>`) with the same
 * pairing and nesting, keeps select keys and `=N` branches, and uses exactly the target locale's plural
 * categories. Sources that are not valid messages fall back to `validateTokenPreservation`; in
 * `"icu"` syntax they are not checked (`validateMessage` reports the source instead).
 */
export function validateMessageTranslation(
  key: string,
  source: string,
  translation: string,
  targetTag: string,
  syntax: MessageSyntax = DEFAULT_MESSAGE_SYNTAX,
): TokenValidationIssue | null {
  return checkMessageTranslation(key, source, translation, targetTag, syntax)?.issue ?? null;
}

/** `validateMessageTranslation` plus failure codes. Hosts return issues to their clients as they are, so codes stay outside them. */
function checkMessageTranslation(
  key: string,
  source: string,
  translation: string,
  targetTag: string,
  syntax: MessageSyntax,
): { issue: TokenValidationIssue; codes: TranslationFailureCode[] } | null {
  const syntaxField = syntax === "icu" ? { messageSyntax: syntax } : {};
  let sourceAst: MessageFormatElement[];
  try {
    sourceAst = parseMessage(source, syntax);
  } catch {
    const issue = syntax === "icu" ? null : validateTokenPreservation(key, source, translation);
    return issue === null ? null : { issue, codes: ["PLACEHOLDER_MISMATCH"] };
  }
  let translationAst: MessageFormatElement[];
  try {
    translationAst = parseMessage(translation, syntax);
  } catch (error) {
    const issue = { key, missing: [], spurious: [], problems: [describeSyntaxError(error)], ...syntaxField };
    return { issue, codes: ["INVALID_MESSAGE"] };
  }

  const sourceKinds = argumentKinds(sourceAst);
  const translationKinds = argumentKinds(translationAst);
  const missing = [...sourceKinds.keys()].filter((name) => !translationKinds.has(name)).sort();
  const spurious = [...translationKinds.keys()].filter((name) => !sourceKinds.has(name)).sort();
  const swallowed = swallowedPlaceholderProblems(translation, translationAst, syntax, new Set(sourceKinds.keys()));
  const strayBraces = syntax === "polystella" ? strayBraceProblems(translationAst, sourceAst) : [];
  const changedKinds: string[] = [];
  for (const [name, kinds] of sourceKinds) {
    const translated = translationKinds.get(name);
    if (translated === undefined) continue;
    const from = describeKinds(kinds);
    const to = describeKinds(translated);
    if (from !== to) changedKinds.push(`${placeholderText(name, syntax)} changed from ${from} to ${to}`);
  }
  const counts = placeholderCountProblems(sourceAst, translationAst, targetTag, syntax);
  const branches = branchProblems(translationAst, sourceAst, targetTag, true, syntax);
  const problems = [...swallowed, ...strayBraces, ...changedKinds, ...counts, ...branches];
  const codes: TranslationFailureCode[] = [];
  if ([missing, spurious, swallowed, changedKinds, counts].some(({ length }) => length > 0)) codes.push("PLACEHOLDER_MISMATCH");
  if (strayBraces.length > 0 || branches.length > 0) codes.push("INVALID_MESSAGE");
  if (codes.length === 0) return null;
  return { issue: { key, missing, spurious, ...(problems.length > 0 ? { problems } : {}), ...syntaxField }, codes };
}

/** `true` when `template` is a valid message containing plural, select or selectordinal. */
export function hasBranchingMessage(template: string, syntax: MessageSyntax = DEFAULT_MESSAGE_SYNTAX): boolean {
  try {
    return [...argumentKinds(parseMessage(template, syntax)).values()].some((kinds) =>
      [...kinds].some((kind) => kind.startsWith("plural") || kind.startsWith("select")),
    );
  } catch {
    return false;
  }
}

function invalidIcuSource(source: string): string | undefined {
  try {
    parseMessage(source, "icu");
    return undefined;
  } catch (error) {
    return `the source is not a valid ICU message (${describeSyntaxError(error)}); fix it or add its key to catalog.ignoreKeys`;
  }
}

function describeSyntaxError(error: unknown): string {
  if (error instanceof MessageSyntaxError) {
    return error.offset === undefined ? `invalid message: ${error.reason}` : `invalid message: ${error.reason} at offset ${error.offset}`;
  }
  throw error;
}

const ICU_ARGUMENT_RE = /\{([\p{L}\p{N}_]+)\}/gu;

// The parsed argument set misses a placeholder that is visibly there: an apostrophe quoted it away.
// In ICU, `'{name}'` is also how a literal is written, so only source placeholders count there.
function swallowedPlaceholderProblems(
  template: string,
  ast: readonly MessageFormatElement[],
  syntax: MessageSyntax,
  sourceNames: ReadonlySet<string> | undefined,
): string[] {
  const parsedNames = argumentKinds(ast);
  const visible =
    syntax === "polystella"
      ? extractTokens(template)
      : new Set([...template.matchAll(ICU_ARGUMENT_RE)].map((match) => match[1] ?? "").filter((name) => sourceNames?.has(name) === true));
  return [...visible]
    .filter((name) => !parsedNames.has(name))
    .map((name) => `an apostrophe hides ${placeholderText(name, syntax)}; write '' before it`);
}

// A doubled `}}}}` parses as a placeholder plus a literal `}` and would render visibly.
function strayBraceProblems(translation: readonly MessageFormatElement[], source: readonly MessageFormatElement[]): string[] {
  const sourceBraces = literalBraceCounts(source);
  const translationBraces = literalBraceCounts(translation);
  return (["{", "}"] as const)
    .filter((brace) => translationBraces[brace] > sourceBraces[brace])
    .map((brace) => `stray ${brace} in the text; remove it, or quote it as '${brace}'`);
}

function literalBraceCounts(ast: readonly MessageFormatElement[]): Record<"{" | "}", number> {
  const counts = { "{": 0, "}": 0 };
  walk(ast, (node) => {
    if (!isLiteralElement(node)) return;
    // Placeholders hidden by an apostrophe are reported by swallowedPlaceholderProblems, `%{name}` by placeholderCountProblems.
    for (const char of withoutPercentPlaceholders(node.value.replace(TOKEN_RE, ""))) if (char === "{" || char === "}") counts[char]++;
  });
  return counts;
}

function describeKinds(kinds: ReadonlySet<string>): string {
  const typed = [...kinds].filter((kind) => kind !== "argument");
  return (typed.length > 0 ? typed : [...kinds]).sort().join(" + ");
}

interface BranchSet {
  type: "plural" | "selectordinal" | "select";
  keys: Set<string>;
}

function branchSets(ast: readonly MessageFormatElement[]): Map<string, BranchSet[]> {
  const sets = new Map<string, BranchSet[]>();
  walk(ast, (node) => {
    if (!isPluralElement(node) && !isSelectElement(node)) return;
    const type = isSelectElement(node) ? "select" : node.pluralType === "ordinal" ? "selectordinal" : "plural";
    const list = sets.get(node.value) ?? [];
    list.push({ type, keys: new Set(Object.keys(node.options)) });
    sets.set(node.value, list);
  });
  return sets;
}

function branchProblems(
  ast: readonly MessageFormatElement[],
  sourceAst: readonly MessageFormatElement[] | undefined,
  tag: string,
  requireAllCategories: boolean,
  syntax: MessageSyntax,
): string[] {
  const problems: string[] = [];
  const sourceSets = sourceAst === undefined ? new Map<string, BranchSet[]>() : branchSets(sourceAst);
  for (const [name, sets] of branchSets(ast)) {
    const shown = placeholderText(name, syntax);
    for (const { type, keys } of sets) {
      const sourceKeys = new Set((sourceSets.get(name) ?? []).filter((set) => set.type === type).flatMap((set) => [...set.keys]));
      if (type === "select") {
        if (sourceAst === undefined) continue;
        const added = [...keys].filter((key) => !sourceKeys.has(key));
        const removed = [...sourceKeys].filter((key) => !keys.has(key));
        if (added.length > 0 || removed.length > 0) {
          problems.push(`${shown} select branches must match the source (${[...sourceKeys].sort().join(", ")})`);
        }
        continue;
      }
      const categories = pluralCategories(tag, type === "plural" ? "cardinal" : "ordinal");
      const invalid = [...keys].filter((key) => !key.startsWith("=") && !categories.includes(key));
      if (invalid.length > 0)
        problems.push(`${shown} ${type} branch ${invalid.join(", ")} is never used in ${tag} (use ${categories.join(", ")})`);
      const required = requiredPluralCategories(tag, type === "plural" ? "cardinal" : "ordinal");
      const lacking = requireAllCategories ? required.filter((category) => !keys.has(category)) : [];
      if (lacking.length > 0) problems.push(`${shown} ${type} is missing ${lacking.join(", ")} for ${tag}`);
      const exactLost = [...sourceKeys].filter((key) => key.startsWith("=") && !keys.has(key));
      if (exactLost.length > 0) problems.push(`${shown} ${type} lost exact branch ${exactLost.join(", ")}`);
    }
  }
  return problems;
}

/**
 * The token rule when sources contain placeholders (`%{name}` and numbered tags included), the apostrophe
 * rule when they contain brace placeholders, and an ICU rule listing `targetTag`'s plural categories when
 * sources contain plural/select/selectordinal.
 */
export function withMessageRules(
  glossary: Glossary,
  sources: readonly string[],
  targetTag: string,
  syntax: MessageSyntax = DEFAULT_MESSAGE_SYNTAX,
): Glossary {
  const icu = syntax === "icu";
  const hasBraces = sources.some((source) => source.includes(icu ? "{" : "{{"));
  const base = hasBraces || sources.some(hasTextPlaceholder) ? withTokenPreservationRule(glossary, syntax) : glossary;
  const styleRules = [...base.styleRules];
  if (hasBraces) {
    styleRules.push({
      category: "apostrophes",
      instruction: icu
        ? "An apostrophe written directly before `{`, before `}` or before `#` inside a plural branch starts a quote, so it must be doubled (`''`). Everywhere else write a single apostrophe."
        : "An apostrophe written directly before `{{`, before `}` or before `#` inside a plural branch must be doubled (`''`). Everywhere else write a single apostrophe.",
      example: icu ? "the {company} team -> l''équipe {company}" : "the {{company}} team -> l''équipe {{company}}",
    });
  }
  const branching = sources.filter((source) => hasBranchingMessage(source, syntax));
  if (branching.length > 0) {
    const ordinal = branching.some((source) => source.includes("selectordinal"));
    styleRules.push({
      category: "icu-messages",
      instruction: [
        icu
          ? "Some strings are ICU messages such as `{count, plural, one {...} other {...}}`. Keep the outer braces, the placeholder name, the keyword (plural, select, selectordinal) and the braces around each branch; translate only the text inside the branches."
          : "Some strings are ICU messages such as `{{count, plural, one {...} other {...}}}`. Keep the double outer braces, the placeholder name, the keyword (plural, select, selectordinal) and the single braces around each branch; translate only the text inside the branches.",
        "`#` inside a plural branch stands for the number. Keep select keys and exact `=N` branches as written.",
        categoryInstruction("plural", targetTag, "cardinal"),
        ...(ordinal ? [categoryInstruction("selectordinal", targetTag, "ordinal")] : []),
      ].join(" "),
      example: icu
        ? "{count, plural, =0 {No roles} one {# role} other {# roles}}"
        : "{{count, plural, =0 {No roles} one {# role} other {# roles}}}",
    });
  }
  return { ...base, styleRules };
}

function categoryInstruction(keyword: string, tag: string, type: Intl.PluralRuleType): string {
  const required = requiredPluralCategories(tag, type);
  const optional = pluralCategories(tag, type).filter((category) => !required.includes(category));
  const optionalText = optional.length === 0 ? "" : ` You may also add: ${optional.join(", ")}.`;
  return `For ${keyword}, write these branches for ${tag}: ${required.join(", ")}; do not write any other category.${optionalText}`;
}

/** Drops plural/selectordinal branches `targetTag` never selects (e.g. `one` kept from an English source in Japanese). */
export function removeUnusedPluralBranches(translation: string, targetTag: string, syntax: MessageSyntax = DEFAULT_MESSAGE_SYNTAX): string {
  const cardinal = pluralCategories(targetTag);
  const ordinal = pluralCategories(targetTag, "ordinal");
  return removePluralBranches(
    translation,
    (type, key) => !key.startsWith("=") && !(type === "cardinal" ? cardinal : ordinal).includes(key),
    syntax,
  );
}

export interface CatalogTranslationEntry {
  key: string;
  source: string;
}

export type EmptyKeyPair = CatalogTranslationEntry;

export function selectEmptyKeys(sourceDict: Record<string, string>, localeDict: Record<string, string>): EmptyKeyPair[] {
  const pairs: EmptyKeyPair[] = [];
  for (const [key, source] of Object.entries(sourceDict)) {
    if (source.length > 0 && (!Object.hasOwn(localeDict, key) || !localeDict[key])) pairs.push({ key, source });
  }
  return pairs;
}

export function withTokenPreservationRule(glossary: Glossary, syntax: MessageSyntax = DEFAULT_MESSAGE_SYNTAX): Glossary {
  const token = placeholderText("token", syntax);
  const year = placeholderText("year", syntax);
  return {
    ...glossary,
    styleRules: [
      ...glossary.styleRules,
      {
        category: "placeholders",
        instruction: `Preserve every \`${token}\` placeholder verbatim - same name, same braces, same position relative to the surrounding text. Do not translate, rename, or remove them.`,
        example: `Copyright ©${year}. -> Copyright ©${year}.`,
      },
    ],
  };
}

export interface CatalogTranslationOptions extends CheckpointOptions {
  translator: Translator;
  /** The models tried after `translator`, in order: see `TranslateBatchOptions.fallbackTranslators`. */
  fallbackTranslators?: readonly Translator[] | undefined;
  glossary: Glossary;
  /** BCP 47 tag of the source strings; names the language in the prompt. */
  sourceLocale: string;
  /** BCP 47 tag of the translation; names the language and selects its plural categories. */
  targetLocale: string;
  context?: string | undefined;
  /** What the messages of this call are about, together: see `TranslateBatchOptions.documentContext`. */
  documentContext?: string | undefined;
  /** How the caller wants this one call translated: see `TranslateBatchOptions.callerInstructions`. */
  callerInstructions?: string | undefined;
  /** See `GlossaryMatchOptions`. */
  matchInflections?: boolean | undefined;
  /** See `GlossaryMatchOptions`. */
  inflectionRules?: GlossaryInflectionRules | undefined;
  /** Default `"polystella"`. */
  messageSyntax?: MessageSyntax | undefined;
  /**
   * Segment context per message: a short hint keyed by catalog key (the dotted key `flattenCatalog` gives a nested file).
   * Keys with no message in this call are ignored, since a hint for an already translated key is normal.
   */
  messageContext?: Readonly<Record<string, string>> | undefined;
  maxRetries?: number | undefined;
  retryMinTimeoutMs?: number | undefined;
  retryFactor?: number | undefined;
  retryRandomize?: boolean | undefined;
  inputTokenBudget?: number | undefined;
  maxSegmentsPerBatch?: number | undefined;
  /**
   * Ceiling for one whole prompt, as in `TranslateSegmentsOptions`: a batch over it is split, and a message over it on
   * its own throws `PromptTooLargeError`. Default `DEFAULT_MAX_PROMPT_TOKENS` with `partialResults`, otherwise none.
   * It is checked before each batch's first call; a retry with corrections can exceed it.
   */
  maxPromptTokens?: number | undefined;
  signal?: AbortSignal | undefined;
  onRetry?: ((event: TranslateBatchRetryEvent) => void) | undefined;
  onBatchAttempt?: ((event: TranslateBatchAttemptEvent) => void) | undefined;
  /**
   * Host check run once per model response over the messages that passed the message checks, with catalog keys
   * as ids. Blocking findings fail the message and retry it with the finding as the correction.
   */
  validator?: TranslationValidator | undefined;
  /**
   * Report a batch whose provider call still fails in `outcomes` instead of throwing: its messages fail and the other
   * batches are kept. A message over `maxPromptTokens` on its own fails without being sent. A message that fails its
   * checks is in `tokenFailures` either way. Cancellation, `PermanentProviderError` and a validator that throws still throw.
   */
  partialResults?: boolean | undefined;
  /** When to stop, in epoch milliseconds: see `TranslateSegmentsOptions.deadline`. */
  deadline?: number | undefined;
}

export interface TranslateCatalogEntriesOptions extends CatalogTranslationOptions {
  entries: readonly CatalogTranslationEntry[];
}

export interface TranslateCatalogEntriesResult {
  translations: Map<string, string>;
  tokenFailures: TokenValidationIssue[];
  batchCount: number;
  /**
   * Each message's outcome, by catalog key; a message with an empty source has none. A failed message is also in
   * `tokenFailures`, unless with `partialResults` its batch's provider call failed, it was too large to send or time ran out.
   */
  outcomes?: Map<string, TranslationOutcome> | undefined;
  /** Token usage per model id, summed over every provider call. */
  usage?: Map<string, TokenUsage> | undefined;
}

export interface TranslateUiStringsOptions extends CatalogTranslationOptions {
  sourceDict: Record<string, string>;
  localeDict: Record<string, string>;
}

export interface TranslateUiStringsResult {
  dict: Record<string, string>;
  filled: string[];
  tokenFailures: TokenValidationIssue[];
  batchCount: number;
  /** Each empty key's outcome; see `TranslateCatalogEntriesResult.outcomes`. */
  outcomes?: Map<string, TranslationOutcome> | undefined;
  /** See `TranslateCatalogEntriesResult.usage`. */
  usage?: Map<string, TokenUsage> | undefined;
}

export async function translateCatalogEntries({
  deadline,
  onCheckpoint,
  continueFrom,
  countLostAnswer,
  ...options
}: TranslateCatalogEntriesOptions): Promise<TranslateCatalogEntriesResult> {
  const maxPromptTokens = options.maxPromptTokens ?? (options.partialResults === true ? DEFAULT_MAX_PROMPT_TOKENS : undefined);
  const opts = { ...options, maxPromptTokens };
  const input = opts.entries.map(({ key, source }) => [key, source, contextOf(opts.messageContext, key)]);
  return withCheckpoints({ onCheckpoint, continueFrom, countLostAnswer }, opts, input, (hooks, checkpoints) => {
    const hooked = { ...opts, ...hooks };
    const run = (running: Deadline | undefined) => translateCatalogEntriesUntil(running, hooked, checkpoints);
    return withDeadline(deadline, hooked.signal, run, checkpoints?.replaying);
  });
}

function contextOf(hints: CatalogTranslationOptions["messageContext"], key: string): string | undefined {
  const context: unknown = hints !== undefined && Object.hasOwn(hints, key) ? hints[key] : undefined;
  return typeof context === "string" ? context : undefined;
}

async function translateCatalogEntriesUntil(
  deadline: Deadline | undefined,
  opts: Omit<TranslateCatalogEntriesOptions, "deadline" | keyof CheckpointOptions>,
  checkpoints: Checkpoints | undefined,
): Promise<TranslateCatalogEntriesResult> {
  assertUniqueSegmentIds(opts.entries.map(({ key }) => key));
  const syntax = opts.messageSyntax ?? DEFAULT_MESSAGE_SYNTAX;
  const tokenFailures: TokenValidationIssue[] = [];
  const findings: TranslationFinding[] = [];
  const ledger = createAttemptLedger();
  const keysById = new Map<string, string>();
  const translations = new Map<string, string>();
  const warnings = new Map<string, string[]>();
  const codes = new Map<string, TranslationFailureCode[]>();
  // With partialResults: key → why a message whose batch's provider call still failed, or that is too large to send, has no translation.
  const requestFailures = new Map<string, MessageFailure>();
  const finish = (batchCount: number): TranslateCatalogEntriesResult => {
    const outcomes = catalogOutcomes(opts, { translations, tokenFailures, findings, warnings, codes, requestFailures, keysById, ledger });
    return { translations, tokenFailures, batchCount, outcomes, usage: ledger.usage };
  };
  const entries = opts.entries.filter(({ key, source }) => {
    if (source.length === 0) return false;
    const sourceProblem = syntax === "icu" ? invalidIcuSource(source) : undefined;
    if (sourceProblem !== undefined) {
      tokenFailures.push({ key, missing: [], spurious: [], problems: [sourceProblem], messageSyntax: syntax });
      codes.set(key, ["INVALID_SOURCE_MESSAGE"]);
    }
    return sourceProblem === undefined;
  });
  if (entries.length === 0) return finish(0);

  const segments = entries.map(({ key, source }, index): Segment => {
    const id = `catalog:${index}`;
    keysById.set(id, key);
    const context = contextOf(opts.messageContext, key);
    return { id, text: source, ...(context === undefined ? {} : { context }) };
  });
  const promptTokens = (batch: Segment[]) =>
    estimatePromptTokens(buildBatchPrompt({ ...opts, segments: batch, ...segmentRules(opts, batch, syntax) }));
  const { maxPromptTokens } = opts;
  const packed = packUiStringBatches(segments, opts);
  const batches =
    maxPromptTokens === undefined
      ? packed
      : packed.flatMap((batch) =>
          splitToPromptCeiling(batch, maxPromptTokens, promptTokens, ({ id }, tokens) => {
            const key = keysById.get(id) ?? id;
            const error = new PromptTooLargeError(key, tokens, maxPromptTokens, opts);
            if (opts.partialResults !== true) throw error;
            codes.set(key, ["SEGMENT_TOO_LARGE"]);
            requestFailures.set(key, { reasons: [error.message] });
          }),
        );
  const onBatchAttempt = ledger.observe(opts.onBatchAttempt);

  let batchCount = 0;
  for (const segments of batches) {
    opts.signal?.throwIfAborted();
    if (deadline?.passed() !== true) batchCount += 1;
    const batch = { ...opts, deadline, checkpoints, onBatchAttempt, segments, keysById, messageSyntax: syntax };
    const result = await translateUiBatchWithRetries(batch);
    const failedKeys = new Set(result.tokenFailures.map(({ key }) => key));
    for (const [id, text] of result.translations) {
      const key = keysById.get(id);
      if (key === undefined) throw new Error(`[polystella] missing catalog key for internal segment id "${id}"`);
      if (failedKeys.has(key)) continue;
      translations.set(key, text);
      const problems = result.warnings.get(id);
      if (problems !== undefined) warnings.set(key, problems);
    }
    tokenFailures.push(...result.tokenFailures);
    findings.push(...result.findings);
    for (const [key, found] of result.codes) codes.set(key, found);
    for (const [id, failure] of result.failures) requestFailures.set(keysById.get(id) ?? id, failure);
  }

  return finish(batchCount);
}

/** One outcome per message with a source, in entry order. */
function catalogOutcomes(
  opts: Pick<TranslateCatalogEntriesOptions, "entries" | "translator">,
  state: {
    translations: ReadonlyMap<string, string>;
    tokenFailures: readonly TokenValidationIssue[];
    findings: readonly TranslationFinding[];
    warnings: ReadonlyMap<string, string[]>;
    codes: ReadonlyMap<string, TranslationFailureCode[]>;
    requestFailures: ReadonlyMap<string, MessageFailure>;
    keysById: ReadonlyMap<string, string>;
    ledger: ReturnType<typeof createAttemptLedger>;
  },
): Map<string, TranslationOutcome> {
  const idsByKey = new Map([...state.keysById].map(([id, key]) => [key, id]));
  const issues = new Map(state.tokenFailures.map((issue) => [issue.key, issue]));
  const findingsByKey = new Map<string, TranslationFinding[]>();
  for (const finding of state.findings) findingsByKey.set(finding.id, [...(findingsByKey.get(finding.id) ?? []), finding]);
  const outcomes = new Map<string, TranslationOutcome>();
  for (const { key, source } of opts.entries) {
    if (source.length === 0) continue;
    const id = idsByKey.get(key);
    const warnings = state.warnings.get(key);
    const findings = findingsByKey.get(key);
    const details = {
      attempts: id === undefined ? 0 : (state.ledger.attempts.get(id) ?? 0),
      ...(warnings === undefined ? {} : { warnings }),
      ...(findings === undefined ? {} : { findings }),
    };
    const translation = state.translations.get(key);
    if (translation !== undefined) {
      const modelId = (id === undefined ? undefined : state.ledger.repliedBy.get(id)) ?? opts.translator.modelId;
      outcomes.set(key, { status: "translated", translation, modelId, ...details });
      continue;
    }
    const issue = issues.get(key);
    const failure = state.requestFailures.get(key) ?? { reasons: issue === undefined ? [] : describeTokenValidationIssue(issue) };
    const modelId = id === undefined ? undefined : state.ledger.lastModel.get(id);
    outcomes.set(key, {
      status: "failed",
      // Every message ends with a translation or a code; were one ever to have neither, its answer is what is missing.
      codes: state.codes.get(key) ?? ["INCOMPLETE_REPLY"],
      ...failure,
      ...(modelId === undefined ? {} : { modelId }),
      ...details,
    });
  }
  return outcomes;
}

export async function translateUiStringsForLocale(opts: TranslateUiStringsOptions): Promise<TranslateUiStringsResult> {
  const emptyKeys = selectEmptyKeys(opts.sourceDict, opts.localeDict);
  const dict = { ...opts.localeDict };
  if (emptyKeys.length === 0) return { dict, filled: [], tokenFailures: [], batchCount: 0, outcomes: new Map(), usage: new Map() };

  const result = await translateCatalogEntries({ ...opts, entries: emptyKeys });
  const failedKeys = new Set(result.tokenFailures.map(({ key }) => key));
  const filled: string[] = [];
  for (const { key } of emptyKeys) {
    const value = result.translations.get(key);
    if (!failedKeys.has(key) && value !== undefined) {
      dict[key] = value;
      filled.push(key);
    }
  }

  return {
    dict,
    filled: filled.sort(),
    tokenFailures: result.tokenFailures,
    batchCount: result.batchCount,
    ...(result.outcomes === undefined ? {} : { outcomes: result.outcomes }),
    ...(result.usage === undefined ? {} : { usage: result.usage }),
  };
}

function packUiStringBatches(
  segments: Segment[],
  opts: Pick<CatalogTranslationOptions, "inputTokenBudget" | "maxSegmentsPerBatch">,
): Segment[][] {
  const tokenBatches = packGroupsIntoBatches(
    segments.map((segment) => [segment]),
    opts.inputTokenBudget === undefined ? {} : { inputTokenBudget: opts.inputTokenBudget },
  );
  const requestedMax = opts.maxSegmentsPerBatch ?? DEFAULT_UI_STRING_BATCH_SIZE;
  const maxSegments = Number.isFinite(requestedMax) ? Math.max(1, Math.floor(requestedMax)) : DEFAULT_UI_STRING_BATCH_SIZE;
  const batches: Segment[][] = [];

  for (const tokenBatch of tokenBatches) {
    for (let index = 0; index < tokenBatch.length; index += maxSegments) {
      batches.push(tokenBatch.slice(index, index + maxSegments));
    }
  }
  return batches;
}

type TranslateUiBatchOptions = Pick<
  CatalogTranslationOptions,
  | "translator"
  | "fallbackTranslators"
  | "sourceLocale"
  | "targetLocale"
  | "context"
  | "documentContext"
  | "callerInstructions"
  | "matchInflections"
  | "inflectionRules"
  | "maxRetries"
  | "retryMinTimeoutMs"
  | "retryFactor"
  | "retryRandomize"
  | "signal"
  | "onRetry"
  | "onBatchAttempt"
  | "validator"
  | "partialResults"
> & {
  segments: Segment[];
  glossary: Glossary;
  keysById: ReadonlyMap<string, string>;
  messageSyntax: MessageSyntax;
  deadline: Deadline | undefined;
  checkpoints: Checkpoints | undefined;
};

interface TranslateUiBatchResult {
  translations: Map<string, string>;
  tokenFailures: TokenValidationIssue[];
  /** Segment id → glossary warnings for accepted translations. */
  warnings: Map<string, string[]>;
  findings: TranslationFinding[];
  /** Catalog key → codes, for each message without an accepted translation. */
  codes: Map<string, TranslationFailureCode[]>;
  /** With partialResults: segment id → why, for the messages of a batch whose provider call still failed. */
  failures: Map<string, MessageFailure>;
}

/** What a failed outcome says about a message whose provider call failed or was never sent. */
type MessageFailure = Pick<Extract<TranslationOutcome, { status: "failed" }>, "reasons" | "providerError">;

class TokenValidationError extends Error {
  constructor(
    readonly translations: Map<string, string>,
    readonly issues: TokenValidationIssue[],
  ) {
    super(`[polystella] message validation failed for ${issues.length} key(s): ${issues.map(formatTokenValidationIssue).join("; ")}`);
    this.name = "TokenValidationError";
  }
}

/** Readable problems for an issue: lost placeholders, placeholders the source lacks, then structure problems. */
export function describeTokenValidationIssue({ missing, spurious, problems, messageSyntax }: TokenValidationIssue): string[] {
  const syntax = messageSyntax ?? DEFAULT_MESSAGE_SYNTAX;
  return [
    ...missing.map((name) => `missing ${placeholderText(name, syntax)}`),
    ...spurious.map((name) => `${placeholderText(name, syntax)} is not in the source`),
    ...(problems ?? []),
  ];
}

/** One-line description of a failed key, e.g. `roles: {{count}} plural is missing few for pl`. */
export function formatTokenValidationIssue(issue: TokenValidationIssue): string {
  return `${issue.key}: ${describeTokenValidationIssue(issue).join("; ")}`;
}

class RetriableTypeError extends Error {
  constructor(readonly originalError: TypeError) {
    super(originalError.message, { cause: originalError });
    this.name = "RetriableTypeError";
  }
}

async function translateUiBatchWithRetries(opts: TranslateUiBatchOptions): Promise<TranslateUiBatchResult> {
  const maxRetries = opts.maxRetries ?? 0;
  // Corrective retries, smaller requests after output exhaustion and fallback models share this budget of provider calls.
  const budget = createAttemptBudget(maxRetries, opts.translator, opts.fallbackTranslators, opts.deadline);
  const requestSignal = opts.deadline?.signal ?? opts.signal;
  const totalAttempts = budget.total;
  // Set by each failed attempt that moved the batch to the next model, which retries there whatever the error.
  let switchedModel = false;
  const willRetry = (error: unknown) =>
    budget.used < totalAttempts && (switchedModel || (!isPermanentProviderError(error) && !isOutputExhaustedError(error)));
  // Valid translations are kept across attempts; retries resend only the failed segments, with corrections.
  const accepted = new Map<string, string>();
  const warnings = new Map<string, string[]>();
  // Replies to pending segments, kept when a later smaller request fails, so the retry sends only what is missing.
  const received = new Map<string, string>();
  let pending = opts.segments;
  let corrections: TranslationCorrection[] = [];
  const findingsByKey = new Map<string, TranslationFinding[]>();
  const codes = new Map<string, TranslationFailureCode[]>();
  let validatorFailed = false;
  let lastError: unknown;

  const checkOptions = {
    sourceLocale: opts.sourceLocale,
    targetLocale: opts.targetLocale,
    matchInflections: opts.matchInflections,
    inflectionRules: opts.inflectionRules,
  };
  const isUntranslated = createUntranslatedCheck(opts.glossary, checkOptions);

  /** Checks the replies received for pending segments: accepts what passes and returns the rest with their problems. */
  const checkReceived = async (): Promise<{ issues: TokenValidationIssue[]; failed: TranslationCorrection[] }> => {
    const issues: TokenValidationIssue[] = [];
    const failed: TranslationCorrection[] = [];
    const answers = new Map<string, string>();
    const passed: Array<{ segment: Segment; key: string; translation: string; warn: string[] }> = [];
    for (const segment of pending) {
      const raw = received.get(segment.id);
      if (raw !== undefined) answers.set(segment.id, removeUnusedPluralBranches(raw, opts.targetLocale, opts.messageSyntax));
    }
    // Only the text a reader sees: `{user}` in a message is a placeholder, not the word "user".
    const readable = (message: string) =>
      messageText(removeUnusedPluralBranches(message, opts.targetLocale, opts.messageSyntax), opts.messageSyntax);
    const glossaryProblems = checkGlossaryOutput(
      opts.glossary,
      pending.map((segment) => ({ ...segment, text: readable(segment.text) })),
      new Map([...answers].map(([id, answer]) => [id, readable(answer)])),
      checkOptions,
    );
    for (const segment of pending) {
      const translation = answers.get(segment.id);
      if (translation === undefined) continue;
      const key = opts.keysById.get(segment.id);
      if (key === undefined) throw new Error(`[polystella] missing catalog key for internal segment id "${segment.id}"`);
      findingsByKey.delete(key);
      codes.delete(key);
      const { reject = [], warn = [] } = glossaryProblems.get(segment.id) ?? {};
      const checked = checkMessageTranslation(key, segment.text, translation, opts.targetLocale, opts.messageSyntax);
      const messageIssue = checked?.issue ?? null;
      const untranslated = isUntranslated(readable(segment.text), readable(translation));
      const problems = [...reject, ...(untranslated ? [UNTRANSLATED_REASON] : [])];
      const issue: TokenValidationIssue | null =
        problems.length === 0
          ? messageIssue
          : {
              ...(messageIssue ?? { key, missing: [], spurious: [], messageSyntax: opts.messageSyntax }),
              problems: [...(messageIssue?.problems ?? []), ...problems],
            };
      if (issue === null) {
        passed.push({ segment, key, translation, warn });
      } else {
        issues.push(issue);
        codes.set(key, [
          ...(checked?.codes ?? []),
          ...(reject.length > 0 ? ["GLOSSARY_MISMATCH" as const] : []),
          ...(untranslated ? ["UNTRANSLATED" as const] : []),
        ]);
        failed.push({ id: segment.id, translation, problems: describeTokenValidationIssue(issue) });
      }
    }
    let blocked: Map<string, string[]>;
    try {
      blocked = await validatePassed(opts, passed, findingsByKey);
    } catch (error) {
      validatorFailed = true;
      throw error;
    }
    for (const { segment, key, translation, warn } of passed) {
      const problems = blocked.get(key);
      if (problems === undefined) {
        accepted.set(segment.id, translation);
        if (warn.length > 0) warnings.set(segment.id, warn);
      } else {
        issues.push({ key, missing: [], spurious: [], problems });
        codes.set(key, ["BLOCKED_BY_VALIDATOR"]);
        failed.push({ id: segment.id, translation, problems });
      }
    }
    return { issues, failed };
  };

  const complete = (): TranslateUiBatchResult => ({
    translations: accepted,
    tokenFailures: [],
    warnings,
    findings: [...findingsByKey.values()].flat(),
    codes,
    failures: new Map(),
  });
  try {
    await pRetry(
      async () => {
        switchedModel = false;
        lastError = undefined;
        try {
          const send = async (segments: Segment[]) => {
            const call = takeCall(budget);
            const ids = new Set(segments.map(({ id }) => id));
            const correctionText = formatCorrections(corrections.filter(({ id }) => ids.has(id)));
            // Rules follow the messages each request sends, so a retry or a smaller request of plain messages drops the ICU rule.
            const { glossary, promptInstruction } = segmentRules(opts, segments, opts.messageSyntax);
            const request = {
              translator: call.translator,
              segments,
              glossary,
              sourceLocale: opts.sourceLocale,
              targetLocale: opts.targetLocale,
              maxRetries: 0,
              promptInstruction: [promptInstruction, correctionText].filter((text) => text !== undefined).join("\n\n"),
              ...(opts.onBatchAttempt === undefined ? {} : { onBatchAttempt: opts.onBatchAttempt }),
              ...(opts.context === undefined ? {} : { context: opts.context }),
              ...(opts.documentContext === undefined ? {} : { documentContext: opts.documentContext }),
              ...(opts.callerInstructions === undefined ? {} : { callerInstructions: opts.callerInstructions }),
              ...(opts.matchInflections === undefined ? {} : { matchInflections: opts.matchInflections }),
              ...(opts.inflectionRules === undefined ? {} : { inflectionRules: opts.inflectionRules }),
              ...(requestSignal === undefined ? {} : { signal: requestSignal }),
            };
            const result = await translateBatchPerRequest(request, { checkpoints: opts.checkpoints }).catch((error: unknown) => {
              switchedModel = opts.signal?.aborted !== true && switchModelAfter(budget, call, error, segments.length);
              throw error;
            });
            for (const [id, text] of result) received.set(id, text);
            return result;
          };
          const unsent = pending.filter(({ id }) => !received.has(id));
          if (unsent.length > 0) {
            await splitOnOutputExhaustion(unsent, budget, send, (error) => opts.onRetry?.({ attempt: budget.used, totalAttempts, error }));
          }
          const { issues, failed } = await checkReceived();
          if (issues.length > 0) {
            const failedIds = new Set(failed.map(({ id }) => id));
            pending = pending.filter(({ id }) => failedIds.has(id));
            corrections = failed;
            received.clear();
            throw new TokenValidationError(
              new Map([...accepted, ...failed.map(({ id, translation }): [string, string] => [id, translation])]),
              issues,
            );
          }
          pending = [];
        } catch (error) {
          lastError = error instanceof TypeError && !isPermanentProviderError(error) ? new RetriableTypeError(error) : error;
          throw lastError;
        }
      },
      {
        retries: maxRetries,
        minTimeout: opts.retryMinTimeoutMs ?? 0,
        factor: opts.retryFactor ?? 2,
        randomize: opts.retryRandomize ?? false,
        ...(requestSignal === undefined ? {} : { signal: requestSignal }),
        // The next model gets its call without the backoff meant for this one; the budget still counts it.
        shouldConsumeRetry: () => !switchedModel && opts.checkpoints?.replayed() !== true,
        shouldRetry: ({ error }) => willRetry(error),
        onFailedAttempt: ({ error, retriesLeft }) => {
          if (retriesLeft > 0 && willRetry(error) && opts.deadline?.passed() !== true) {
            opts.onRetry?.({
              attempt: budget.used,
              totalAttempts,
              error: error instanceof RetriableTypeError ? error.originalError : error,
            });
          }
        },
      },
    );
    return complete();
  } catch (thrown) {
    // p-retry reports an aborted signal over how the attempt ended. Accepted messages or a final error that came first stand.
    const outOfTime = isDeadlineExceededError(thrown);
    if (outOfTime && pending.length === 0) return complete();
    const isFinal = outOfTime && lastError !== undefined && (validatorFailed || !willRetry(lastError));
    const error = !isFinal ? thrown : lastError instanceof StopRetrying ? lastError.originalError : lastError;
    if (error instanceof TokenValidationError) {
      const findings = [...findingsByKey.values()].flat();
      return { translations: error.translations, tokenFailures: error.issues, warnings, findings, codes, failures: new Map() };
    }
    const failure = namedFailure(error instanceof RetriableTypeError ? error.originalError : error, opts.keysById);
    if (opts.partialResults === true && !validatorFailed && opts.signal?.aborted !== true && !isPermanentProviderError(failure)) {
      // Replies to smaller requests that parsed before the batch failed are checked like any other; the messages
      // still unanswered fail with their last problems and the error that ended the batch.
      // Outside pRetry nothing unwraps a validator error from its stop-retrying wrapper, so unwrap it here.
      const { issues, failed } = await checkReceived().catch((checkError: unknown) => {
        throw checkError instanceof StopRetrying ? checkError.originalError : checkError;
      });
      // With a call left, only time stopped the resend of a message that failed its checks.
      const resendCut = isDeadlineExceededError(failure) && budget.used < totalAttempts;
      const answered = new Set(resendCut ? [] : failed.map(({ id }) => id));
      const { code, reason, ...provider } = requestFailure(failure, opts.deadline);
      const problems = new Map([...corrections, ...failed].map(({ id, problems }) => [id, problems]));
      const failures = new Map<string, MessageFailure>();
      for (const { id } of pending) {
        if (accepted.has(id) || answered.has(id)) continue;
        const key = opts.keysById.get(id) ?? id;
        codes.set(key, [...(codes.get(key) ?? []), code]);
        failures.set(id, { reasons: [...(problems.get(id) ?? []), reason], ...provider });
      }
      return {
        translations: accepted,
        tokenFailures: resendCut ? [] : issues,
        warnings,
        findings: [...findingsByKey.values()].flat(),
        codes,
        failures,
      };
    }
    throw failure;
  }
}

/**
 * The glossary one request sends: `withMessageRules` for exactly its messages. Caller instructions win over style rules,
 * so with them Core's own rules go in the prompt instruction instead, which they never override.
 */
function segmentRules(
  { glossary, targetLocale, callerInstructions }: Pick<CatalogTranslationOptions, "glossary" | "targetLocale" | "callerInstructions">,
  segments: readonly Segment[],
  syntax: MessageSyntax,
): { glossary: Glossary; promptInstruction?: string | undefined } {
  const withRules = withMessageRules(
    glossary,
    segments.map(({ text }) => text),
    targetLocale,
    syntax,
  );
  const messageRules = withRules.styleRules.slice(glossary.styleRules.length);
  if (!callerInstructions?.trim() || messageRules.length === 0) return { glossary: withRules };
  const lines = messageRules.map(
    ({ category, instruction, example }) => `- [${category}] ${instruction}${example === undefined ? "" : `\n  Example: ${example}`}`,
  );
  return { glossary, promptInstruction: ["PLACEHOLDER AND PLURAL RULES (always apply):", ...lines].join("\n") };
}

/** Names the catalog key, not the internal segment id, when one message alone ran out of output tokens. */
function namedFailure(error: unknown, keysById: ReadonlyMap<string, string>): unknown {
  if (!isOutputExhaustedError(error) || error.segmentId === undefined) return error;
  const segmentId = keysById.get(error.segmentId) ?? error.segmentId;
  return new OutputExhaustedError({ modelId: error.modelId, maxTokens: error.maxTokens, segmentId }, { cause: error });
}

/** Runs the host validator with catalog keys as ids, records its findings per key and returns blocking problems per key. */
async function validatePassed(
  opts: TranslateUiBatchOptions,
  passed: ReadonlyArray<{ segment: Segment; key: string; translation: string }>,
  findingsByKey: Map<string, TranslationFinding[]>,
): Promise<Map<string, string[]>> {
  if (opts.validator === undefined || passed.length === 0) return new Map();
  let findings: TranslationFinding[];
  try {
    findings = await runTranslationValidator(opts.validator, {
      translations: passed.map(({ segment, key, translation }) => ({ segment: { ...segment, id: key }, translation })),
      sourceLocale: opts.sourceLocale,
      targetLocale: opts.targetLocale,
      signal: opts.signal,
    });
  } catch (error) {
    // A broken host check is not a model failure: retrying would only pay for the same answers again.
    throw new StopRetrying(error instanceof Error ? error : String(error));
  }
  for (const finding of findings) findingsByKey.set(finding.id, [...(findingsByKey.get(finding.id) ?? []), finding]);
  return blockingProblems(findings);
}
