// Web APIs only. Checks every request and answer of an app against the committed openapi.json and workspace-openapi.json, which
// tests/openapi-document.test.ts holds equal to what the operations say, and the OpenAPI scenario to what the app serves.
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import { afterEach, expect } from "vitest";

import openapi from "../../openapi.json" with { type: "json" };
import workspace from "../../workspace-openapi.json" with { type: "json" };
import type { createConstellation } from "../../src/server/index.js";

interface Response_ {
  headers: Record<string, { $ref: string }>;
  content: { "application/json"?: { schema: object } };
}
interface Operation {
  requestBody?: { content: { "application/json": { schema: object } } };
  parameters?: { name: string; in: string; schema: { pattern?: string } }[];
  responses: Record<string, Response_ | undefined>;
}
interface Document {
  info: { title: string };
  paths: Record<string, Record<string, Operation | undefined>>;
  components: { headers: Record<string, { required?: boolean }>; schemas: Record<string, object> };
}

const DOCUMENTS = [openapi, workspace] as unknown as Document[];
/** Headers the document must list on an answer that has them. */
const LISTED_HEADERS = ["x-request-id", "retry-after", "content-disposition"];

/** The schemas as the tests read them: an answer has no field and no code that they don't list. */
export function closed(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(closed);
  if (typeof node !== "object" || node === null) return node;
  const copy: Record<string, unknown> = Object.fromEntries(Object.entries(node).map(([key, value]) => [key, closed(value)]));
  if ("properties" in copy && !("additionalProperties" in copy)) copy.additionalProperties = false;
  if ("x-extensible-enum" in copy) copy.enum = copy["x-extensible-enum"];
  return copy;
}

const PATHS = DOCUMENTS.flatMap((document) =>
  Object.entries(document.paths).map(([template, operations]) => ({
    pattern: new RegExp(`^${template.replaceAll(".", "\\.").replace(/\{(\w+)\}/g, "(?<$1>[^/]+)")}$`),
    operations,
    document,
    closedSchemas: closed(document.components.schemas),
  })),
);

const ajv = new Ajv2020({ strict: false });
const compiled = new Map<string, ValidateFunction>();

/** Why `value` doesn't fit `schema`, or nothing when it does. */
function mismatch(schema: object, value: unknown, schemas: unknown, kind: string): string[] {
  const key = `${kind} ${JSON.stringify(schema)}`;
  let validate = compiled.get(key);
  if (!validate) compiled.set(key, (validate = ajv.compile({ ...(schema as Record<string, unknown>), components: { schemas } })));
  return validate(value) ? [] : [`${ajv.errorsText(validate.errors)} in ${JSON.stringify(value)?.slice(0, 1_000)}`];
}

/** Whether the path's names are ones the operation's parameters allow, which `discard` isn't for a draft's ref. */
function fits({ parameters = [] }: Operation, names: Record<string, string>): boolean {
  return Object.entries(names).every(([name, sent]) => {
    const allowed = parameters.find((parameter) => parameter.in === "path" && parameter.name === name)?.schema.pattern;
    try {
      return new RegExp(allowed ?? "").test(decodeURIComponent(sent));
    } catch {
      return false;
    }
  });
}

/** The path a request is for in either document, and its operation there. */
function documented(request: Request, paths = PATHS) {
  const { pathname } = new URL(request.url);
  const method = request.method.toLowerCase();
  const path = paths.find(({ pattern, operations }) => pattern.test(pathname) && operations[method]);
  const operation = path?.operations[method];
  return path && operation ? { ...path, operation, fits: fits(operation, path.pattern.exec(pathname)?.groups ?? {}) } : undefined;
}

/** Why a request the app accepted, or its answer, isn't what the document says. `sent` is a copy of the request. */
export async function problemsOf(sent: Request, response: Response, paths = PATHS): Promise<string[]> {
  const { pathname } = new URL(sent.url);
  const found = documented(sent, paths);
  // Routes the documents leave out, and HEAD.
  if (!found) return [];
  const { operation, document, closedSchemas } = found;
  const where = `${sent.method} ${pathname} answered ${response.status}`;
  // No route takes such a name, as for GET /api/drafts/discard, which only looks like a draft's address.
  if (!found.fits) return response.status === 404 || response.status === 405 ? [] : [`${where}, for a name the document refuses`];
  const declared = operation.responses[response.status];
  if (!declared) return [`${where}, a status the document doesn't have`];
  const headers = Object.keys(declared.headers).map((name) => name.toLowerCase());
  const problems = [
    ...LISTED_HEADERS.filter((name) => response.headers.has(name) && !headers.includes(name)).map(
      (name) => `${where} with ${name}, which the document doesn't list`,
    ),
    ...Object.keys(declared.headers)
      .filter((name) => document.components.headers[name]?.required && !response.headers.has(name))
      .map((name) => `${where} without ${name}`),
  ];
  const json = declared.content["application/json"];
  // A file, whose content type the export format decides.
  if (!json) return problems;
  if (!response.headers.get("content-type")?.startsWith("application/json")) return [...problems, `${where} with something else than JSON`];
  const body = (await response.json()) as { requestId?: unknown };
  if (body.requestId !== undefined && body.requestId !== response.headers.get("x-request-id"))
    problems.push(`${where} with a requestId that isn't its X-Request-Id`);
  const answer = mismatch(closed(json.schema) as object, body, closedSchemas, `answer of ${document.info.title}`);
  problems.push(...answer.map((problem) => `${where}: ${problem}`));
  if (!response.ok || !operation.requestBody) return problems;
  const request = mismatch(
    operation.requestBody.content["application/json"].schema,
    await sent.json(),
    document.components.schemas,
    `sent to ${document.info.title}`,
  );
  problems.push(...request.map((problem) => `${where}, but the document refuses its request: ${problem}`));
  for (const { name, schema } of operation.parameters?.filter((p) => p.in === "header") ?? []) {
    const value = sent.headers.get(name);
    if (value !== null) problems.push(...mismatch(schema, value, {}, "header").map((problem) => `${where}: ${name} ${problem}`));
  }
  return problems;
}

/**
 * `createConstellation`, whose apps fail the running test when a request or answer isn't what the documents say. With
 * "workspace", only its document counts and no request is cloned, which would change how an abandoned body is read.
 */
export function conforming(create: typeof createConstellation, only?: "workspace"): typeof createConstellation {
  const paths = only ? PATHS.filter(({ document }) => document === DOCUMENTS[1]) : PATHS;
  const problems: string[] = [];
  afterEach(() => expect(problems.splice(0)).toEqual([]));
  return (options) => {
    const app = create(options);
    return {
      async fetch(request) {
        // Only a documented body is read again. Cloning any other would change how an endless one is read.
        const found = documented(request, paths);
        const sent = found?.fits && found.operation.requestBody ? request.clone() : request;
        const response = await app.fetch(request);
        problems.push(...(await problemsOf(sent, response.clone(), paths)));
        return response;
      },
    };
  };
}
