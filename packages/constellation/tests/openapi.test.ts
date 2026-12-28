import { describe, expect, it } from "vitest";

import openapi from "../openapi.json" with { type: "json" };
import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots, passkeys } from "../src/server/index.js";
import { closed, problemsOf } from "./scenarios/conforming.js";
import { defineOpenApiScenario } from "./scenarios/openapi.js";

// tests/workerd/openapi.test.ts runs the same scenario on the built package with D1 and R2.
defineOpenApiScenario({ createConstellation, passkeys, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) }, "on Node");

describe("checking an answer against the document", () => {
  const sent = (path = "/api/v1/translate", body: object = { content: "Hi", targetLocales: ["fr-FR"] }) =>
    new Request(`https://constellation.test${path}`, { method: "POST", body: JSON.stringify(body) });
  const answer = (body: object, status = 400, headers: Record<string, string> = {}) =>
    Response.json(body, { status, headers: { "x-request-id": "1", ...headers } });
  const refusal = { error: "No", code: "SAME_LOCALE", requestId: "1" };
  const usage = { calls: 1, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, reasoningTokens: 0, complete: true };
  const locale = { status: "success", modelsUsed: [], warnings: [], errors: [], usage, cache: { hits: 0, misses: 1, bypassed: 0 } };
  const result = { requestId: "1", status: "success", results: { "fr-FR": locale }, usage };

  it("accepts what the document says", async () => {
    expect(await problemsOf(sent(), answer(refusal))).toEqual([]);
    expect(await problemsOf(sent(), answer(result, 200))).toEqual([]);
  });

  it.each([
    ["a field it doesn't have", answer({ ...refusal, hint: "x" })],
    ["a field it doesn't have, deep inside", answer({ ...result, usage: { ...usage, seconds: 1 } }, 200)],
    ["a missing field, deep inside", answer({ ...result, results: { "fr-FR": { ...locale, cache: undefined } } }, 200)],
    ["a field of the wrong type", answer({ ...result, usage: { ...usage, calls: "1" } }, 200)],
    ["a code it doesn't have", answer({ ...refusal, code: "NEW_CODE" })],
    ["a code of another status", answer({ ...refusal, code: "REQUEST_TOO_LARGE" })],
    ["a missing field", answer({ error: "No", code: "SAME_LOCALE" })],
    ["a status it doesn't have", answer(refusal, 418)],
    ["a header it doesn't list", answer(refusal, 400, { "retry-after": "1" })],
    ["no request id header", Response.json(refusal, { status: 400 })],
  ])("refuses %s", async (_name, response) => {
    expect(await problemsOf(sent(), response)).not.toEqual([]);
  });

  it("refuses an accepted request the document wouldn't", async () => {
    const unlisted = sent("/api/v1/translate", { content: "Hi", targetLocales: ["fr-FR"], tone: "warm" });
    expect(await problemsOf(unlisted, answer(result, 200))).not.toEqual([]);
  });

  it("closes a copy, never the document itself", () => {
    closed(openapi);
    expect(openapi.components.schemas.TranslationUsage).not.toHaveProperty("additionalProperties");
  });
});
