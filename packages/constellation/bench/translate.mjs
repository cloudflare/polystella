// How long translation requests take and what fits in their time, with models that only wait. Needs `pnpm build` first.
// Run it with `pnpm --filter @cloudflare/polystella-constellation bench`. It takes about a minute, and isn't part of CI.
import { monitorEventLoopDelay } from "node:perf_hooks";

import { sqlite } from "@cloudflare/polystella-constellation/node";
import { createConstellation, memorySnapshots } from "@cloudflare/polystella-constellation/server";

import { DEFAULT_TRANSLATION_LIMITS } from "../dist/translation/limits.js";

const ORIGIN = "https://constellation.test";
const LOCALES = "fr-FR de-DE pt-PT es-ES it-IT nl-NL sv-SE da-DK fi-FI cs-CZ".split(" ");
const WORDS = "open the basket and choose how many books to order before the shop closes for today".split(" ");
const words = (count, from = 0) => Array.from({ length: count }, (_, i) => WORDS[(from + i) % WORDS.length]).join(" ");
const list = (count, item) => Array.from({ length: count }, (_, i) => item(i));

const catalog = (messages) => ({ format: "catalog", content: Object.fromEntries(list(messages, (i) => [`m${i}`, words(6, i)])) });
const markdown = (bytes) => {
  const section = (i) =>
    `## ${words(5, i)}\n\n${words(60, i)} **${words(2, i)}** and [${words(3, i)}](https://x.test/${i}).\n\n- ${words(8, i)}\n\n`;
  return {
    format: "markdown",
    content: list(Math.ceil(bytes / 380), section)
      .join("")
      .slice(0, bytes),
  };
};
const table = (rows) => ({
  format: "markdown",
  content: `| a | b |\n|---|---|\n${list(rows, (i) => `| ${words(2, i)} | ${words(3, i)} |\n`).join("")}`,
});
const products = (count) => list(count, (i) => ({ id: i, name: words(4, i), text: words(24, i) }));
const json = (count) => ({ format: "json", fields: ["*.name", "*.text"], content: products(count) });
const yaml = (count) => ({
  ...json(count),
  format: "yaml",
  content: products(count)
    .map((p) => `- ${JSON.stringify(p)}\n`)
    .join(""),
});
const text = (paragraphs) => ({ format: "text", content: list(paragraphs, (i) => words(42, i)).join("\n\n") });

/** Models by the seconds a call with a prompt of this many tokens takes. A translation is about as long as its text. */
const MODELS = {
  "2 s a call": () => 2,
  "10 s a call": () => 10,
  "30 s a call": () => 30,
  "80 tokens a second": (tokens) => 1 + tokens / 80,
  "40 tokens a second": (tokens) => 1 + tokens / 40,
};
const AT_ONCE = () => 0;

/** Sends one request to an app of its own, whose calls take the seconds that `model` says. */
async function run({ locales, ...content }, model) {
  let calls = 0;
  let characters = 0;
  const app = createConstellation({
    db: sqlite(),
    snapshots: memorySnapshots(),
    admins: ["bench@example.com"],
    identity: async () => ({ email: "bench@example.com" }),
    models: { available: [{ id: "fake" }] },
    log: () => undefined,
    translator: () => ({
      modelId: "fake",
      async translate(system, prompt, signal) {
        calls += 1;
        characters += system.length + prompt.length;
        await new Promise((done, fail) => {
          const timer = setTimeout(done, model(prompt.length / 4) * 1000);
          signal.addEventListener("abort", () => (clearTimeout(timer), fail(signal.reason)));
        });
        return prompt;
      },
    }),
  });
  const post = async (path, body, headers = {}) => {
    const init = { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) };
    return (await app.fetch(new Request(ORIGIN + path, init))).json();
  };
  const shared = { project: "shared", source: "all", locale: "global" };
  const project = { id: "shop", name: "Shop", locales: LOCALES, sourceLocale: "en-GB", sources: [{ id: "default", name: "Default" }] };
  const rule = (i) => ({
    id: `r${i}`,
    ruleId: `r${i}`,
    scope: shared,
    category: "tone",
    instruction: words(12, i),
    send: "always",
    terms: [],
    pattern: "",
  });
  const { drafts } = await post("/api/drafts", {
    items: [
      { kind: "project", value: { ...project, useShared: { rules: true, dnt: true, terms: true } } },
      ...list(10, (i) => ({ kind: "rule", value: rule(i) })),
      ...list(100, (i) => ({ kind: "dnt", value: { id: `d${i}`, scope: shared, term: `Brand${i}` } })),
    ].map((after) => ({ after, base: null })),
  });
  const preview = await post("/api/preview", { drafts });
  await post("/api/publish?answer=overview", preview.publish);
  const grants = [{ project: "*", source: "*", locale: "*", permissions: ["translate"] }];
  const { key } = await post("/api/service-accounts", { name: "Bench", grants, key: { name: "Bench" } });

  const started = performance.now();
  const body = { ...content, targetLocales: LOCALES.slice(0, locales) };
  const answer = await post("/api/v1/translate", body, { authorization: `Bearer ${key.secret}` });
  const results = Object.values(answer.results ?? {});
  const count = (status) => results.filter((r) => r.status === status).length;
  return {
    seconds: Number(((performance.now() - started) / 1000).toFixed(2)),
    calls,
    "input tokens": Math.round(characters / 4),
    result: answer.code ?? answer.status,
    "whole locales": `${count("success")} of ${locales}`,
    "part of": count("partial"),
  };
}

console.log(`\nWhat the app itself costs, with models that answer at once (Node ${process.version})`);
const costs = {};
for (const [name, request] of Object.entries({
  "Catalog, 1,000 messages": { ...catalog(1000), locales: 1 },
  "Catalog, 100 messages × 10": { ...catalog(100), locales: 10 },
  "Markdown, 48 KB": { ...markdown(48_000), locales: 1 },
  "Markdown, 4.8 KB × 10": { ...markdown(4_800), locales: 10 },
  "Table, 499 rows": { ...table(499), locales: 1 },
  "JSON, 600 texts": { ...json(300), locales: 1 },
  "YAML, 600 texts": { ...yaml(300), locales: 1 },
  "Text, 200 paragraphs": { ...text(200), locales: 1 },
})) {
  await run(request, AT_ONCE);
  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  const { seconds, calls, result, ...rest } = await run(request, AT_ONCE);
  delay.disable();
  costs[name] = { seconds, "longest block": Number((delay.max / 1e9).toFixed(2)), calls, "input tokens": rest["input tokens"], result };
}
console.table(costs);

console.log(`\nWhat fits in ${DEFAULT_TRANSLATION_LIMITS.timeMs / 1000} s, by how fast the model is`);
const examples = {
  "1,000 messages": { ...catalog(1000), locales: 1 },
  "100 messages × 10": { ...catalog(100), locales: 10 },
  "48 KB Markdown": { ...markdown(48_000), locales: 1 },
  "24 KB Markdown × 2": { ...markdown(24_000), locales: 2 },
  "4.8 KB Markdown × 10": { ...markdown(4_800), locales: 10 },
};
const runs = Object.entries(MODELS).flatMap(([speed, model]) =>
  Object.entries(examples).map(async ([name, request]) => [`${name}, ${speed}`, await run(request, model)]),
);
console.table(Object.fromEntries(await Promise.all(runs)));
