import { describe, expect, it } from "vitest";

import { applicableBySegment } from "../src/applicable-glossary.js";
import { translateCatalogEntries } from "../src/catalog/translate.js";
import {
  buildBatchPrompt,
  buildPrompt,
  EMPTY_GLOSSARY,
  estimatePromptTokens,
  OutputExhaustedError,
  selectApplicableGlossary,
  translateSegments,
  type DoNotTranslateEntry,
  type Glossary,
  type Segment,
} from "../src/index.js";
import { buildScopedPrompt } from "../src/prompt.js";
import { markerReply, prefixReply, promptSegments, scriptedTranslator } from "./fixtures/engine/fakes.js";

const locales = { sourceLocale: "en", targetLocale: "pt-PT" };

const glossary: Glossary = {
  ...EMPTY_GLOSSARY,
  doNotTranslate: ["Ledger"],
  preferredTranslations: { draft: "rascunho" },
  styleRules: [
    { category: "tone", instruction: "Use the informal you." },
    { category: "buttons", instruction: "Use the infinitive.", when: { terms: ["Save"] } },
  ],
};

const save: Segment = { id: "save", text: "Save to the Ledger" };
const discard: Segment = { id: "discard", text: "Discard the draft" };
const close: Segment = { id: "close", text: "Close" };

type Scope = string[] | "all" | { except: string[] };

/** Each glossary line of a system prompt (without its scope) → the ids it is limited to, those it excludes, or "all". */
function glossaryLines(systemPrompt: string): Map<string, Scope> {
  const lines = new Map<string, Scope>();
  const starts = ["TERMS THAT MUST NOT", "PREFERRED TRANSLATIONS", "STYLE RULES"].map((heading) => systemPrompt.indexOf(heading));
  const start = Math.min(...starts.filter((index) => index >= 0));
  const glossaryPart = systemPrompt.slice(start, systemPrompt.indexOf("OUTPUT FORMAT:"));
  for (const line of glossaryPart.split("\n")) {
    const match = /^- (.*?)(?: \[(only|except): (.*)\])?$/.exec(line);
    if (match?.[1] === undefined) continue;
    const ids = match[3] === undefined ? [] : (JSON.parse(`[${match[3]}]`) as string[]);
    lines.set(match[1], match[2] === undefined ? "all" : match[2] === "except" ? { except: ids } : ids);
  }
  return lines;
}

/** Segment id → the glossary lines the prompt applies to it, sorted. */
function linesPerSegment(systemPrompt: string, ids: readonly string[]): Record<string, string[]> {
  const lines = [...glossaryLines(systemPrompt)];
  return Object.fromEntries(
    ids.map((id) => [
      id,
      lines
        .filter(([, scope]) => scope === "all" || (Array.isArray(scope) ? scope.includes(id) : !scope.except.includes(id)))
        .map(([line]) => line)
        .sort(),
    ]),
  );
}

/** A translator that answers every segment with its own text behind "PT:", recording each prompt. */
const echo = (calls: number) => scriptedTranslator(Array.from({ length: calls }, () => prefixReply("PT:")));

describe("selectApplicableGlossary", () => {
  it("picks the entries a message's text uses, the global style rules and the notes", () => {
    const withNotes = { ...glossary, notes: "Keep it short." };
    expect(selectApplicableGlossary(withNotes, [save], locales)).toEqual({
      doNotTranslate: ["Ledger"],
      preferredTranslations: {},
      styleRules: glossary.styleRules,
      notes: "Keep it short.",
    });
    expect(selectApplicableGlossary(withNotes, [close], locales)).toEqual({
      doNotTranslate: [],
      preferredTranslations: {},
      styleRules: [glossary.styleRules[0]],
      notes: "Keep it short.",
    });
  });

  it("does not depend on segment order, unrelated entries or the glossary version", () => {
    const group = [save, discard];
    const selected = selectApplicableGlossary(glossary, group, locales);
    const unrelated: Glossary = {
      ...glossary,
      version: "2026-12-18",
      doNotTranslate: ["Atlas", ...glossary.doNotTranslate],
      preferredTranslations: { invoice: "fatura", ...glossary.preferredTranslations },
      styleRules: [...glossary.styleRules, { category: "numbers", instruction: "Use a comma.", when: { terms: ["percent"] } }],
    };
    expect(selectApplicableGlossary(glossary, [...group].reverse(), locales)).toEqual(selected);
    expect(selectApplicableGlossary(unrelated, group, locales)).toEqual(selected);
  });

  it("changes when a matching entry is added, edited or removed", () => {
    const selected = selectApplicableGlossary(glossary, [save, discard], locales);
    const added = { ...glossary, doNotTranslate: [...glossary.doNotTranslate, "Discard"] };
    const edited = { ...glossary, preferredTranslations: { draft: "esboço" } };
    const removed = { ...glossary, doNotTranslate: [] };
    for (const changed of [added, edited, removed]) {
      expect(selectApplicableGlossary(changed, [save, discard], locales)).not.toEqual(selected);
    }
  });

  it("gives entries in canonical form, sorted, so equal guidance compares equal", () => {
    const spelledOut: Glossary = {
      ...glossary,
      doNotTranslate: [{ term: "Save", warnOnly: false }, "Ledger"],
      preferredTranslations: { to: { translation: "para", ignoreCase: false }, draft: "rascunho" },
    };
    expect(selectApplicableGlossary(spelledOut, [save, discard], locales)).toMatchObject({
      doNotTranslate: ["Ledger", "Save"],
      preferredTranslations: { draft: "rascunho", to: "para" },
    });
  });

  it("orders one term listed with different flags the same whatever the glossary order", () => {
    const flags: DoNotTranslateEntry[] = ["API", { term: "API", ignoreCase: true }, { term: "API", inflections: true }];
    const forward = selectApplicableGlossary({ ...EMPTY_GLOSSARY, doNotTranslate: flags }, [{ text: "The API" }], locales);
    const backward = selectApplicableGlossary({ ...EMPTY_GLOSSARY, doNotTranslate: [...flags].reverse() }, [{ text: "The API" }], locales);
    expect(forward.doNotTranslate).toHaveLength(3);
    expect(backward).toEqual(forward);
  });

  it("never matches a term from a segment's context hint, only from its text or the document context", () => {
    const hinted: Segment = { id: "a", text: "Save", context: "Stores the draft in the Ledger" };
    expect(selectApplicableGlossary(glossary, [hinted], locales)).toMatchObject({ doNotTranslate: [], preferredTranslations: {} });
    expect(selectApplicableGlossary(glossary, [hinted], { ...locales, documentContext: "The Ledger" })).toMatchObject({
      doNotTranslate: ["Ledger"],
    });
  });

  it("anchors a pattern condition to one segment, and a document-context match applies to all", () => {
    const rules: Glossary = {
      ...EMPTY_GLOSSARY,
      styleRules: [
        { category: "start", instruction: "Imperative.", when: { pattern: "^Save" } },
        { category: "end", instruction: "Add a full stop.", when: { pattern: "now$" } },
      ],
    };
    const secondOnly = [{ text: "Close" }, { text: "Save it now" }];
    expect(selectApplicableGlossary(rules, secondOnly, locales).styleRules).toEqual(rules.styleRules);
    expect(selectApplicableGlossary(rules, [{ text: "Close" }, { text: "Later" }], locales).styleRules).toEqual([]);
    expect(selectApplicableGlossary(rules, [{ text: "Close" }], { ...locales, documentContext: "Save now" }).styleRules).toEqual(
      rules.styleRules,
    );

    const segments = [close, { id: "go", text: "Save it now" }];
    const { systemPrompt } = buildBatchPrompt({ ...locales, glossary: rules, segments });
    expect(glossaryLines(systemPrompt)).toEqual(
      new Map<string, Scope>([
        ["[start] Imperative.", ["go"]],
        ["[end] Add a full stop.", ["go"]],
      ]),
    );
  });

  it("gives each unit the same selection when chosen for a whole document at once", () => {
    const anchored: Glossary = {
      ...glossary,
      styleRules: [...glossary.styleRules, { category: "start", instruction: "Keep the verb first.", when: { pattern: "^Discard" } }],
    };
    const units = [[save], [discard, close], [{ id: "x", text: "Nothing to see" }]];
    const options = { ...locales, documentContext: "Draft help" };
    const bySegment = applicableBySegment(anchored, units, options);
    for (const unit of units) {
      for (const { id } of unit) expect(bySegment.get(id), id).toEqual(selectApplicableGlossary(anchored, unit, options));
    }
  });

  it("gives the same selection with case, inflections, loose matching and edge whitespace", () => {
    const flagged: Glossary = {
      ...EMPTY_GLOSSARY,
      doNotTranslate: [
        { term: "İstanbul", ignoreCase: true },
        { term: "Tunnel", inflections: true },
      ],
      preferredTranslations: {
        access: { translation: "acesso", ignoreCase: true },
        policy: { translation: "política", inflections: true },
      },
      styleRules: [{ category: "end", instruction: "Keep the full stop.", when: { pattern: "policies$" } }],
    };
    const units = [
      [{ id: "a", text: "  İSTANBUL tunnels\n" }],
      [
        { id: "b", text: "Tunnels and Accessibility " },
        { id: "c", text: "\tTwo policies" },
      ],
      [{ id: "d", text: "ACCESS rules" }],
    ];
    for (const matchInflections of [false, true]) {
      const options = { sourceLocale: "en", matchInflections };
      const bySegment = applicableBySegment(flagged, units, options);
      expect(bySegment.get("b")?.doNotTranslate).toEqual([{ term: "Tunnel", inflections: true }]);
      expect(Object.keys(bySegment.get("c")?.preferredTranslations ?? {})).toContain("policy");
      expect(bySegment.get("c")?.styleRules).toHaveLength(1);
      for (const unit of units) {
        for (const { id } of unit)
          expect(bySegment.get(id), `${id} ${matchInflections}`).toEqual(selectApplicableGlossary(flagged, unit, options));
      }
    }
  });

  it("finds what the document context uses for every unit, in the same order, alone or for a whole document at once", () => {
    const rich: Glossary = {
      ...EMPTY_GLOSSARY,
      doNotTranslate: [{ term: "Zebra", ignoreCase: true }, "Ledger", { term: "Ledger", inflections: true }, "Atlas", "Atlas"],
      preferredTranslations: { draft: "rascunho", basket: { translation: "cesto", inflections: true }, account: "conta" },
      styleRules: [
        { category: "tone", instruction: "Use the informal you." },
        { category: "terms", instruction: "Name the shop.", when: { terms: ["shop"] } },
        { category: "start", instruction: "Start with a verb.", when: { pattern: "^Save" } },
        { category: "end", instruction: "End with a stop.", when: { pattern: "today$" } },
      ],
      notes: "Keep it short.",
    };
    const units: Segment[][] = [
      [save],
      [discard, { id: "cancel", text: "Cancel" }],
      [close],
      [{ id: "both", text: "Two baskets and an Atlas" }],
    ];
    const notes = [
      "The shop where zebra baskets and Ledgers are paid from an account",
      "Save the draft",
      // Neither anchored pattern meets this one, though both meet it joined to a unit's text or cut in lines.
      "Now Save it, today or later",
      "An Atlas and a Ledger, today",
      " \n",
      undefined,
    ];
    for (const documentContext of notes) {
      const bySegment = applicableBySegment(rich, units, { ...locales, documentContext });
      for (const unit of units) {
        const beside = documentContext === undefined ? unit : [...unit, { text: documentContext }];
        const expected = JSON.stringify(selectApplicableGlossary(rich, beside, locales));
        expect(JSON.stringify(selectApplicableGlossary(rich, unit, { ...locales, documentContext }))).toBe(expected);
        for (const { id } of unit) expect(JSON.stringify(bySegment.get(id)), `${id}: ${documentContext}`).toBe(expected);
      }
    }
    const [first] = notes;
    expect(applicableBySegment(rich, units, { ...locales, documentContext: first }).get("close")).toEqual({
      doNotTranslate: [
        { term: "Ledger", inflections: true },
        { term: "Zebra", ignoreCase: true },
      ],
      preferredTranslations: { account: "conta", basket: { translation: "cesto", inflections: true } },
      styleRules: rich.styleRules.slice(0, 2),
      notes: "Keep it short.",
    });
  });

  it("treats source terms named like object properties or numbers as ordinary ones, with and without a note", () => {
    const odd: Glossary = {
      ...EMPTY_GLOSSARY,
      preferredTranslations: Object.fromEntries(
        ["constructor", "__proto__", "toString", "10", "2"].map((source) => [source, `t-${source}`]),
      ),
    };
    const units: Segment[][] = [
      [{ id: "a", text: "The constructor and 10 items" }],
      [{ id: "b", text: "A __proto__ then toString" }],
      [{ id: "c", text: "Nothing here" }],
    ];
    for (const documentContext of [undefined, " ", "Pick 2 or the constructor"]) {
      const bySegment = applicableBySegment(odd, units, { ...locales, documentContext });
      for (const unit of units) {
        const beside = documentContext?.trim() ? [...unit, { text: documentContext }] : unit;
        const expected = JSON.stringify(selectApplicableGlossary(odd, beside, locales));
        for (const { id } of unit) expect(JSON.stringify(bySegment.get(id)), `${id}: ${documentContext}`).toBe(expected);
      }
    }
    expect(Object.keys(applicableBySegment(odd, units, locales).get("b")?.preferredTranslations ?? {})).toEqual(["__proto__", "toString"]);
  });

  it("matches a term within one segment, never across two", () => {
    const split = [{ text: "Open the" }, { text: "Ledger app" }];
    const phrase = { ...EMPTY_GLOSSARY, doNotTranslate: ["the Ledger"] };
    expect(selectApplicableGlossary(phrase, split, locales).doNotTranslate).toEqual([]);
  });
});

describe("glossary guidance per message in a batch", () => {
  it("shows an entry only for the siblings that use it and keeps global rules global", () => {
    const { systemPrompt } = buildBatchPrompt({ ...locales, glossary, segments: [save, discard, close] });
    expect(glossaryLines(systemPrompt)).toEqual(
      new Map<string, Scope>([
        ["Ledger", ["save"]],
        ["draft -> rascunho", ["discard"]],
        ["[tone] Use the informal you.", "all"],
        ["[buttons] Use the infinitive.", ["save"]],
      ]),
    );
    expect(systemPrompt).toContain("applies only to the segments with those ids, and one marked [except: …] to every segment but those.");
  });

  it("names the segments an entry skips when most of the request uses it", () => {
    const saveDraft: Segment = { id: "save-draft", text: "Save the draft to the Ledger" };
    const { systemPrompt } = buildBatchPrompt({ ...locales, glossary, segments: [save, saveDraft, close] });
    expect(glossaryLines(systemPrompt).get("Ledger")).toEqual({ except: ["close"] });
    expect(glossaryLines(systemPrompt).get("draft -> rascunho")).toEqual(["save-draft"]);
  });

  it("lists a do-not-translate term once when only one of its two spellings matches", () => {
    const twice = { ...EMPTY_GLOSSARY, doNotTranslate: ["API", { term: "API", ignoreCase: true }] };
    const { systemPrompt } = buildBatchPrompt({ ...locales, glossary: twice, segments: [{ id: "a", text: "Call the api" }, close] });
    expect(systemPrompt.match(/^- API/gm)).toEqual(["- API"]);
  });

  it("never matches a term from a segment's section headings", () => {
    const inSection: Segment = { id: "a", text: "Close", headingPath: ["Ledger", "Drafts"] };
    expect(selectApplicableGlossary(glossary, [inSection], locales)).toMatchObject({ doNotTranslate: [], preferredTranslations: {} });
  });

  it("adds no scope when every segment in the request uses an entry", () => {
    const { systemPrompt } = buildBatchPrompt({ ...locales, glossary, segments: [save] });
    expect(systemPrompt).toContain("- Ledger\n");
    expect(systemPrompt).not.toContain("[only:");
  });

  it("gives each message the same guidance whatever the batch order", () => {
    const ids = [save.id, discard.id, close.id];
    const forward = buildBatchPrompt({ ...locales, glossary, segments: [save, discard, close] });
    const backward = buildBatchPrompt({ ...locales, glossary, segments: [close, discard, save] });
    expect(linesPerSegment(backward.systemPrompt, ids)).toEqual(linesPerSegment(forward.systemPrompt, ids));
  });

  it("scopes an inflected or case-insensitive entry to the segments that use it and keeps its marks", () => {
    const flagged: Glossary = {
      ...EMPTY_GLOSSARY,
      preferredTranslations: { draft: { translation: "rascunho", inflections: true, ignoreCase: true } },
    };
    const drafts: Segment = { id: "plural", text: "Two DRAFTS saved" };
    const { systemPrompt } = buildBatchPrompt({ ...locales, glossary: flagged, segments: [drafts, close], matchInflections: true });
    expect(glossaryLines(systemPrompt)).toEqual(new Map<string, Scope>([["draft -> rascunho (ignore case, inflect)", ["plural"]]]));
    expect(glossaryLines(buildBatchPrompt({ ...locales, glossary: flagged, segments: [close] }).systemPrompt).size).toBe(0);
  });

  it("lists ids in the order the request sends them when groups that share a selection are mixed", () => {
    const text = (id: string, words: string): Segment => ({ id, text: words });
    const segments = [
      text("a1", "Draft"),
      text("b1", "Ledger draft"),
      text("a2", "draft"),
      text("none", "x"),
      text("b2", "y"),
      text("c", "z"),
    ];
    const [a1, b1, a2, none, b2, c] = segments as [Segment, Segment, Segment, Segment, Segment, Segment];
    const applicable = applicableBySegment(glossary, [[b1, b2], [a1, a2], [none], [c]], locales);
    applicable.delete("c");
    const shown = (sent: Segment[]) => {
      const { systemPrompt } = buildScopedPrompt({ ...locales, segments: sent, glossary }, applicable);
      return systemPrompt.split("\n").filter((line) => line.startsWith("- "));
    };
    expect(shown(segments)).toEqual([
      '- Ledger [only: "b1", "b2"]',
      '- draft -> rascunho [except: "none", "c"]',
      '- [tone] Use the informal you. [except: "c"]',
    ]);
    expect(shown([b2, a1, none, b1, c, text("d", "z"), text("e", "z"), text("f", "z")])).toEqual([
      '- Ledger [only: "b2", "b1"]',
      '- draft -> rascunho [only: "b2", "a1", "b1"]',
      '- [tone] Use the informal you. [only: "b2", "a1", "none", "b1"]',
    ]);
  });

  it("emits a segment id with quotes and brackets as one JSON string in the scope", () => {
    const odd: Segment = { id: 'q"]x', text: save.text };
    const { systemPrompt } = buildBatchPrompt({ ...locales, glossary, segments: [odd, close] });
    expect(systemPrompt).toContain('- Ledger [only: "q\\"]x"]\n');
    expect(glossaryLines(systemPrompt).get("Ledger")).toEqual(['q"]x']);
  });

  it("never scopes the public buildPrompt, which sends the whole glossary to every segment", () => {
    const { systemPrompt } = buildPrompt({ ...locales, glossary, segments: [save, discard, close] });
    expect(systemPrompt).not.toContain("[only:");
    expect(glossaryLines(systemPrompt)).toEqual(
      new Map<string, Scope>([
        ["Ledger", "all"],
        ["draft -> rascunho", "all"],
        ["[tone] Use the informal you.", "all"],
        ["[buttons] Use the infinitive.", "all"],
      ]),
    );
  });

  it("applies document-context terms to every segment", () => {
    const { systemPrompt } = buildBatchPrompt({ ...locales, glossary, segments: [save, close], documentContext: "Saving a draft" });
    expect(glossaryLines(systemPrompt).get("draft -> rascunho")).toBe("all");
  });

  it("counts each entry sent once in the stats", () => {
    const { glossaryStats } = buildBatchPrompt({ ...locales, glossary, segments: [save, discard, close] });
    expect(glossaryStats).toMatchObject({ totalTerms: 2, sentTerms: 2, totalRules: 2, sentRules: 2 });
  });
});

describe("translateSegments chooses guidance per group", () => {
  const heading: Segment = { id: "h", text: "Ledger basics" };
  const first: Segment = { id: "p1", text: "This paragraph explains how entries are recorded every day." };
  const second: Segment = { id: "p2", text: "This paragraph explains how entries are reviewed every week." };

  it("keeps a group's guidance in every request when the token budget splits it", async () => {
    const grouped = echo(3);
    const result = await translateSegments({
      ...locales,
      glossary,
      translator: grouped,
      segments: [heading, first, second],
      groups: [[heading, first, second]],
      inputTokenBudget: 20,
    });
    expect(result.batchCount).toBeGreaterThan(1);
    for (const { systemPrompt } of grouped.calls) expect(glossaryLines(systemPrompt).get("Ledger")).toBe("all");

    const alone = echo(3);
    await translateSegments({ ...locales, glossary, translator: alone, segments: [heading, first, second], inputTokenBudget: 20 });
    expect(alone.calls.slice(1).map(({ systemPrompt }) => glossaryLines(systemPrompt).has("Ledger"))).toEqual(
      alone.calls.slice(1).map(() => false),
    );
  });

  it("keeps a group's guidance in both halves when the model runs out of output tokens", async () => {
    const translator = scriptedTranslator([new OutputExhaustedError({ modelId: "test" }), prefixReply("PT:"), prefixReply("PT:")]);
    const result = await translateSegments({
      ...locales,
      glossary,
      translator,
      segments: [heading, first, second],
      groups: [[heading, first, second]],
      maxRetries: 2,
    });
    expect(result.translations.size).toBe(3);
    expect(translator.calls.map(({ userPrompt }) => promptSegments(userPrompt).map(({ id }) => id))).toEqual([
      ["h", "p1", "p2"],
      ["h", "p1"],
      ["p2"],
    ]);
    for (const { systemPrompt } of translator.calls) expect(glossaryLines(systemPrompt).get("Ledger")).toBe("all");
  });

  it("resends one paragraph with its group's guidance and none of the other groups'", async () => {
    const answer = ({ userPrompt }: { userPrompt: string }) =>
      markerReply(promptSegments(userPrompt).map(({ id, text }) => [id, `PT:${text.replace("draft", "rascunho")}`]));
    const translator = scriptedTranslator([answer, answer]);
    let checks = 0;
    const result = await translateSegments({
      ...locales,
      glossary,
      translator,
      segments: [heading, first, second, discard],
      groups: [[heading, first, second], [discard]],
      maxRetries: 1,
      validator: () => (checks++ === 0 ? [{ id: "p2", severity: "blocking" as const, message: "Too long." }] : []),
    });
    expect(result.translations.get("p2")).toBe(`PT:${second.text}`);
    expect(promptSegments(translator.calls[1]?.userPrompt ?? "").map(({ id }) => id)).toEqual(["p2"]);
    // "Ledger" comes from the heading, so it still guides p2; "draft" belongs to the other group and is left out.
    expect(glossaryLines(translator.calls[1]?.systemPrompt ?? "")).toEqual(
      new Map<string, Scope>([
        ["Ledger", "all"],
        ["[tone] Use the informal you.", "all"],
      ]),
    );
  });

  it("keeps a group's guidance in both halves when the prompt ceiling splits it", async () => {
    // The group's prompt: what it uses, sent to all three without scopes.
    const groupGlossary = {
      ...EMPTY_GLOSSARY,
      doNotTranslate: ["Ledger"],
      styleRules: [{ category: "tone", instruction: "Use the informal you." }],
    };
    const whole = buildPrompt({ ...locales, glossary: groupGlossary, segments: [heading, first, second] });
    const translator = echo(2);
    const result = await translateSegments({
      ...locales,
      glossary,
      translator,
      segments: [heading, first, second],
      groups: [[heading, first, second]],
      maxPromptTokens: estimatePromptTokens(whole) - 1,
    });
    expect(result.batchCount).toBe(2);
    expect(translator.calls.map(({ userPrompt }) => promptSegments(userPrompt).map(({ id }) => id))).toEqual([["h", "p1"], ["p2"]]);
    for (const { systemPrompt } of translator.calls) expect(glossaryLines(systemPrompt).get("Ledger")).toBe("all");
  });

  it("still checks each segment against its own text and resends only the one that missed", async () => {
    const translator = scriptedTranslator([
      markerReply([
        ["save", "Guardar no livro"],
        ["discard", "Descartar o rascunho"],
      ]),
      markerReply([["save", "Guardar no Ledger"]]),
    ]);
    const result = await translateSegments({ ...locales, maxRetries: 1, glossary, translator, segments: [save, discard] });
    expect(result.translations.get("save")).toBe("Guardar no Ledger");
    expect(promptSegments(translator.calls[1]?.userPrompt ?? "").map(({ id }) => id)).toEqual(["save"]);
    expect(glossaryLines(translator.calls[1]?.systemPrompt ?? "")).toEqual(
      new Map<string, Scope>([
        ["Ledger", "all"],
        ["[tone] Use the informal you.", "all"],
        ["[buttons] Use the infinitive.", "all"],
      ]),
    );
  });

  it("scopes each batch's prompt by its own group when batches run concurrently", async () => {
    // Uses the preferred rendering, so the output check passes and nothing is resent.
    const answerWithGlossary = ({ userPrompt }: { userPrompt: string }) =>
      markerReply(promptSegments(userPrompt).map(({ id, text }) => [id, text.replace("draft", "rascunho")]));
    const translator = scriptedTranslator([answerWithGlossary, answerWithGlossary]);
    const result = await translateSegments({
      ...locales,
      glossary,
      translator,
      segments: [save, discard, close],
      groups: [[save, discard], [close]],
      inputTokenBudget: 20,
      concurrency: 2,
    });
    expect(result.batchCount).toBe(2);
    const perBatch = translator.calls.map(
      ({ systemPrompt, userPrompt }) =>
        [
          promptSegments(userPrompt)
            .map(({ id }) => id)
            .join(","),
          glossaryLines(systemPrompt),
        ] as const,
    );
    expect(new Map(perBatch)).toEqual(
      new Map([
        [
          "save,discard",
          new Map<string, Scope>([
            ["Ledger", "all"],
            ["draft -> rascunho", "all"],
            ["[tone] Use the informal you.", "all"],
            ["[buttons] Use the infinitive.", "all"],
          ]),
        ],
        ["close", new Map<string, Scope>([["[tone] Use the informal you.", "all"]])],
      ]),
    );
  });

  it("rejects with the abort reason when the signal fires during the first batch", async () => {
    const controller = new AbortController();
    const translator = scriptedTranslator([
      (call) => {
        controller.abort(new Error("cancelled mid-run"));
        return prefixReply("")(call);
      },
      prefixReply(""),
    ]);
    await expect(
      translateSegments({
        ...locales,
        glossary,
        translator,
        segments: [save, discard],
        groups: [[save], [discard]],
        inputTokenBudget: 20,
        signal: controller.signal,
      }),
    ).rejects.toThrow("cancelled mid-run");
    expect(translator.calls).toHaveLength(1);
  });

  it("selects from the masked text, so a term only inside a link URL guides nothing, on resend too", async () => {
    const urlOnly: Segment = { id: "url", text: "See [the docs](https://Ledger.example/x)", markup: "markdown" };
    const visible: Segment = { id: "shown", text: "See the [Ledger](https://example.com)", markup: "markdown" };
    // Both answers drop their placeholders, so both are resent.
    const translator = scriptedTranslator([
      markerReply([
        ["url", "Ver a documentação"],
        ["shown", "Ver o Ledger"],
      ]),
      prefixReply(""),
    ]);
    await translateSegments({ ...locales, maxRetries: 1, glossary, translator, segments: [urlOnly, visible] });
    const [first, resend] = translator.calls;
    expect(glossaryLines(first?.systemPrompt ?? "").get("Ledger")).toEqual(["shown"]);
    expect(promptSegments(resend?.userPrompt ?? "").map(({ id }) => id)).toEqual(["url", "shown"]);
    expect(glossaryLines(resend?.systemPrompt ?? "").get("Ledger")).toEqual(["shown"]);
  });

  it("stops before any request when the signal is already aborted", async () => {
    const translator = echo(1);
    await expect(
      translateSegments({ ...locales, glossary, translator, segments: [save, discard], signal: AbortSignal.abort(new Error("cancelled")) }),
    ).rejects.toThrow("cancelled");
    expect(translator.calls).toHaveLength(0);
  });
});

describe("catalog translation chooses guidance per message", () => {
  const entries = [
    { key: "editor.save", source: save.text },
    { key: "list.discard", source: discard.text },
    { key: "dialog.close", source: close.text },
  ];
  const answer = (text: string) =>
    text.includes("draft") ? "Descartar o rascunho" : text.includes("Ledger") ? "Guardar no Ledger" : "Fechar";

  /** Catalog key → the glossary lines its message got, whatever internal id it was sent under. */
  async function linesPerKey(order: typeof entries): Promise<Record<string, string[]>> {
    const translator = scriptedTranslator([
      ({ userPrompt }) => markerReply(promptSegments(userPrompt).map(({ id, text }) => [id, answer(text)])),
    ]);
    await translateCatalogEntries({ ...locales, glossary, translator, entries: order });
    const call = translator.calls[0];
    if (call === undefined) throw new Error("no request");
    const sent = promptSegments(call.userPrompt);
    const perId = linesPerSegment(
      call.systemPrompt,
      sent.map(({ id }) => id),
    );
    const keyOf = (text: string) => order.find(({ source }) => source === text)?.key ?? "";
    return Object.fromEntries(sent.map(({ id, text }) => [keyOf(text), perId[id] ?? []]));
  }

  it("gives each key the same guidance whatever its position in the catalog", async () => {
    const forward = await linesPerKey(entries);
    expect(forward["dialog.close"]).not.toContain("Ledger");
    expect(forward["editor.save"]).toContain("Ledger");
    expect(await linesPerKey([...entries].reverse())).toEqual(forward);
  });

  it("keeps a message's selection when only it is retried for a glossary miss", async () => {
    const translator = scriptedTranslator([
      ({ userPrompt }) =>
        markerReply(promptSegments(userPrompt).map(({ id, text }) => [id, text.includes("Ledger") ? "Guardar no livro" : answer(text)])),
      ({ userPrompt }) => markerReply(promptSegments(userPrompt).map(({ id }) => [id, "Guardar no Ledger"])),
    ]);
    await translateCatalogEntries({ ...locales, glossary, translator, entries, maxRetries: 1 });
    const [first, retry] = translator.calls;
    if (first === undefined || retry === undefined) throw new Error("expected a retry");
    const retried = promptSegments(retry.userPrompt);
    expect(retried.map(({ text }) => text)).toEqual([save.text]);
    const id = retried[0]?.id ?? "";
    const firstIds = promptSegments(first.userPrompt).map((segment) => segment.id);
    const before = linesPerSegment(first.systemPrompt, firstIds)[id];
    expect(before).toContain("Ledger");
    expect(linesPerSegment(retry.systemPrompt, [id])[id]).toEqual(before);
  });
});
