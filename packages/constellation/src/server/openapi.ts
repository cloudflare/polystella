import * as z from "zod";
import { DEFAULT_TRANSLATION_LIMITS, type TranslationLimits } from "../translation/limits.js";
import { ANSWER_HEADERS, type Answer, type Operation } from "./operations/operation.js";

/**
 * The document's own version, apart from the package's. The major number is the one in the URL. Raise the minor number for
 * anything added (a route, option, field, status or code) or any other compatible change, and the patch for wording.
 */
const API_VERSION = "1.4.2";

type Schema = Record<string, unknown>;

const LIMITS: Record<keyof TranslationLimits, string> = {
  bytes: "Bytes in the body of a request.",
  depth: "Lists and objects inside each other, in JSON, YAML, TOML and catalogs.",
  values: "Everything in that data and in the chosen front matter fields: lists, objects, texts, numbers and the rest.",
  locales: "Target locales.",
  texts: "Texts to translate: paragraphs, messages or selected values.",
  translations: "Texts × target locales.",
  documentBytes: "Bytes of the texts to translate × target locales. Catalogs have no such limit.",
  inputTokens: "Estimated tokens of all prompts for all target locales, before any retry.",
  timeMs:
    "Milliseconds from the start of a request to its answer. Signing in and reading the glossary count too. What is finished by " +
    "then is the answer.",
  replayMs: "Milliseconds an answer is kept to give it again for the same Idempotency-Key.",
  replayBytes: "Bytes of all these kept answers together, in the whole installation. One that finds no room isn't kept.",
};

const DESCRIPTION = `Translate content with a team's published glossaries, and fetch those glossaries for builds. The web app's own routes, and those that ask to publish glossary changes, aren't part of this document.

**Signing in.** Send a service account key as \`Authorization: Bearer cst_…\`, or use a machine identity that the installation's sign-in verified, and no \`Authorization\` header. \`/health\` and \`/ready\` need neither, unless something in front of the app blocks them.

**Request IDs.** Every answer from the app has an \`X-Request-Id\` header, and every JSON error from it has the same value as \`requestId\`. An unexpected error answers \`500\` with \`error\` and \`requestId\`. A server or proxy in front of the app can answer on its own, without either.

**Compatibility.** Within version 1, answers can gain fields and codes at any time: accept the ones you don't know. Requests are strict: an option the API doesn't know is refused with \`UNKNOWN_OPTION\`. The keys inside \`content\` and \`context.hints\` are yours.

**Partial results.** Each paragraph, message or selected text succeeds or fails alone. A translation can answer \`200\` with some texts in their original words, or left out of a catalog, so check \`status\` for each locale before you publish its \`content\`.

**Limits of a translation request.** These are the defaults, and an installation can change them. A request over one is refused. Three refuse nothing: after \`timeMs\` you get what is finished, or a \`504\` when no locale has usable text, \`replayMs\` says how long an answer is kept, and \`replayBytes\` how much room all kept answers have. A few fixed limits also protect the app from content that is slow to read, and \`error\` says which one a request is over.

| Limit | Default | What it counts |
| :---- | :------ | :------------- |
${Object.entries(LIMITS)
  .map(([name, what]) => `| \`${name}\` | ${DEFAULT_TRANSLATION_LIMITS[name as keyof TranslationLimits]} | ${what} |`)
  .join("\n")}`;

/** What a document says of itself, and the ways to sign in that its operations name. */
export interface About {
  title: string;
  version: string;
  description: string;
  securitySchemes: Record<string, object>;
}

const PUBLIC: About = {
  title: "PolyStella Constellation API",
  version: API_VERSION,
  description: DESCRIPTION,
  securitySchemes: { serviceAccountKey: { type: "http", scheme: "bearer" } },
};

/** The workspace's own document, committed as `workspace-openapi.json` and served by nothing. */
export const WORKSPACE: About = {
  title: "PolyStella Constellation workspace API",
  version: "0.3.0",
  description: `What the workspace, Constellation's own web app, reads and saves, and how people sign in to it. It is internal to the workspace and can change with any release, so don't build anything else on it. The public API has its own document.

Every operation that needs a signed-in person checks who it is, and what they may do, on its own, whichever page calls it. The ones under \`/api/auth/\` exist only with Constellation's own passkey sign-in, and most of them work before anyone is signed in. Answers can gain fields and codes at any time: accept the ones you don't know. Every answer has an \`X-Request-Id\` header, and every JSON error has the same value as \`requestId\`. A refusal also has a \`code\` that stays the same when its words change. An unexpected error, \`500\`, has none, and neither has the \`404\` or \`405\` for an address or method that doesn't exist, such as a name its parameter doesn't allow.

When something is saved, a refusal with a \`code\` means that no save was applied, so correct what it says and send it again. A \`500\` doesn't promise that: the save can have gone through before something failed. Load again what it changes before you send it a second time. Each code says what it means, and then what helps.

Registering a passkey and signing in promise something else. A refusal with a \`code\` means that this request established no new session. Its challenge can be used up, and a passkey can already be stored, so start again with new options instead of sending the same request again.`,
  securitySchemes: {
    personSignIn: {
      type: "apiKey",
      in: "cookie",
      name: "__Host-constellation-session",
      description:
        "A signed-in person, never a service account key. With Constellation's own passkey sign-in, this is the session cookie it sets (named constellation-session on http://localhost). With the installation's own sign-in in front of the app, such as Cloudflare Access, the app doesn't read this cookie: it takes the person from what that sign-in adds to each request, which differs by installation.",
    },
  },
};

const SIGN_INS = { none: [], person: [{ personSignIn: [] }], serviceAccount: [{ serviceAccountKey: [] }] };

/** A JSON Schema without what Zod adds that refuses nothing JSON can hold here. */
function tidy(node: unknown, isSchema = true): unknown {
  if (Array.isArray(node)) return node.map((item) => tidy(item));
  if (typeof node !== "object" || node === null) return node;
  // The keys of `properties` are names of fields, which can be any of the words below.
  const entries = Object.entries(node).map(([key, value]) => [key, tidy(value, !isSchema || key !== "properties")] as const);
  if (!isSchema) return Object.fromEntries(entries);
  const kept = entries.filter(
    ([key, value]) =>
      !(key === "propertyNames" && JSON.stringify(value) === '{"type":"string"}') &&
      !(key === "minimum" && value === Number.MIN_SAFE_INTEGER) &&
      !(key === "maximum" && value === Number.MAX_SAFE_INTEGER) &&
      !(key === "items" && value === false),
  );
  return Object.fromEntries(kept);
}

/** Writes Zod schemas as the document shows them. One with an `id` becomes a reference, and is added to `components`. */
function schemaWriter(components: Schema): (schema: z.ZodType) => unknown {
  return (schema) => {
    const written = z.toJSONSchema(schema, {
      // Output mode closes every object, and readers of an answer must accept fields they don't know.
      io: "input",
      override: ({ jsonSchema }) => {
        if ("x-extensible-enum" in jsonSchema) delete jsonSchema.enum;
      },
    });
    const text = JSON.stringify(written).replaceAll('"$ref":"#/$defs/', '"$ref":"#/components/schemas/');
    const { $schema: _dialect, $defs = {}, ...own } = JSON.parse(text) as Schema & { $defs?: Schema };
    for (const [name, component] of Object.entries($defs)) {
      const shown = tidy(component);
      if (Object.hasOwn(components, name) && JSON.stringify(components[name]) !== JSON.stringify(shown))
        throw new Error(`Two different schemas have the id ${name}`);
      components[name] = shown;
    }
    return tidy(own);
  };
}

function documented(operation: Operation, schemaOf: (schema: z.ZodType) => unknown): Schema {
  const { id, summary, description, signIn, params, paramDocs = {}, requestHeaders = {}, query = {}, answers } = operation;
  const body = operation.method === "POST" && operation.body !== "none" ? operation.body : undefined;
  const parameters = [
    ...Object.entries(params).map(([name, pattern]) => {
      const { schema, ...doc } = paramDocs[name] ?? {};
      return { name, in: "path", required: true, ...doc, schema: schema ? schemaOf(schema) : { type: "string", pattern: pattern.source } };
    }),
    ...Object.entries(query).map(([name, { description, required = false, schema }]) => {
      return { name, in: "query", required, description, schema: schema ? schemaOf(schema) : { type: "string" } };
    }),
    ...Object.entries(requestHeaders).map(([name, { description, pattern }]) => {
      return { name, in: "header", required: false, description, schema: { type: "string", pattern: pattern.source } };
    }),
  ];
  const content = ({ schema, example, contentType = "application/json" }: Pick<Answer, "schema" | "example" | "contentType">) => ({
    [contentType]: { schema: schemaOf(schema), ...(example ? { example } : {}) },
  });
  return {
    operationId: id,
    summary,
    ...(description === undefined ? {} : { description }),
    security: SIGN_INS[signIn],
    ...(parameters.length === 0 ? {} : { parameters }),
    ...(body === undefined ? {} : { requestBody: { required: true, content: content(body) } }),
    responses: Object.fromEntries(
      Object.entries(answers).map(([status, answer]) => {
        const headers = ["X-Request-Id", ...(answer.headers ?? [])].map((name) => [name, { $ref: `#/components/headers/${name}` }]);
        return [status, { description: answer.description, headers: Object.fromEntries(headers), content: content(answer) }];
      }),
    ),
  };
}

/**
 * The OpenAPI 3.1 document of `operations`, in their order. It holds nothing about an installation, so every one serves the same.
 * A change to the public one needs a new `API_VERSION`, and either committed document changes with `pnpm openapi`.
 */
export function openapiDocument(operations: readonly Operation[], { title, version, description, securitySchemes }: About = PUBLIC) {
  const schemas: Schema = {};
  const schemaOf = schemaWriter(schemas);
  const paths: Record<string, Schema> = {};
  for (const operation of operations) (paths[operation.path] ??= {})[operation.method.toLowerCase()] = documented(operation, schemaOf);
  const answered = operations.flatMap(({ answers }) => Object.values(answers));
  const used = new Set(["X-Request-Id", ...answered.flatMap(({ headers = [] }) => headers)]);
  return {
    openapi: "3.1.0",
    info: { title, version, description },
    paths,
    components: {
      securitySchemes,
      headers: Object.fromEntries(Object.entries(ANSWER_HEADERS).filter(([name]) => used.has(name))),
      schemas,
    },
  };
}
