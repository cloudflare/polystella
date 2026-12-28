// Web APIs only. Checks every request and answer of an app against the committed openapi.json, which the OpenAPI scenario and
// tests/openapi-document.test.ts hold equal to what the app serves.
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import { afterEach, expect } from "vitest";

import openapi from "../../openapi.json" with { type: "json" };
import type { createConstellation } from "../../src/server/index.js";

interface Response_ {
  headers: Record<string, { $ref: string }>;
  content: { "application/json": { schema: object } };
}
interface Operation {
  requestBody?: { content: { "application/json": { schema: object } } };
  parameters?: { name: string; in: string; schema: object }[];
  responses: Record<string, Response_ | undefined>;
}
interface Document {
  paths: Record<string, Record<string, Operation | undefined>>;
  components: { headers: Record<string, { required?: boolean }>; schemas: Record<string, object> };
}

const DOCUMENT = openapi as unknown as Document;
/** Headers the document must list on an answer that has them. */
const LISTED_HEADERS = ["x-request-id", "retry-after"];

/** The schemas as the tests read them: an answer has no field and no code that they don't list. */
export function closed(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(closed);
  if (typeof node !== "object" || node === null) return node;
  const copy: Record<string, unknown> = Object.fromEntries(Object.entries(node).map(([key, value]) => [key, closed(value)]));
  if ("properties" in copy && !("additionalProperties" in copy)) copy.additionalProperties = false;
  if ("x-extensible-enum" in copy) copy.enum = copy["x-extensible-enum"];
  return copy;
}

const PATHS = Object.entries(DOCUMENT.paths).map(([template, operations]) => ({
  pattern: new RegExp(`^${template.replaceAll(".", "\\.").replace(/\{\w+\}/g, "[^/@.]+")}$`),
  operations,
}));

const ajv = new Ajv2020({ strict: false });
const compiled = new Map<string, ValidateFunction>();
const closedSchemas = closed(DOCUMENT.components.schemas);

/** Why `value` doesn't fit `schema`, or nothing when it does. */
function mismatch(schema: object, value: unknown, schemas: unknown, kind: string): string[] {
  const key = `${kind} ${JSON.stringify(schema)}`;
  let validate = compiled.get(key);
  if (!validate) compiled.set(key, (validate = ajv.compile({ ...(schema as Record<string, unknown>), components: { schemas } })));
  return validate(value) ? [] : [`${ajv.errorsText(validate.errors)} in ${JSON.stringify(value)?.slice(0, 1_000)}`];
}

/** Why a request the app accepted, or its answer, isn't what the document says. `sent` is a copy of the request. */
export async function problemsOf(sent: Request, response: Response): Promise<string[]> {
  const { pathname } = new URL(sent.url);
  const operation = PATHS.find(({ pattern }) => pattern.test(pathname))?.operations[sent.method.toLowerCase()];
  // Routes the document leaves out, and HEAD.
  if (!operation) return [];
  const where = `${sent.method} ${pathname} answered ${response.status}`;
  const declared = operation.responses[response.status];
  if (!declared) return [`${where}, a status the document doesn't have`];
  const headers = Object.keys(declared.headers).map((name) => name.toLowerCase());
  const problems = [
    ...LISTED_HEADERS.filter((name) => response.headers.has(name) && !headers.includes(name)).map(
      (name) => `${where} with ${name}, which the document doesn't list`,
    ),
    ...Object.keys(declared.headers)
      .filter((name) => DOCUMENT.components.headers[name]?.required && !response.headers.has(name))
      .map((name) => `${where} without ${name}`),
  ];
  if (!response.headers.get("content-type")?.startsWith("application/json")) return [...problems, `${where} with something else than JSON`];
  const body = (await response.json()) as { requestId?: unknown };
  if (body.requestId !== undefined && body.requestId !== response.headers.get("x-request-id"))
    problems.push(`${where} with a requestId that isn't its X-Request-Id`);
  const answer = mismatch(closed(declared.content["application/json"].schema) as object, body, closedSchemas, "answer");
  problems.push(...answer.map((problem) => `${where}: ${problem}`));
  if (!response.ok || !operation.requestBody) return problems;
  const request = mismatch(
    operation.requestBody.content["application/json"].schema,
    await sent.json(),
    DOCUMENT.components.schemas,
    "sent",
  );
  problems.push(...request.map((problem) => `${where}, but the document refuses its request: ${problem}`));
  for (const { name, schema } of operation.parameters?.filter((p) => p.in === "header") ?? []) {
    const value = sent.headers.get(name);
    if (value !== null) problems.push(...mismatch(schema, value, {}, "header").map((problem) => `${where}: ${name} ${problem}`));
  }
  return problems;
}

/** `createConstellation`, whose apps fail the running test when a request or answer isn't what the document says. */
export function conforming(create: typeof createConstellation): typeof createConstellation {
  const problems: string[] = [];
  afterEach(() => expect(problems.splice(0)).toEqual([]));
  return (options) => {
    const app = create(options);
    return {
      async fetch(request) {
        const sent = request.clone();
        const response = await app.fetch(request);
        problems.push(...(await problemsOf(sent, response.clone())));
        return response;
      },
    };
  };
}
