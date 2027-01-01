import { describe, expect, it } from "vitest";

import {
  CheckpointError,
  EMPTY_GLOSSARY,
  OutputExhaustedError,
  translateSegments,
  type Glossary,
  type Segment,
  type TranslateSegmentsOptions,
  type TranslationCheckpoint,
  type Translator,
} from "../src/index.js";
import { markerReply, promptSegments } from "./fixtures/engine/fakes.js";

const RENDERINGS: Record<string, string> = { widget: "peca", gadget: "aparelho", gizmo: "coisa", valve: "valvula" };
const glossary: Glossary = {
  ...EMPTY_GLOSSARY,
  doNotTranslate: ["Workers"],
  preferredTranslations: RENDERINGS,
  styleRules: [
    { category: "tone", instruction: "Be brief", when: { pattern: "gadget" } },
    { category: "questions", instruction: "Answer nothing", when: { pattern: "\\?$" } },
    { category: "notes", instruction: "Keep it formal", when: { pattern: "^Note" } },
    // Matches only an address that the model can see.
    { category: "links", instruction: "Say where a link goes", when: { pattern: "example\\.com" } },
  ],
};
const common = { glossary, sourceLocale: "en", targetLocale: "pt-PT", partialResults: true, maxRetries: 4 };

type Options = Omit<TranslateSegmentsOptions, keyof typeof common | "translator"> & Partial<typeof common>;

interface Request {
  ids: string[];
  systemPrompt: string;
  userPrompt: string;
}
/** What the fake model gets wrong. It answers from the request alone, so the same request always gets the same answer. */
interface Faults {
  /** Segments answered wrong until a correction names them, or always. */
  broken?: ReadonlyMap<string, "once" | "always">;
  /** The most segments one answer has room for. */
  fits?: number;
}

function fakeModel(sent: Request[], { broken, fits = Infinity }: Faults = {}): Translator {
  return {
    modelId: "fake/model",
    async translate(systemPrompt, userPrompt) {
      const asked = promptSegments(userPrompt);
      sent.push({ ids: asked.map(({ id }) => id), systemPrompt, userPrompt });
      if (asked.length > fits) throw new OutputExhaustedError({ modelId: "fake/model", maxTokens: 10 });
      return markerReply(
        asked.map(({ id, text }) => {
          const fault = broken?.get(id);
          const wrong = fault === "always" || (fault === "once" && !systemPrompt.includes(`- Segment ${id}\n`));
          const answer = wrong
            ? text.replace(/\{\{ps_\d+\}\}/, "")
            : text.replace(/widget|gadget|gizmo|valve/g, (term) => RENDERINGS[term] ?? term);
          return [id, `PT ${answer}`];
        }),
      );
    },
  };
}

async function run(options: Options, faults?: Faults) {
  const sent: Request[] = [];
  const result = await translateSegments({ ...common, ...options, translator: fakeModel(sent, faults) });
  return { sent, result };
}

/** Mulberry32, so a failing seed can be run again. */
function random(seed: number) {
  let state = seed;
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const below = (limit: number): number => Math.floor(next() * limit);
  return { below, chance: (share: number) => next() < share, pick: <T>(list: readonly T[]): T => list[below(list.length)]! };
}

const FILLER = ["the", "garden", "gate", "opens", "slowly", "from", "inside", "every", "morning", "river"];
const TERMS = ["widget", "gadget", "gizmo", "valve", "Workers"];
const INLINE = {
  markdown: [
    "[the page](https://example.com/gizmo)",
    "[the gadget](https://example.com/page)",
    "`valve`",
    "**widget**",
    "[more](https://example.com/widget)",
  ],
  html: ['<a href="https://example.com/valve">the page</a>', "<b>gizmo</b>", '<span title="gadget">here</span>'],
};

interface Document {
  sections: Segment[][];
  segments: Segment[];
  inputTokenBudget: number;
  options: Pick<TranslateSegmentsOptions, "documentContext" | "matchInflections">;
  random: ReturnType<typeof random>;
}

function documentFrom(seed: number): Document {
  const dice = random(seed);
  const text = (markup: Segment["markup"]): string => {
    const words = Array.from({ length: 3 + dice.below(8) }, () => (dice.chance(0.05) ? dice.pick(TERMS) : dice.pick(FILLER)));
    if (markup !== undefined && dice.chance(0.3)) words.splice(dice.below(words.length), 0, dice.pick(INLINE[markup]));
    return `${dice.chance(0.1) ? "Note " : ""}${words.join(" ")}${dice.chance(0.15) ? "?" : "."}`;
  };
  const sections = Array.from({ length: 2 + dice.below(5) }, (_section, s) => {
    const length = dice.chance(0.35) ? 6 + dice.below(8) : 1 + dice.below(3);
    const heading = `Part ${s} ${dice.chance(0.2) ? dice.pick(TERMS) : "of it"}`;
    const hasHeading = dice.chance(0.7);
    return Array.from({ length }, (_segment, index): Segment => {
      const markup = dice.pick(["markdown", "markdown", "html", undefined] as const);
      return {
        id: `s${s}.${index}`,
        text: index === 0 && hasHeading ? heading : text(markup),
        ...(markup === undefined ? {} : { markup }),
        ...(hasHeading ? { headingPath: ["Guide", heading] } : {}),
        ...(dice.chance(0.08) ? { context: "A label on a button" } : {}),
      };
    });
  });
  return {
    sections,
    segments: sections.flat(),
    inputTokenBudget: 30 + dice.below(70),
    options: {
      ...(dice.chance(0.2) ? { documentContext: "The valve handbook" } : {}),
      ...(dice.chance(0.2) ? { matchInflections: true } : {}),
    },
    random: dice,
  };
}

const wholeCall = ({ segments, sections, inputTokenBudget, options }: Document): Options => ({
  ...options,
  segments,
  groups: sections,
  inputTokenBudget,
});

/** One batch with the whole sections it touches, as a job would load them from storage: copies, not the same objects. */
function batchCall({ segments, sections, options }: Document, { ids }: Pick<Request, "ids">) {
  const wanted = new Set(ids);
  return {
    ...options,
    ...structuredClone({
      segments: segments.filter(({ id }) => wanted.has(id)),
      glossaryContext: sections.filter((section) => section.some(({ id }) => wanted.has(id))),
    }),
    inputTokenBudget: Infinity,
  };
}

const sectionOf = (id: string) => id.split(".")[0];
const requestsFor = (requests: Request[], batch: Request) => requests.filter(({ ids }) => ids.every((id) => batch.ids.includes(id)));

/** Wrong answers and little room in an answer. */
function faultsFor({ segments, random: dice }: Document) {
  const broken = new Map(
    segments.flatMap(({ id }): Array<[string, "once" | "always"]> =>
      dice.chance(0.3) ? [[id, dice.chance(0.2) ? "always" : "once"]] : [],
    ),
  );
  return { broken, fits: 1 + dice.below(4) };
}

/** For some seeds, a prompt ceiling a little under the largest prompt, so that a batch is split for it. */
async function troubles(document: Document) {
  const faults = faultsFor(document);
  if (!document.random.chance(0.4)) return { faults, limits: {} };
  const { sent } = await run(wholeCall(document));
  const largest = Math.max(...sent.map(({ systemPrompt, userPrompt }) => Math.ceil((systemPrompt.length + userPrompt.length) / 4)));
  return { faults, limits: { maxPromptTokens: largest - 1 - document.random.below(30) } };
}

const SEEDS = Array.from({ length: 60 }, (_value, index) => index + 1);

describe("random documents: a batch sent alone with its sections", () => {
  it("makes the request that one call for the whole document makes", async () => {
    let splitSections = 0;
    let sharedBatches = 0;
    let neededTheOption = 0;
    for (const seed of SEEDS) {
      const document = documentFrom(seed);
      const whole = await run(wholeCall(document));
      expect(whole.sent.flatMap(({ ids }) => ids)).toEqual(document.segments.map(({ id }) => id));
      const translations = new Map<string, string>();
      for (const batch of whole.sent) {
        const call = batchCall(document, batch);
        const alone = await run(call);
        expect(alone.sent, `seed ${seed}, batch of ${batch.ids.join()}`).toEqual([batch]);
        for (const [id, text] of alone.result.translations) translations.set(id, text);
        const { glossaryContext: _left, ...without } = call;
        if ((await run(without)).sent[0]?.systemPrompt !== batch.systemPrompt) neededTheOption += 1;
        if (new Set(batch.ids.map(sectionOf)).size > 1) sharedBatches += 1;
      }
      expect(translations, `seed ${seed}`).toEqual(whole.result.translations);
      splitSections += document.sections.filter(
        (section) => whole.sent.filter(({ ids }) => section.some(({ id }) => ids.includes(id))).length > 1,
      ).length;
    }
    // The documents do hit the cases the option is for.
    expect(splitSections).toBeGreaterThan(20);
    expect(sharedBatches).toBeGreaterThan(20);
    expect(neededTheOption).toBeGreaterThan(20);
  });

  it("makes the same corrections and smaller requests, in the same order", async () => {
    let corrections = 0;
    let exhausted = 0;
    let underCeiling = 0;
    for (const seed of SEEDS) {
      const document = documentFrom(seed);
      const { faults, limits } = await troubles(document);
      // Without faults, each request is one batch.
      const batches = (await run({ ...wholeCall(document), ...limits })).sent;
      const whole = await run({ ...wholeCall(document), ...limits }, faults);
      let compared = 0;
      for (const batch of batches) {
        const alone = await run({ ...batchCall(document, batch), ...limits }, faults);
        expect(alone.sent, `seed ${seed}, batch of ${batch.ids.join()}`).toEqual(requestsFor(whole.sent, batch));
        for (const id of batch.ids) {
          expect(alone.result.outcomes?.get(id), `seed ${seed}, ${id}`).toEqual(whole.result.outcomes?.get(id));
        }
        compared += alone.sent.length;
      }
      expect(compared, `seed ${seed}`).toBe(whole.sent.length);
      corrections += whole.sent.filter(({ systemPrompt }) => systemPrompt.includes("CORRECTIONS (")).length;
      exhausted += whole.sent.filter(({ ids }) => ids.length > faults.fits).length;
      if (limits.maxPromptTokens !== undefined && batches.length > (await run(wholeCall(document))).sent.length) underCeiling += 1;
    }
    expect(corrections).toBeGreaterThan(20);
    expect(exhausted).toBeGreaterThan(20);
    expect(underCeiling).toBeGreaterThan(3);
  });
});

const STOP = new Error("stop here");

/** One process: goes on from `from` and stops at its save number `stopAt`, or runs to the end. */
async function until(stopAt: number, from: TranslationCheckpoint | undefined, sent: Request[], options: Options, faults?: Faults) {
  let last = from;
  let saves = 0;
  try {
    const result = await translateSegments({
      ...common,
      ...options,
      translator: fakeModel(sent, faults),
      continueFrom: from,
      onCheckpoint: (checkpoint) => {
        saves += 1;
        // Stopped before a call, the caller keeps its earlier save, so that call doesn't look lost.
        if (saves !== stopAt || checkpoint.unanswered === undefined) {
          last = JSON.parse(JSON.stringify(checkpoint)) as TranslationCheckpoint;
        }
        if (saves === stopAt) throw STOP;
      },
    });
    return { result, last, saves };
  } catch (error) {
    if (error !== STOP) throw error;
    return { result: undefined, last, saves };
  }
}

describe("random documents: a batch stopped after each save and continued", () => {
  it("keeps the requests of one call for the whole document", async () => {
    let resumed = 0;
    for (const seed of SEEDS.slice(0, 15)) {
      const document = documentFrom(seed);
      const { faults, limits } = await troubles(document);
      const batches = (await run({ ...wholeCall(document), ...limits })).sent;
      const whole = await run({ ...wholeCall(document), ...limits }, faults);
      for (const batch of batches) {
        const call = () => ({ ...batchCall(document, batch), ...limits });
        const expected = requestsFor(whole.sent, batch);
        const uninterrupted: Request[] = [];
        const { result, saves } = await until(Infinity, undefined, uninterrupted, call(), faults);
        expect(uninterrupted).toEqual(expected);

        for (let stopAt = 1; stopAt <= saves; stopAt++) {
          const sent: Request[] = [];
          const first = await until(stopAt, undefined, sent, call(), faults);
          const second = await until(Infinity, first.last, sent, call(), faults);
          expect(sent, `seed ${seed}, stopped at save ${stopAt}`).toEqual(expected);
          expect(second.result?.translations).toEqual(result?.translations);
          resumed += 1;
        }

        const sent: Request[] = [];
        let next: Awaited<ReturnType<typeof until>> | undefined;
        for (let turn = 0; turn <= expected.length && next?.result === undefined; turn++) {
          next = await until(2, next?.last, sent, call(), faults);
        }
        expect(sent, `seed ${seed}, stopped after every answer`).toEqual(expected);
        expect(next?.result?.outcomes).toEqual(result?.outcomes);
      }
    }
    expect(resumed).toBeGreaterThan(100);
  });
});

const first: Segment = { id: "a", text: "The widget opens the gate." };
const second: Segment = { id: "b", text: "The river is slow." };
const later: Segment = { id: "c", text: "The gizmo is inside." };

describe("checkpoints and glossaryContext", () => {
  const segments = [first, second];
  /** Room for one segment per answer: three calls, of which the first is saved here. */
  const stoppedAfterOne = async (glossaryContext: Segment[][] | undefined) => {
    const sent: Request[] = [];
    const { last } = await until(2, undefined, sent, { segments, glossaryContext }, { fits: 1 });
    expect(sent).toHaveLength(1);
    expect(last?.calls).toHaveLength(1);
    return { sent, last };
  };
  const goOn = (from: TranslationCheckpoint | undefined, sent: Request[], glossaryContext: Segment[][] | undefined) =>
    until(Infinity, from, sent, { segments, glossaryContext }, { fits: 1 });

  it.each<[string, Segment[][]]>([
    ["the segments as one section", [segments]],
    ["a section for each segment", [[first], [second]]],
    ["a longer section", [[first, second, later]]],
  ])("one made without the option is refused with %s, and goes on without it", async (_name, glossaryContext) => {
    const { sent, last } = await stoppedAfterOne(undefined);
    await expect(goOn(last, sent, glossaryContext)).rejects.toThrow(CheckpointError);
    expect(sent).toHaveLength(1);
    const { result } = await goOn(last, sent, undefined);
    expect(sent).toHaveLength(3);
    expect(result?.translations.size).toBe(2);
  });

  it.each<[string, Segment[][]]>([
    ["a moved boundary", [[first], [second, later]]],
    ["a joined section", [[first, second, later]]],
    ["one section more", [[first, second], [later], [{ id: "d", text: "A valve." }]]],
    ["a section left out", [[first, second]]],
    ["another text in a section that isn't sent", [[first, second], [{ ...later, text: "The valve is inside." }]]],
    ["another id in a section that isn't sent", [[first, second], [{ ...later, id: "z" }]]],
  ])("refuses %s before any provider call", async (_name, others) => {
    const sections = [[first, second], [later]];
    const { sent, last } = await stoppedAfterOne(sections);
    await expect(goOn(last, sent, others)).rejects.toThrow(CheckpointError);
    expect(sent).toHaveLength(1);
    await goOn(last, sent, structuredClone(sections));
    expect(sent).toHaveLength(3);
  });
});

describe("a segment that is in no section", () => {
  const segments = [first, second, later];
  const cases: Array<[string, Options]> = [
    ["the last one is missing", { segments, glossaryContext: [[first, second]] }],
    ["the first one is missing", { segments, glossaryContext: [[second], [later]] }],
    ["there are no sections", { segments, glossaryContext: [] }],
    ["the only section is empty", { segments, glossaryContext: [[]] }],
    ["groups hold it", { segments, groups: [segments], glossaryContext: [[first, second]] }],
    ["it would be in a later batch", { segments, glossaryContext: [[first, second]], inputTokenBudget: 1 }],
  ];

  it.each(cases.flatMap(([name, options]) => [false, true].map((partialResults) => ({ name, options, partialResults }))))(
    "is refused before any provider call: $name, partialResults $partialResults",
    async ({ options, partialResults }) => {
      const sent: Request[] = [];
      const saved: TranslationCheckpoint[] = [];
      await expect(
        translateSegments({
          ...common,
          ...options,
          partialResults,
          translator: fakeModel(sent),
          onCheckpoint: (checkpoint) => void saved.push(checkpoint),
        }),
      ).rejects.toThrow("must be in one of the sections in glossaryContext");
      expect(sent).toEqual([]);
      expect(saved).toEqual([]);
    },
  );
});

describe("sections with segments that aren't sent", () => {
  const unsent = (id: string, text: string): Segment => ({
    id: `quokka-${id}`,
    text,
    markup: "markdown",
    context: "quokka hint",
    headingPath: ["quokka heading"],
  });

  it("shows nothing of them in any prompt, also in corrections and smaller requests", async () => {
    const segments: Segment[] = [first, second, later];
    const glossaryContext = [
      [unsent("1", "A quokka **gadget**."), first, unsent("2", "Is the quokka here?"), second],
      [later, unsent("3", "Note the [quokka](https://example.com/quokka) valve.")],
      [unsent("4", "Workers and a quokka.")],
    ];
    const { sent, result } = await run(
      { segments, glossaryContext },
      {
        broken: new Map([
          ["a", "once"],
          ["c", "always"],
        ]),
        fits: 2,
      },
    );
    expect(sent.length).toBeGreaterThan(3);
    for (const { systemPrompt, userPrompt } of sent) expect(`${systemPrompt}\n${userPrompt}`.toLowerCase()).not.toContain("quokka");
    // Their guidance is there, so the sections were read.
    expect(sent[0]?.systemPrompt).toContain("Be brief");
    // Only their markup has placeholders, and the batch has none.
    expect(sent[0]?.systemPrompt).not.toContain("{{ps_");
    expect([...(result.outcomes?.keys() ?? [])]).toEqual(["a", "b", "c"]);
  });

  it.each([
    ["another link address", "Read [the page](https://new.invalid/) now.", "Read [the page](https://old.invalid/) now."],
    ["markup the segment doesn't have", "Read the page now.", "Read **the page** now."],
  ])("only the glossary choice uses a section's copy of a segment, one with %s", async (_name, text, copy) => {
    const segment: Segment = { id: "a", text, markup: "markdown" };
    const plain = await run({ segments: [segment] });
    const withCopy = await run({ segments: [segment], glossaryContext: [[{ ...segment, text: copy }]] });
    expect(withCopy.sent).toEqual(plain.sent);
    expect(withCopy.result.translations).toEqual(plain.result.translations);
  });
});
