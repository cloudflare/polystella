import type { TranslationRecord } from "../translation/translate.js";
import { json } from "./http.js";
import { HttpError } from "./parse.js";

/** One request in the log. No content: no bodies, paths, query strings, headers, cookies, keys or email addresses. */
export interface RequestRecord {
  requestId: string;
  method: string;
  /** The route's path as it is defined, such as "/api/service-accounts/{id}", or "other". Never the address, which can hold anything. */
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
export type RequestContext = Pick<RequestRecord, "requestId" | "route" | "serviceAccountId" | "translation" | "error">;

export type RequestLog = (record: RequestRecord) => void;

const printRecord: RequestLog = (record) => console.log(JSON.stringify(record));

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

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

/** The answer to whatever a route threw, which goes to the log when it wasn't meant for the caller. */
export function answerError(error: unknown, context: RequestContext): Response {
  if (error instanceof HttpError) {
    const { message, status, code, retryAfterSeconds } = error;
    return json({ error: message, code }, status, retryAfterSeconds === undefined ? {} : { "retry-after": String(retryAfterSeconds) });
  }
  context.error = errorDetail(error);
  return json({ error: "Something went wrong" }, 500);
}

/** Answers a request under a new id, sent as `X-Request-Id` and as a JSON error's `requestId`, and gives `log` one record of it. */
export async function answerLogged(
  request: Request,
  log: RequestLog = printRecord,
  answer: (context: RequestContext) => Promise<Response>,
): Promise<Response> {
  const started = Date.now();
  const context: RequestContext = { requestId: crypto.randomUUID(), route: "other" };
  const response = await answer(context);
  const record: RequestRecord = {
    ...context,
    method: METHODS.has(request.method) ? request.method : "OTHER",
    status: response.status,
    durationMs: Date.now() - started,
  };
  // A broken log, async too, can't change the answer or crash the process. Not awaited.
  new Promise((done) => done(log(record))).catch((error: unknown) => {
    const name = error instanceof Error ? error.name : "unknown error";
    console.error(`The log failed for request ${record.requestId}: ${name}`);
  });
  // Only after the log: a Worker whose caller left is stopped at its next wait, and the record would be lost with it.
  const failed = response.status >= 400 && response.headers.get("content-type")?.startsWith("application/json");
  // The answer to a HEAD has no body.
  const named = failed && response.body ? JSON.stringify({ ...((await response.json()) as object), requestId: context.requestId }) : null;
  const sent = named === null ? response : new Response(named, response);
  sent.headers.set("x-request-id", context.requestId);
  return sent;
}
