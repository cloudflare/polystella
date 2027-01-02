import { Validator } from "@seriousme/openapi-schema-validator";
import { describe, expect, it } from "vitest";

import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { sqlite } from "../src/node/index.js";
import { parseTranslationRequest } from "../src/translation/request.js";
import openapi from "../openapi.json" with { type: "json" };
import { problemsOf } from "./scenarios/conforming.js";

async function served(): Promise<Record<string, unknown>> {
  const app = createConstellation({ db: sqlite(), snapshots: memorySnapshots(), admins: [], identity: async () => null, log: () => {} });
  const response = await app.fetch(new Request("https://constellation.test/api/v1/openapi.json"));
  return (await response.json()) as Record<string, unknown>;
}

/** Every `enum` of a property called `code`, anywhere in the document. */
const closedCodes = (node: unknown): unknown[] =>
  typeof node !== "object" || node === null
    ? []
    : Object.entries(node).flatMap(([key, value]) =>
        key === "code" && typeof value === "object" && value !== null && "enum" in value ? [value] : closedCodes(value),
      );

/** Every list of codes that may grow, with the description that says what each means. */
const extensibleLists = (node: unknown): { codes: string[]; description: string }[] =>
  typeof node !== "object" || node === null
    ? []
    : [
        ...("x-extensible-enum" in node
          ? [{ codes: node["x-extensible-enum"] as string[], description: "description" in node ? String(node.description) : "" }]
          : []),
        ...Object.values(node).flatMap(extensibleLists),
      ];

describe("the OpenAPI document", () => {
  // `pnpm --filter @cloudflare/polystella-constellation openapi` renews the file.
  it("is openapi.json; a changed document needs a new API_VERSION, then `pnpm --filter @cloudflare/polystella-constellation openapi`", async () => {
    await expect(`${JSON.stringify(await served(), null, 2)}\n`).toMatchFileSnapshot("../openapi.json");
  });

  it("is a valid OpenAPI 3.1 document whose references all resolve", async () => {
    const validator = new Validator();
    expect(await validator.validate(await served())).toEqual({ valid: true });
    expect(validator.version).toBe("3.1");
    expect(() => validator.resolveRefs()).not.toThrow();
  });

  it("has an example request that the translate route takes", () => {
    const { example } = openapi.paths["/api/v1/translate"].post.requestBody.content["application/json"];
    expect(parseTranslationRequest(example)).toMatchObject(example);
  });

  it("has example answers that fit their schemas", async () => {
    type Body = { content: { "application/json": { example?: object } } };
    type Operation = { requestBody?: Body; responses: Record<string, Body | undefined> };
    const { paths } = (await served()) as { paths: Record<string, Record<string, Operation | undefined> | undefined> };
    for (const [method, template, path, status] of [
      ["post", "/api/v1/translate", "/api/v1/translate", 200],
      ["post", "/api/v1/translate", "/api/v1/translate", 504],
      ["get", "/api/v1/glossaries/{project}/{source}", "/api/v1/glossaries/bookshop/default", 200],
      ["get", "/api/v1/glossaries/{project}/{source}/releases/{release}", "/api/v1/glossaries/bookshop/default/releases/3", 200],
    ] as const) {
      const operation = paths[template]?.[method];
      const example = operation?.responses[status]?.content["application/json"].example;
      expect(example, `${path} ${status}`).toBeDefined();
      const asked = operation?.requestBody?.content["application/json"].example;
      const sent = new Request(`https://constellation.test${path}`, { method, body: asked ? JSON.stringify(asked) : null });
      const headers = { "x-request-id": example && "requestId" in example ? String(example.requestId) : "any" };
      expect(await problemsOf(sent, Response.json(example, { status, headers })), `${path} ${status}`).toEqual([]);
    }
  });

  it("says that a 503 paid nothing, and has both forms of its answer: refused at once, or with every text's reason", () => {
    const { description, headers, content } = openapi.paths["/api/v1/translate"].post.responses[503];
    expect(description).toMatch(/nothing was paid.*Retry-After/);
    expect(headers).toHaveProperty("Retry-After");
    const [refused, failed, ...others] = content["application/json"].schema.anyOf;
    expect(others).toEqual([]);
    expect(refused?.required).toEqual(["error", "code", "requestId"]);
    expect(refused?.properties).toHaveProperty("retryAfterSeconds");
    expect(failed).toEqual({ $ref: "#/components/schemas/TranslationFailed" });
    const { TranslationFailed, TranslationAnswer } = openapi.components.schemas;
    expect(TranslationFailed.allOf).toContainEqual({ $ref: "#/components/schemas/TranslationAnswer" });
    expect(TranslationAnswer.required).toContain("results");
    expect(TranslationAnswer.properties.retryAfterSeconds.description).toMatch(/same Idempotency-Key.*new one/);
  });

  it("closes no list of codes, which would break clients on a new one", async () => {
    expect(closedCodes(await served())).toEqual([]);
  });

  it("finds a closed list of codes where there is one", () => {
    expect(closedCodes({ a: { properties: { code: { type: "string", enum: ["A"] } } } })).toHaveLength(1);
    expect(closedCodes({ properties: { code: { type: "string", "x-extensible-enum": ["A"] } } })).toEqual([]);
  });

  it("says what every known code means, and never prints a missing meaning", async () => {
    const document = await served();
    expect(JSON.stringify(document)).not.toContain("undefined");
    const lists = extensibleLists(document);
    expect(lists.length).toBeGreaterThan(0);
    for (const { codes, description } of lists) {
      expect(description, codes.join()).toMatch(/^New codes may be added, so accept others\. Known codes:/);
      const meanings = [...description.matchAll(/^- `([A-Z_]+)`: (.+)$/gm)];
      expect(meanings.map(([, code]) => code)).toEqual(codes);
      for (const [, code, meaning] of meanings) expect(meaning?.trim().length, code).toBeGreaterThan(10);
    }
  });

  // Raising a default is compatible and lowering one isn't: either way it is a change of version 1, so edit this on purpose.
  it("documents the defaults of the limits that version 1 started with", async () => {
    const { description } = (await served()).info as { description: string };
    const rows = [...description.matchAll(/^\| `(\w+)` \| (\d+) \|/gm)].map(([, name, value]) => [name, Number(value)]);
    expect(Object.fromEntries(rows)).toEqual({
      bytes: 250_000,
      depth: 32,
      values: 25_000,
      locales: 30,
      texts: 1_000,
      translations: 1_000,
      documentBytes: 50_000,
      inputTokens: 250_000,
      timeMs: 50_000,
      replayMs: 3_600_000,
      replayBytes: 100_000_000,
    });
  });
});
