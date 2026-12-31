import type { TranslationRecord } from "../translation/translate.js";
import { json } from "./http.js";
import { HttpError } from "./parse.js";

/** One request in the log. No content: no bodies, paths, query strings, headers, cookies, keys or email addresses. */
export interface RequestRecord {
  requestId: string;
  method: string;
  /** The route's shape, such as "/api/service-accounts/{id}", or "other". */
  route: string;
  status: number;
  durationMs: number;
  serviceAccountId?: string | undefined;
  /** What a translation request did and cost, or why it was refused. */
  translation?: TranslationRecord | undefined;
  /** Why an unexpected error, or a failed readiness check, happened. With a normal answer: what a full database couldn't record. */
  error?: string | undefined;
}

/** What routes know about the request being answered, and may add to its record. */
export type RequestContext = Pick<RequestRecord, "requestId" | "serviceAccountId" | "translation" | "error">;

export type RequestLog = (record: RequestRecord) => void;

const printRecord: RequestLog = (record) => console.log(JSON.stringify(record));

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

// The routes without an operation definition.
const ROUTES = [
  "/api/auth/status",
  "/api/auth/register/options",
  "/api/auth/register/verify",
  "/api/auth/sign-in/options",
  "/api/auth/sign-in/verify",
  "/api/auth/sign-out",
  "/api/auth/links",
  "/api/auth/revoke",
  "/api/import",
  "/api/drafts",
  "/api/drafts/discard",
  "/api/drafts/headlines",
  "/api/preview",
  "/api/publish",
  "/api/requests",
  "/api/requests/{id}/approve",
  "/api/requests/{id}/return",
  "/api/requests/{id}/withdraw",
  "/api/projects/{project}/pin",
  "/api/people",
  "/api/reviews/keep",
  "/api/model-settings",
  "/api/model-prices",
  "/api/model-prices/refresh",
  "/api/service-accounts",
  "/api/service-accounts/{id}",
  "/api/service-accounts/{id}/keys",
  "/api/service-accounts/{id}/identities",
  "/api/service-accounts/{id}/credentials/{credential}/revoke",
];

/**
 * Names a path's route: the first of `defined`, then ROUTES, that it fits, those without a `{name}` before the rest. Logged in
 * place of the path, which can hold ids or anything a caller typed.
 */
export function routeNames(defined: string[]): (pathname: string) => string {
  // Several names in one segment count as one wildcard: two would take very long to refuse a long path.
  // Or `/api/drafts/{ref}` would name POST /api/drafts/discard too.
  const byName = [...defined, ...ROUTES].sort((a, b) => Number(a.includes("{")) - Number(b.includes("{")));
  const patterns = byName.map((route) => [route, new RegExp(`^${route.replaceAll(".", "\\.").replace(/\{[^/]*\}/g, "[^/]+")}$`)] as const);
  return (pathname) => patterns.find(([, pattern]) => pattern.test(pathname))?.[0] ?? "other";
}

/** An error for the log: its name, message and stack frames, then the same for its cause. */
export function errorDetail(error: unknown, depth = 0): string {
  if (!(error instanceof Error)) return "Something that isn't an Error was thrown";
  const message = String(error.message);
  // A SyntaxError quotes what it failed to parse, which may be glossary text. Elsewhere, mask addresses and key-like runs.
  const shown =
    error.name === "SyntaxError"
      ? ""
      : message
          .slice(0, 2000)
          .replace(/[^\s"'`]+@[^\s"'`]+|[A-Za-z0-9_-]{32,}/g, "…")
          .slice(0, 500);
  // The stack repeats the message above its frames, and a line of the message could pass for one. So frames are read
  // only after the message, and not at all from a stack that doesn't hold it.
  const stack = String(error.stack ?? "");
  const start = stack.indexOf(message);
  const after = start < 0 ? [] : stack.slice(start + message.length).split("\n");
  const frames = after.slice(1).filter((line) => /^\s+at /.test(line));
  // The limit also ends a chain that loops back on itself.
  const cause = depth < 2 && error.cause instanceof Error ? [`Caused by: ${errorDetail(error.cause, depth + 1)}`] : [];
  return [`${error.name}: ${shown}`, ...frames, ...cause].join("\n");
}

/**
 * Answers a request under a new id, sent as `X-Request-Id` and as a JSON error's `requestId`. Whatever `answer` throws
 * becomes `{ error }`, and one record goes to `log`.
 */
export async function answerLogged(
  request: Request,
  log: RequestLog = printRecord,
  routeName: (pathname: string) => string,
  answer: (context: RequestContext) => Promise<Response>,
): Promise<Response> {
  const started = Date.now();
  const context: RequestContext = { requestId: crypto.randomUUID() };
  let response: Response;
  try {
    response = await answer(context);
  } catch (error) {
    if (error instanceof HttpError) {
      const { message, status, code, retryAfterSeconds } = error;
      response = json(
        { error: message, code },
        status,
        retryAfterSeconds === undefined ? {} : { "retry-after": String(retryAfterSeconds) },
      );
    } else {
      context.error = errorDetail(error);
      response = json({ error: "Something went wrong" }, 500);
    }
  }
  const record: RequestRecord = {
    ...context,
    method: METHODS.has(request.method) ? request.method : "OTHER",
    route: routeName(new URL(request.url).pathname),
    status: response.status,
    durationMs: Date.now() - started,
  };
  // A broken log, async too, can't change the answer or crash the process. Not awaited.
  new Promise((done) => done(log(record))).catch((error: unknown) => {
    const name = error instanceof Error ? error.name : "unknown error";
    console.error(`The log failed for request ${record.requestId}: ${name}`);
  });
  // Only after the log: a Worker whose caller left is stopped at its next wait, and the record would be lost with it.
  if (response.status >= 400 && response.headers.get("content-type")?.startsWith("application/json")) {
    const body = (await response.json()) as object;
    response = new Response(JSON.stringify({ ...body, requestId: context.requestId }), response);
  }
  response.headers.set("x-request-id", context.requestId);
  return response;
}
