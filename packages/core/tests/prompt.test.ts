import { describe, expect, it } from "vitest";

import { isIncompleteReplyError } from "../src/incomplete-reply.js";
import {
  buildPrompt,
  EMPTY_GLOSSARY,
  parseResponse,
  translateBatch,
  translateSegments,
  type Glossary,
  type Segment,
} from "../src/index.js";
import { scriptedTranslator } from "./fixtures/engine/fakes.js";

const segments: Segment[] = [
  { id: "fm:title", text: "Hello" },
  { id: "body:0", text: "A paragraph." },
];

const glossary: Glossary = {
  version: "2026-04",
  doNotTranslate: ["Cloudflare", "TLS"],
  preferredTranslations: { edge: "borda" },
  styleRules: [
    { category: "tone", instruction: "Use formal academic register." },
    { category: "numbers", instruction: "Use comma as decimal separator.", example: "21.3 -> 21,3" },
  ],
  notes: "Use Brazilian Portuguese spelling.",
};

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("buildPrompt", () => {
  it("matches the recorded baseline bytes", async () => {
    const prompt = buildPrompt({
      segments,
      glossary: EMPTY_GLOSSARY,
      sourceLocale: "en-US",
      targetLocale: "pt-BR",
    });

    expect(prompt.systemPrompt).toContain("American English (en-US)");
    expect(prompt.systemPrompt).toContain("Brazilian Portuguese (pt-BR)");
    expect(prompt.systemPrompt).not.toContain("markdown");
    expect(await sha256(prompt.systemPrompt)).toBe("85eb85ecc4365b214331beac11ddb345ccb939ec73ff3a8110707839e321d39f");
    expect(await sha256(prompt.userPrompt)).toBe("975ae31980e7f7a782ec257d7584e0ba689b01f006e86c34c82ba029a1363685");
  });

  it("renders glossary sections in order", () => {
    const { systemPrompt } = buildPrompt({
      segments,
      glossary,
      sourceLocale: "en-US",
      targetLocale: "pt-BR",
    });
    const headings = ["MUST NOT BE TRANSLATED", "PREFERRED TRANSLATIONS", "STYLE RULES", "ADDITIONAL NOTES", "OUTPUT FORMAT"];
    expect(headings.map((heading) => systemPrompt.indexOf(heading))).toEqual(
      [...headings.map((heading) => systemPrompt.indexOf(heading))].sort((left, right) => left - right),
    );
    expect(systemPrompt).toContain("- Cloudflare");
    expect(systemPrompt).toContain("- edge -> borda");
    expect(systemPrompt).toContain("  Example: 21.3 -> 21,3");
  });

  it("renders the glossary term block with entry marks and alternatives exactly", () => {
    const { systemPrompt } = buildPrompt({
      segments,
      glossary: {
        ...EMPTY_GLOSSARY,
        doNotTranslate: ["Cloudflare", { term: "workers", ignoreCase: true, inflections: true }],
        preferredTranslations: {
          edge: "borda",
          cache: { translation: "cache", ignoreCase: true },
          Enabled: { translation: ["ativado", "ativada"], inflections: true },
          policy: { translation: "política", ignoreCase: true, inflections: true },
        },
      },
      sourceLocale: "en-US",
      targetLocale: "pt-BR",
    });
    const start = systemPrompt.indexOf("TERMS THAT MUST NOT BE TRANSLATED");
    const end = systemPrompt.indexOf("\n\n", systemPrompt.indexOf("PREFERRED TRANSLATIONS"));
    expect(systemPrompt.slice(start, end)).toBe(
      [
        "TERMS THAT MUST NOT BE TRANSLATED (keep each exactly as written in the source text, including capitalisation):",
        "- Cloudflare",
        "- workers",
        "",
        "PREFERRED TRANSLATIONS (when the source term appears, use its rendering exactly as written):",
        'A rendering marked "ignore case" may change its capitalisation to fit the sentence.',
        "Inflect a rendering marked \"inflect\" (plural, grammatical case, gender) to fit the sentence; a source term's plural takes the rendering's plural.",
        "- edge -> borda",
        "- cache -> cache (ignore case)",
        "- Enabled -> one of: ativado | ativada (inflect)",
        "- policy -> política (ignore case, inflect)",
      ].join("\n"),
    );
  });

  it("threads trimmed site and document context without changing absent-context bytes", () => {
    const baseline = buildPrompt({ segments, glossary, sourceLocale: "en-US", targetLocale: "pt-BR" });
    const absent = buildPrompt({
      segments,
      glossary,
      sourceLocale: "en-US",
      targetLocale: "pt-BR",
      context: "  ",
      documentContext: "\n",
    });
    expect(absent).toEqual(baseline);

    const framed = buildPrompt({
      segments,
      glossary,
      sourceLocale: "en-US",
      targetLocale: "pt-BR",
      context: "  Specialise in research.  ",
      documentContext: "  Title: Echo State Networks  ",
    });
    expect(framed.systemPrompt.split("\n")[1]).toBe("Specialise in research.");
    expect(framed.systemPrompt).toContain(
      "DOCUMENT CONTEXT (for terminology only; do not translate this block):\nTitle: Echo State Networks",
    );
  });

  it("includes a trimmed format instruction only when supplied", () => {
    const { systemPrompt } = buildPrompt({
      segments,
      glossary: EMPTY_GLOSSARY,
      sourceLocale: "en-US",
      targetLocale: "pt-BR",
      promptInstruction: "  Preserve markdown markers.  ",
    });

    expect(systemPrompt).toContain("\nPreserve markdown markers.\n");
  });

  it("rejects duplicate segment IDs", () => {
    expect(() =>
      buildPrompt({
        segments: [
          { id: "same", text: "first" },
          { id: "same", text: "second" },
        ],
        glossary: EMPTY_GLOSSARY,
        sourceLocale: "en-US",
        targetLocale: "pt-BR",
      }),
    ).toThrow('duplicate segment id "same"');
  });
});

describe("parseResponse", () => {
  const expectedIds = segments.map((segment) => segment.id);

  it("parses marker blocks and preserves multiline content", () => {
    const response = ["@@fm:title@@", "Ola", "", "@@body:0@@", "First line", "Second line", "", "Third line"].join("\n");
    const parsed = parseResponse(response, expectedIds);
    expect(parsed.get("fm:title")).toBe("Ola");
    expect(parsed.get("body:0")).toBe("First line\nSecond line\n\nThird line");
  });

  it("rejects duplicate expected IDs", () => {
    expect(() => parseResponse("@@same@@\ntranslation", ["same", "same"])).toThrow('duplicate segment id "same"');
  });

  it("unwraps code fences and ignores preambles and unknown ids", () => {
    const response = [
      "```text",
      "Here are the translations:",
      "@@unknown@@",
      "ignored",
      "@@fm:title@@",
      "Title",
      "@@body:0@@",
      "Body",
      "```",
    ].join("\n");
    const parsed = parseResponse(response, expectedIds);
    expect([...parsed]).toEqual([
      ["fm:title", "Title"],
      ["body:0", "Body"],
    ]);
  });

  it("rejects missing markers, empty translations, and omitted ids", () => {
    expect(() => parseResponse("plain text", expectedIds)).toThrow(/no segment markers/);
    expect(() => parseResponse("@@fm:title@@\n\n@@body:0@@\nBody", expectedIds)).toThrow(/empty translation/);
    expect(() => parseResponse("@@fm:title@@\nTitle", expectedIds)).toThrow(/omitted segment "body:0"/);
  });

  it("takes a marker-less reply as the translation of a lone segment", () => {
    const reply = "Lesen Sie zunächst {{ps_1}}Erste Schritte{{ps_2}}.";
    expect([...parseResponse(reply, ["field:0"])]).toEqual([["field:0", reply]]);
    expect(() => parseResponse("stray @@ marker text", ["field:0"])).toThrow(/no segment markers/);
    expect(() => parseResponse("", ["field:0"])).toThrow(/no segment markers/);
  });

  it("reports likely truncation without dumping an unbounded response", () => {
    const longResponse = `@@fm:title@@\n${"x".repeat(3000)}`;
    expect(() => parseResponse(longResponse, expectedIds)).toThrow(/Response appears truncated.*truncated middle/s);
  });
});

describe("repeated markers", () => {
  it("accepts a repeated marker only when nothing is lost", () => {
    expect([...parseResponse("@@1@@\nA\n@@1@@\nA", ["1"])]).toEqual([["1", "A"]]);
    expect(() => parseResponse("@@1@@\nDraft\n@@1@@\nFinal", ["1"])).toThrow(/segment "1" twice with different text/);
    expect(() => parseResponse("@@1@@\nA\n@@1@@", ["1"])).toThrow(/empty translation/);
  });
});

it("keeps an indented first line that only looks like a marker", () => {
  expect([...parseResponse("@@1@@\n  @@x@@\nfoo", ["1"])]).toEqual([["1", "@@x@@\nfoo"]]);
});

describe("marker-like lines in the source text", () => {
  const HUNK = "@@ -1,3 +1,3 @@";
  const translate = (texts: string[], replies: string[]) => {
    const translator = scriptedTranslator(replies);
    const segments = texts.map((text, index) => ({ id: String(index + 1), text }));
    const result = translateBatch({ translator, segments, glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "pt-PT" });
    return result.then((translations) => [...translations.values()]);
  };

  it.each([
    ["kept", `@@1@@\nAntes.\n${HUNK}\nDepois.`, `Antes.\n${HUNK}\nDepois.`],
    ["reworded", "@@1@@\nAntes.\n@@ linhas 1 a 3 @@\nDepois.", "Antes.\n@@ linhas 1 a 3 @@\nDepois."],
    ["left at the end", `@@1@@\nAntes. Depois.\n${HUNK}`, `Antes. Depois.\n${HUNK}`],
    ["dropped before a closing marker", "@@1@@\nAntes. Depois.\n@@END@@", "Antes. Depois."],
    ["followed by a closing marker", `@@1@@\nAntes.\n${HUNK}\nDepois.\n@@END@@`, `Antes.\n${HUNK}\nDepois.`],
  ])("keeps one that is %s", async (_name, reply, expected) => {
    expect(await translate([`Before.\n${HUNK}\nAfter.`], [reply])).toEqual([expected]);
  });

  it.each([
    ["indented", `- Before.\n  ${HUNK}\n  After.`],
    ["quoted", `Before.\n> ${HUNK}\n> After.`],
  ])("keeps one that is %s in the source when the reply drops that prefix", async (_name, source) => {
    expect(await translate([source], [`@@1@@\nAntes.\n${HUNK}\nDepois.`])).toEqual([`Antes.\n${HUNK}\nDepois.`]);
  });

  it("keeps the last line of a source that ends with one, indent or not, and drops a closing marker after it", async () => {
    for (const source of [`Before.\n${HUNK}`, `- Before.\n  ${HUNK}`]) {
      for (const closing of ["", "\n@@END@@"]) {
        expect(await translate([source], [`@@1@@\nAntes.\n${HUNK}${closing}`])).toEqual([`Antes.\n${HUNK}`]);
      }
    }
  });

  it("drops a closing marker when the reply kept the source line's indent", async () => {
    const answer = `- Antes.\n  ${HUNK}\n  Depois.`;
    expect(await translate([`- Before.\n  ${HUNK}\n  After.`], [`@@1@@\n${answer}\n@@END@@`])).toEqual([answer]);
  });

  it("keeps a reworded last line that is still indented", async () => {
    expect(await translate(["- Before.\n  @@ Hello @@"], ["@@1@@\n- Antes.\n  @@ Olá @@"])).toEqual(["- Antes.\n  @@ Olá @@"]);
  });

  it("rejects an invented segment after an indented line the reply kept", async () => {
    const reply = `@@1@@\n- Antes.\n  ${HUNK}\n  Depois.\n\n@@7@@\nInvented.`;
    await expect(translate([`- Before.\n  ${HUNK}\n  After.`], [reply])).rejects.toThrow(/more marker-like lines than its source/);
  });

  it("counts them per segment of a batch", async () => {
    const texts = [`Before.\n${HUNK}\nAfter.`, "Plain."];
    expect(await translate(texts, [`@@1@@\nAntes.\n${HUNK}\nDepois.\n\n@@2@@\nSimples.`])).toEqual([
      `Antes.\n${HUNK}\nDepois.`,
      "Simples.",
    ]);
  });

  it("still ignores segments the model invents when the source has no such line", async () => {
    const reply = "@@1@@\nA\n\n@@fm:abstract@@\nInvented.\n\n@@2@@\nB\n@@END@@";
    expect(await translate(["One", "Two"], [reply])).toEqual(["A", "B"]);
  });

  it("rejects more of them than the source has, without quoting the reply", async () => {
    const reply = `@@1@@\nAntes.\n${HUNK}\nDepois.\n@@Notes@@\nI kept it formal.`;
    const error: unknown = await translate([`Before.\n${HUNK}\nAfter.`], [reply]).catch((caught: unknown) => caught);
    expect(isIncompleteReplyError(error)).toBe(true);
    expect(String(error)).toContain('segment "1"');
    expect(String(error)).not.toMatch(/Antes|Depois|-1,3|Notes|formal/);
  });

  it.each([
    [
      "Windows line breaks in source and reply",
      `Before.\r\n${HUNK}\r\nAfter.`,
      `@@1@@\r\nAntes.\r\n${HUNK}\r\nDepois.\r\n@@END@@\r\n`,
      `Antes.\r\n${HUNK}\r\nDepois.`,
    ],
    [
      "code fences around the reply",
      `Before.\n${HUNK}\nAfter.`,
      `\`\`\`\n@@1@@\nAntes.\n${HUNK}\nDepois.\n\`\`\``,
      `Antes.\n${HUNK}\nDepois.`,
    ],
    ["fewer than the source has", `A\n${HUNK}\nB\n@@ -9 +9 @@\nC`, `@@1@@\nA\n${HUNK}\nB C`, `A\n${HUNK}\nB C`],
    ["several, all kept", `A\n${HUNK}\nB\n@@ -9 +9 @@\nC`, `@@1@@\nA\n${HUNK}\nB\n@@ -9 +9 @@\nC`, `A\n${HUNK}\nB\n@@ -9 +9 @@\nC`],
    ["two extras at the end", `A\n${HUNK}\nB`, `@@1@@\nA\n${HUNK}\nB\n@@Notes@@\n@@END@@`, `A\n${HUNK}\nB`],
    [
      "several, one extra at the end",
      `A\n${HUNK}\nB\n@@ -9 +9 @@\nC`,
      `@@1@@\nA\n${HUNK}\nB\n@@ -9 +9 @@\nC\n@@Notes@@`,
      `A\n${HUNK}\nB\n@@ -9 +9 @@\nC`,
    ],
  ])("keeps what the source has: %s", async (_name, source, reply, expected) => {
    expect(await translate([source], [reply])).toEqual([expected]);
  });

  it.each([
    ["with text after it", `@@1@@\nA\n${HUNK}\nB\n@@Notes@@\nKept formal.`],
    ["in the middle", `@@1@@\nA\n${HUNK}\n@@Notes@@\nB`],
  ])("rejects an extra one %s", async (_name, reply) => {
    const error: unknown = await translate([`A\n${HUNK}\nB`], [reply]).catch((caught: unknown) => caught);
    expect(isIncompleteReplyError(error)).toBe(true);
    expect(String(error)).not.toMatch(/Notes|formal/);
  });

  it("decides per segment when only a later source has the line", async () => {
    const texts = ["Plain.", `Before.\n${HUNK}\nAfter.`];
    const reply = `@@1@@\nSimples.\n@@ invented @@\nGone.\n\n@@2@@\nAntes.\n${HUNK}\nDepois.`;
    expect(await translate(texts, [reply])).toEqual(["Simples.", `Antes.\n${HUNK}\nDepois.`]);
  });

  it.each(["\n", "\r\n"])("skips a segment invented before the first marker and after the last, with %j line breaks", async (eol) => {
    const reply = ["@@fm:first@@", "Invented.", "", "@@1@@", "A", "", "@@fm:last@@", "Invented."].join(eol);
    expect(await translate(["One"], [reply])).toEqual(["A"]);
  });

  it("keeps the line through placeholders of masked Markdown segments", async () => {
    const source = `Read **this**.\n${HUNK}\nSee [docs](https://example.com).`;
    const translator = scriptedTranslator([
      "@@a@@\n{{ps_1}}Leia isto{{ps_2}}.\n@@ -1,3 +1,3 @@\nVeja {{ps_3}}a documentação{{ps_4}}.\n@@END@@",
    ]);
    const result = await translateSegments({
      translator,
      segments: [{ id: "a", text: source, markup: "markdown" }],
      glossary: EMPTY_GLOSSARY,
      sourceLocale: "en",
      targetLocale: "pt-PT",
    });
    expect(result.translations.get("a")).toBe(`**Leia isto**.\n${HUNK}\nVeja [a documentação](https://example.com).`);
  });

  it("fails, rather than loses text, when a source line equals an id of the request", async () => {
    await expect(translate(["Before.\n@@1@@\nAfter."], ["@@1@@\nAntes.\n@@1@@\nDepois."])).rejects.toThrow(/segment "1" twice/);
    await expect(translate(["A", "Before.\n@@1@@\nAfter."], ["@@1@@\nA\n@@2@@\nAntes.\n@@1@@\nDepois."])).rejects.toThrow(
      /segment "1" twice/,
    );
  });
});
