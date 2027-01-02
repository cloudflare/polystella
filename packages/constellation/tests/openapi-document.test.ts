import { Validator } from "@seriousme/openapi-schema-validator";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { WORKSPACE, openapiDocument } from "../src/server/openapi.js";
import { OPERATIONS } from "../src/server/operations/index.js";
import { sqlite } from "../src/node/index.js";
import { parseTranslationRequest } from "../src/translation/request.js";
import openapi from "../openapi.json" with { type: "json" };
import workspace from "../workspace-openapi.json" with { type: "json" };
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

const workspaceDocument = () =>
  openapiDocument(
    OPERATIONS.filter(({ audience }) => audience === "workspace"),
    WORKSPACE,
  );

describe("the workspace document", () => {
  // The same script renews it.
  it("is workspace-openapi.json; renew it with `pnpm --filter @cloudflare/polystella-constellation openapi`", async () => {
    await expect(`${JSON.stringify(workspaceDocument(), null, 2)}\n`).toMatchFileSnapshot("../workspace-openapi.json");
  });

  it("is a valid OpenAPI 3.1 document whose references all resolve", async () => {
    const validator = new Validator();
    expect(await validator.validate(workspaceDocument())).toEqual({ valid: true });
    expect(() => validator.resolveRefs()).not.toThrow();
  });

  it("shares no path with the public one, and no schema but the error's", () => {
    const shared = (a: object, b: object) => Object.keys(a).filter((key) => key in b);
    expect(shared(workspace.paths, openapi.paths)).toEqual([]);
    expect(shared(workspace.components.schemas, openapi.components.schemas)).toEqual(["ErrorAnswer"]);
    expect(shared(workspace.components.securitySchemes, openapi.components.securitySchemes)).toEqual([]);
  });

  it("never asks for a Bearer token, or writes a date other than as a string", () => {
    expect(JSON.stringify(workspace.components.securitySchemes)).not.toMatch(/bearer"|"http"|Authorization/i);
    expect(JSON.stringify(workspace)).not.toContain("date-time");
  });

  it("lets no answer but 404 and 405 through for a name the parameter's pattern refuses", async () => {
    const sent = new Request("https://constellation.test/api/drafts/discard");
    expect(await problemsOf(sent, new Response(null, { status: 405 }))).toEqual([]);
    expect(await problemsOf(sent, Response.json({}))).toEqual([expect.stringContaining("a name the document refuses")]);
  });

  it("has an example of every body and of every answer that works, which fits its schema", async () => {
    type Content = Record<string, { example?: unknown; schema: object } | undefined>;
    type Operation = { requestBody?: { content: Content }; responses: Record<string, { content: Content; headers: object }> };
    const operations = Object.entries(workspace.paths as unknown as Record<string, Record<string, Operation>>).flatMap(([path, methods]) =>
      Object.entries(methods).map(([method, operation]) => ({ path, method, operation })),
    );
    expect(operations.length).toBeGreaterThan(20);
    for (const { path, method, operation } of operations) {
      const name = `${method} ${path}`;
      const content = operation.responses["200"]?.content;
      const file = content?.["*/*"];
      if (file) {
        expect(new Ajv2020({ strict: false }).validate(file.schema, file.example), name).toBe(true);
        continue;
      }
      const example = content?.["application/json"]?.example;
      expect(example, name).toBeDefined();
      const body = operation.requestBody?.content["application/json"]?.example;
      expect(body !== undefined, name).toBe(method === "post");
      const url = `https://constellation.test${path.replace("{ref}", "term:t2").replace(/\{\w+\}/g, "x")}`;
      const headers = Object.keys(operation.responses["200"]?.headers ?? {}).map((header): [string, string] => [header, "any"]);
      const problems = (sent: unknown, answer: unknown) =>
        problemsOf(
          new Request(url, { method, ...(sent === undefined ? {} : { body: JSON.stringify(sent) }) }),
          Response.json(answer, { headers }),
        );
      expect(await problems(body, example), name).toEqual([]);
      // Or a path the checker doesn't match would pass whatever was sent or answered.
      expect(await problems(body, {}), name).not.toEqual([]);
      if (body !== undefined && !path.endsWith("/withdraw")) expect(await problems([], example), name).not.toEqual([]);
    }
  });
});
