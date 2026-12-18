import { DEFAULT_MAX_PROMPT_TOKENS, estimatePromptTokens, packGroupsIntoBatches } from "./batch.js";
import type { TokenUsage } from "./cost.js";
import { formatCorrections, type TranslationCorrection } from "./corrections.js";
import { checkGlossaryOutput, type GlossaryProblems } from "./glossary-check.js";
import { INLINE_MARKUP_PROMPT_RULE, maskInlineMarkup, restoreInlineMarkup, type MaskedText } from "./inline-markup.js";
import type { Logger } from "./logger.js";
import { createAttemptLedger, failureReason, type TranslationOutcome } from "./outcomes.js";
import { createAttemptBudget, type AttemptBudget } from "./output-exhaustion.js";
import { runWithConcurrency } from "./pool.js";
import { assertUniqueSegmentIds, type Segment } from "./segment.js";
import { buildBatchPrompt, translateBatchPerRequest, type TranslateBatchOptions } from "./translate-batch.js";
import { isPermanentProviderError } from "./translator.js";
import { blockingProblems, runTranslationValidator, type TranslationFinding, type TranslationValidator } from "./validator.js";

/** Options for grouping a document's segments into provider requests. */
export interface TranslateSegmentsOptions extends TranslateBatchOptions {
  /** Ordered partition of `segments`; groups are batching hints, not new content. */
  groups?: Segment[][];
  documentContext?: string | undefined;
  inputTokenBudget?: number;
  /**
   * Ceiling for one whole prompt: instructions, matched glossary, document context and segments.
   * A batch over it is split in half until it fits; default `DEFAULT_MAX_PROMPT_TOKENS`.
   */
  maxPromptTokens?: number | undefined;
  logger?: Logger;
  sourcePath?: string;
  /**
   * Batches sent at once; default 1. Raise it only where nothing else runs requests in parallel:
   * the Astro build already translates several files at once.
   */
  concurrency?: number;
  /**
   * Host check run over each model pass's translations that passed the markup and glossary checks. A blocking finding
   * fails the segment and resends it with the finding as the correction while its batch's budget lasts.
   */
  validator?: TranslationValidator | undefined;
  /**
   * Report failed segments in `outcomes` instead of throwing. A segment still failing when its batch's budget is spent,
   * or whose batch's provider call still fails, is left out of `translations`. Cancellation, `PermanentProviderError`,
   * `PromptTooLargeError` and a validator that throws still throw.
   */
  partialResults?: boolean | undefined;
}

/** Translation map and number of provider batches used. */
export interface TranslateSegmentsResult {
  translations: Map<string, string>;
  batchCount: number;
  /**
   * Segment id → glossary problems in a translation that was kept: entries with `warnOnly` (or whose miss can't be
   * judged for sure) that the translation lacks. Present only when there are some; each is also sent to `logger.warn`.
   */
  warnings?: Map<string, string[]>;
  /** Advisory findings on the returned translations; set when a `validator` was given. */
  findings?: TranslationFinding[] | undefined;
  /** Each segment's outcome, by segment id. */
  outcomes?: Map<string, TranslationOutcome> | undefined;
  /** Token usage per model id, summed over every provider call. */
  usage?: Map<string, TokenUsage> | undefined;
}

/** One provider request and the budget of the batch it came from, which its retries and resends share. */
interface PlannedRequest {
  batch: Segment[];
  budget: AttemptBudget;
}

/** A problem one segment still has after its last check; the kind picks the error a call without partial results throws. */
interface SegmentProblem {
  kind: "markup" | "glossary" | "blocked";
  correction: TranslationCorrection;
}

export async function translateSegments(options: TranslateSegmentsOptions): Promise<TranslateSegmentsResult> {
  const {
    segments,
    groups,
    documentContext,
    inputTokenBudget,
    maxPromptTokens = DEFAULT_MAX_PROMPT_TOKENS,
    logger,
    sourcePath,
    signal,
    concurrency = 1,
    validator,
    promptInstruction,
    partialResults = false,
    onBatchAttempt,
    ...rest
  } = options;
  const ledger = createAttemptLedger();
  const observeAttempt = ledger.observe(onBatchAttempt);
  const withFindings = (result: TranslateSegmentsResult, findings: TranslationFinding[]): TranslateSegmentsResult =>
    validator === undefined ? result : { ...result, findings };
  const empty = (): TranslateSegmentsResult =>
    withFindings({ translations: new Map(), batchCount: 0, outcomes: new Map(), usage: ledger.usage }, []);

  signal?.throwIfAborted();
  assertUniqueSegmentIds(segments.map((segment) => segment.id));
  if (groups !== undefined) {
    const groupedSegments = groups.flat();
    if (groupedSegments.length !== segments.length || groupedSegments.some((segment, index) => segment !== segments[index])) {
      throw new Error("[polystella] translateSegments grouping invariant violated: flat(groups) must equal segments");
    }
  }
  if (segments.length === 0) return empty();

  const masks = new Map<string, MaskedText>();
  const toSend = (segment: Segment): Segment => {
    const masked = segment.markup === undefined ? null : maskInlineMarkup(segment.text, segment.markup);
    if (masked === null) return segment;
    masks.set(segment.id, masked);
    const { markup: _sentMasked, ...sent } = segment;
    return { ...sent, text: masked.text };
  };
  const groupsToUse = (groups ?? [segments]).map((group) => group.map(toSend));
  const packOptions = {
    ...(inputTokenBudget !== undefined ? { inputTokenBudget } : {}),
    ...(logger !== undefined ? { logger } : {}),
    ...(sourcePath !== undefined ? { sourcePath } : {}),
  };
  const batches = packGroupsIntoBatches(groupsToUse, packOptions);
  if (batches.length === 0) return empty();

  /** Instructions for exactly this request: the markup rule only when it has placeholders, and only its own corrections. */
  const instructionFor = (batch: Segment[], corrections: readonly TranslationCorrection[]): string | undefined => {
    const ids = new Set(batch.map(({ id }) => id));
    return joinInstructions(
      promptInstruction,
      batch.some(({ id }) => masks.has(id)) ? INLINE_MARKUP_PROMPT_RULE : undefined,
      formatCorrections(corrections.filter(({ id }) => ids.has(id))),
    );
  };
  const translations = new Map<string, string>();
  // With partialResults: why each segment of a batch whose provider call still failed has no translation.
  const batchFailures = new Map<string, string>();
  let batchCount = 0;
  const runRequest = async (
    { batch, budget }: PlannedRequest,
    corrections: readonly TranslationCorrection[],
    requestSignal: AbortSignal | undefined,
  ): Promise<void> => {
    requestSignal?.throwIfAborted();
    // A resend split to fit the prompt ceiling can find its batch's budget spent; its segments keep their problems.
    if (budget.used >= budget.total) return;
    batchCount += 1;
    try {
      await translateBatchPerRequest(
        {
          ...rest,
          segments: batch,
          onBatchAttempt: observeAttempt,
          ...(documentContext !== undefined ? { documentContext } : {}),
          ...(requestSignal !== undefined ? { signal: requestSignal } : {}),
        },
        {
          // A smaller request after output exhaustion gets the instructions its own segments need, and its prompt only shrinks.
          instructionFor: (sent) => instructionFor(sent, corrections),
          budget,
          onReply: (reply) => {
            for (const [id, text] of reply) translations.set(id, text);
          },
        },
      );
    } catch (error) {
      if (!partialResults || requestSignal?.aborted === true || isPermanentProviderError(error)) throw error;
      const reason = failureReason(error);
      for (const { id } of batch) if (!translations.has(id)) batchFailures.set(id, reason);
    }
  };
  // Sized from the exact prompt each request sends, so a split half is measured with its own instructions.
  const fitPromptCeiling = (batch: Segment[], corrections: readonly TranslationCorrection[]): Segment[][] => {
    const instruction = instructionFor(batch, corrections);
    const prompt = buildBatchPrompt({ ...rest, segments: batch, documentContext, promptInstruction: instruction });
    const tokens = estimatePromptTokens(prompt);
    if (tokens <= maxPromptTokens) return [batch];
    const [only] = batch;
    if (batch.length === 1 && only !== undefined) throw new PromptTooLargeError(only.id, tokens, maxPromptTokens);
    const middle = Math.ceil(batch.length / 2);
    return [...fitPromptCeiling(batch.slice(0, middle), corrections), ...fitPromptCeiling(batch.slice(middle), corrections)];
  };
  const runRequests = async (requests: PlannedRequest[], corrections: readonly TranslationCorrection[]): Promise<void> => {
    if (concurrency <= 1) {
      for (const request of requests) await runRequest(request, corrections, signal);
      return;
    }
    // The first failure that ends the call cancels batches still in flight instead of paying for answers nobody reads.
    const failed = new AbortController();
    const batchSignal = signal === undefined ? failed.signal : AbortSignal.any([signal, failed.signal]);
    await runWithConcurrency(requests, concurrency, async (request) => {
      try {
        await runRequest(request, corrections, batchSignal);
      } catch (error) {
        if (!failed.signal.aborted) failed.abort(error);
        throw error;
      }
    });
  };

  /** Runs the host validator over `candidates`' translations; corrections quote the model's masked answers. */
  const validate = async (candidates: Segment[], answers: ReadonlyMap<string, string>) => {
    const checked = candidates.flatMap((segment) => {
      const translation = translations.get(segment.id);
      return translation === undefined ? [] : [{ segment, translation }];
    });
    if (validator === undefined || checked.length === 0) return { findings: [], corrections: [] };
    const found = await runTranslationValidator(validator, {
      translations: checked,
      sourceLocale: rest.sourceLocale,
      targetLocale: rest.targetLocale,
      signal,
    });
    const corrections = [...blockingProblems(found)].map(([id, problems]) => ({ id, translation: answers.get(id) ?? "", problems }));
    return { findings: found, corrections };
  };
  // The glossary is checked against the text as sent and answered, before markup is restored.
  const sent = groupsToUse.flat();
  const checkGlossary = (only: readonly Segment[]) =>
    checkGlossaryOutput(rest.glossary, only, translations, {
      sourceLocale: rest.sourceLocale,
      targetLocale: rest.targetLocale,
      matchInflections: rest.matchInflections,
      inflectionRules: rest.inflectionRules,
    });

  const glossaryProblems = new Map<string, GlossaryProblems>();
  const problems = new Map<string, SegmentProblem[]>();
  const findingsById = new Map<string, TranslationFinding[]>();
  let findings: TranslationFinding[] = [];
  let requests = batches
    .flatMap((batch) => fitPromptCeiling(batch, []))
    .map((batch): PlannedRequest => ({ batch, budget: createAttemptBudget(rest.maxRetries) }));
  const budgetOf = new Map(requests.flatMap(({ batch, budget }) => batch.map(({ id }): [string, AttemptBudget] => [id, budget])));
  let corrections: TranslationCorrection[] = [];
  let resent = false;
  // Each pass resends only the segments whose markup or glossary terms came back wrong, or a blocking finding names,
  // with what was wrong, while their batch's budget has a call left. The budget is never reset.
  for (;;) {
    const passIds = new Set(requests.flatMap(({ batch }) => batch.map(({ id }) => id)));
    for (const id of passIds) translations.delete(id);
    await runRequests(requests, corrections);
    const answered = sent.filter(({ id }) => passIds.has(id) && translations.has(id));
    const answeredIds = new Set(answered.map(({ id }) => id));
    const answers = new Map(translations);
    for (const id of answeredIds) {
      glossaryProblems.delete(id);
      problems.delete(id);
    }
    const recheck = checkGlossary(answered);
    for (const [id, found] of recheck) glossaryProblems.set(id, found);
    const rejections = glossaryRejections(recheck, answers);
    const markup = restoreMasked(translations, new Map([...masks].filter(([id]) => answeredIds.has(id))));
    const coreFailed = new Set([...markup, ...rejections].map(({ id }) => id));
    const checked = await validate(
      segments.filter(({ id }) => answeredIds.has(id) && !coreFailed.has(id)),
      answers,
    );
    findings = [...findings.filter(({ id }) => !answeredIds.has(id)), ...checked.findings];
    for (const id of answeredIds) findingsById.delete(id);
    for (const finding of checked.findings) findingsById.set(finding.id, [...(findingsById.get(finding.id) ?? []), finding]);
    const add = (kind: SegmentProblem["kind"], list: TranslationCorrection[]) => {
      for (const correction of list) problems.set(correction.id, [...(problems.get(correction.id) ?? []), { kind, correction }]);
    };
    add("glossary", rejections);
    add("markup", markup);
    add("blocked", checked.corrections);
    corrections = mergeCorrections(rejections, markup, checked.corrections);
    const toResend = sent.filter(({ id }) => {
      const budget = budgetOf.get(id);
      return answeredIds.has(id) && problems.has(id) && budget !== undefined && budget.used < budget.total;
    });
    if (toResend.length === 0) break;
    resent = true;
    const byBudget = new Map<AttemptBudget, Segment[]>();
    for (const segment of toResend) {
      const budget = budgetOf.get(segment.id);
      if (budget !== undefined) byBudget.set(budget, [...(byBudget.get(budget) ?? []), segment]);
    }
    requests = [...byBudget].flatMap(([budget, group]) =>
      packGroupsIntoBatches([group], packOptions)
        .flatMap((batch) => fitPromptCeiling(batch, corrections))
        .map((batch): PlannedRequest => ({ batch, budget })),
    );
  }

  const isAccepted = (id: string) => translations.has(id) && !problems.has(id) && !batchFailures.has(id);
  const kept = new Map([...translations].filter(([id]) => isAccepted(id)));
  if (!partialResults && problems.size > 0) {
    const ofKind = (...kinds: Array<SegmentProblem["kind"]>) =>
      sent.flatMap(({ id }) => (problems.get(id) ?? []).filter(({ kind }) => kinds.includes(kind)).map(({ correction }) => correction));
    // Every segment still failing is listed, so a caller keeping the rest never leaves one out unreported.
    const stillFailed = mergeCorrections(ofKind("markup"), ofKind("glossary"));
    if (ofKind("markup").length > 0) throw new InlineMarkupError(stillFailed, kept);
    if (stillFailed.length > 0) throw new GlossaryMismatchError(stillFailed, kept);
    const blocked = ofKind("blocked");
    const [first] = blocked;
    throw new Error(
      `[polystella] translation validator blocked ${blocked.length} segment(s)${resent ? " after a resend" : ""}${first === undefined ? "" : `, first "${first.id}": ${first.problems.join("; ")}`}`,
    );
  }

  const warnings = new Map(
    [...glossaryProblems].filter(([id, { warn }]) => warn.length > 0 && isAccepted(id)).map(([id, { warn }]) => [id, warn]),
  );
  for (const [id, found] of warnings) {
    logger?.warn(
      `[polystella] ${sourcePath ?? "translation"} → ${rest.targetLocale}: segment "${id}" kept with glossary warnings: ${found.join("; ")}`,
    );
  }
  const outcomes = new Map<string, TranslationOutcome>();
  for (const { id } of segments) {
    const warn = glossaryProblems.get(id)?.warn ?? [];
    const found = findingsById.get(id);
    const details = {
      attempts: ledger.attempts.get(id) ?? 0,
      ...(warn.length > 0 ? { warnings: warn } : {}),
      ...(found === undefined ? {} : { findings: found }),
    };
    const translation = kept.get(id);
    if (translation !== undefined) {
      outcomes.set(id, { status: "translated", translation, modelId: ledger.repliedBy.get(id) ?? rest.translator.modelId, ...details });
      continue;
    }
    const failure = batchFailures.get(id);
    const reasons = [
      ...(problems.get(id) ?? []).flatMap(({ correction }) => correction.problems),
      ...(failure === undefined ? [] : [failure]),
    ];
    const modelId = ledger.lastModel.get(id);
    outcomes.set(id, { status: "failed", reasons, ...(modelId === undefined ? {} : { modelId }), ...details });
  }
  return withFindings(
    { translations: kept, batchCount, outcomes, usage: ledger.usage, ...(warnings.size > 0 ? { warnings } : {}) },
    findings,
  );
}

/** One segment's prompt is over `maxPromptTokens` on its own, so splitting can't help. */
export class PromptTooLargeError extends Error {
  constructor(
    readonly segmentId: string,
    readonly estimatedTokens: number,
    readonly maxPromptTokens: number,
  ) {
    super(
      `[polystella] prompt for segment "${segmentId}" is about ${estimatedTokens} tokens, over maxPromptTokens (${maxPromptTokens}). Shorten the glossary's style rules and notes, the context or the text, or raise maxPromptTokens.`,
    );
    this.name = "PromptTooLargeError";
  }
}

/** A translation lost, duplicated or reordered the placeholders standing for its inline markup, twice. */
export class InlineMarkupError extends Error {
  constructor(
    readonly corrections: readonly TranslationCorrection[],
    /**
     * Every other segment's checked translation, so a caller can keep them and leave the failed segments as they were.
     * Temporary: a later release replaces it with per-message results on the normal result, so don't build long-term code on it.
     */
    readonly translations: ReadonlyMap<string, string> = new Map(),
  ) {
    const [first] = corrections;
    super(
      `[polystella] model changed inline markup in ${corrections.length} segment(s)${first === undefined ? "" : `, first "${first.id}": ${first.problems.join("; ")}`}`,
    );
    this.name = "InlineMarkupError";
  }
}

/**
 * A translation still missed glossary entries whose `warnOnly` is off after being sent back once.
 * It extends `InlineMarkupError` so a caller keeping the passed segments handles both failures with one check.
 */
class GlossaryMismatchError extends InlineMarkupError {
  constructor(corrections: readonly TranslationCorrection[], translations: ReadonlyMap<string, string>) {
    super(corrections, translations);
    const [first] = corrections;
    this.message = `[polystella] translation missed glossary entries in ${corrections.length} segment(s)${first === undefined ? "" : `, first "${first.id}": ${first.problems.join("; ")}`}`;
    this.name = "GlossaryMismatchError";
  }
}

function glossaryRejections(
  problems: ReadonlyMap<string, GlossaryProblems>,
  translations: ReadonlyMap<string, string>,
): TranslationCorrection[] {
  return [...problems]
    .filter(([, { reject }]) => reject.length > 0)
    .map(([id, { reject }]) => ({ id, translation: translations.get(id) ?? "", problems: reject }));
}

/** One correction per segment, with every problem it had. */
function mergeCorrections(...lists: TranslationCorrection[][]): TranslationCorrection[] {
  const byId = new Map<string, TranslationCorrection>();
  for (const correction of lists.flat()) {
    const earlier = byId.get(correction.id);
    byId.set(correction.id, earlier === undefined ? correction : { ...earlier, problems: [...earlier.problems, ...correction.problems] });
  }
  return [...byId.values()];
}

/** Restores markup in place and returns the segments that failed, leaving their masked answers. */
function restoreMasked(translations: Map<string, string>, masks: ReadonlyMap<string, MaskedText>): TranslationCorrection[] {
  const corrections: TranslationCorrection[] = [];
  for (const [id, masked] of masks) {
    const translation = translations.get(id);
    if (translation === undefined) continue;
    const restored = restoreInlineMarkup(translation, masked);
    if (restored.problems === undefined) translations.set(id, restored.text);
    else corrections.push({ id, translation, problems: restored.problems });
  }
  return corrections;
}

function joinInstructions(...parts: Array<string | undefined>): string | undefined {
  const present = parts.filter((part): part is string => part !== undefined && part.length > 0);
  return present.length === 0 ? undefined : present.join("\n\n");
}
