import * as z from "zod";
import type { Credential, Person, ServiceAccount } from "../../model.js";
import { openCodes } from "../../translation/codes.js";
import type { TranslationLimits } from "../../translation/limits.js";
import type { ConstellationOverview } from "../handler.js";
import type { SnapshotStore } from "../ports.js";
import { REFUSALS, type RefusalCode } from "../refusals.js";
import type { RequestContext } from "../request-log.js";
import type { SqlDatabase } from "../sql.js";

/** A service account and the key or linked identity it proved itself with. */
export interface MachineCaller {
  account: ServiceAccount;
  credential: Credential;
}

/** What handlers use of the app. Code that is still in handler.ts comes in as a function. */
export interface Services {
  db: SqlDatabase;
  snapshots: SnapshotStore;
  admins: string[];
  /** Resolves once the database is ready. Already done where `signIn` isn't "none". */
  migrated(): Promise<void>;
  /** Makes a translator for every model offered, as a request with no stored model settings would; nothing when translation is off. */
  makeTranslators(): void;
  bundle(caller: MachineCaller, context: RequestContext, project: string, source: string, release?: string): Promise<Response>;
  /** The OpenAPI document of the operations whose audience is "public". */
  publicDocument(): object;
  /** What one translation request may hold and how long it may take in this installation. */
  requestLimits: TranslationLimits;
  /** Throws `TRANSLATION_OFF` when this installation has no model provider. */
  assertTranslates(): void;
  translate(asked: AskedByAccount): Promise<Response>;
  requestChanges(caller: MachineCaller, body: Record<string, unknown>): Promise<Response>;
  withdrawRequest(caller: MachineCaller, id: string): Promise<Response>;
  overview(me: Person): Promise<ConstellationOverview>;
  /** The download `GET /api/export` answers, for what `query` asks. */
  exportGlossary(query: URLSearchParams): Promise<Response>;
  isAdmin(email: string): boolean;
}

/** The names between braces in a path. */
type NamesIn<Path extends string> = string extends Path
  ? string
  : Path extends `${string}{${infer Name}}${infer Rest}`
    ? Name | NamesIn<Rest>
    : never;

interface Asked<Path extends string = string> {
  /** The request as it arrived. Where the operation takes a body, it is already read. */
  request: Request;
  context: RequestContext;
  /** What the path has for each name, as it was sent: never decoded. */
  params: Record<NamesIn<Path>, string>;
  /** The JSON object that was sent, whose fields the handler checks. Empty when the operation takes none. */
  body: Record<string, unknown>;
}

interface AskedByAccount<Path extends string = string> extends Asked<Path> {
  caller: MachineCaller;
  /** When the app started on it. The time limit of a `timed` operation counts from here. */
  startedAt: number;
}

/** What the API documents say of the headers an answer can have, by name. */
export const ANSWER_HEADERS = {
  "X-Request-Id": { required: true, description: "The app's ID for the request.", schema: { type: "string" } },
  "Retry-After": {
    description: "Seconds to wait before sending the same request again. Absent when waiting doesn't help.",
    schema: { type: "integer" },
  },
  "Content-Disposition": { required: true, description: "Says to save the file, and under which name.", schema: { type: "string" } },
};

export interface Answer {
  description: string;
  schema: z.ZodType;
  /** Of an answer that isn't JSON. */
  contentType?: string;
  /** Beside X-Request-Id, which every answer has. */
  headers?: (keyof typeof ANSWER_HEADERS)[];
  example?: object | string;
}

/** The JSON object a POST takes. `readJson` reads it once the caller has signed in, and refuses anything else. */
interface Body {
  /** Only for the API document: the handler checks the fields, and says what is wrong with them. */
  schema: z.ZodType;
  example?: object;
  /** The most bytes it may have, never above `MAX_BODY_BYTES`, which is the limit when this is unset. */
  maxBytes?: (services: Services) => number;
  /** Gives the refusal of a broken or too large one a code: `INVALID_REQUEST` or `REQUEST_TOO_LARGE`. */
  coded?: true;
}

/** Who may call an operation, checked before its handler runs. The handler checks their grants. */
type SignIn<Path extends string> =
  | { signIn: "none"; handle: (asked: Asked<Path>, services: Services) => Promise<Response> }
  | { signIn: "person"; handle: (asked: Asked<Path> & { me: Person }, services: Services) => Promise<Response> }
  | {
      signIn: "serviceAccount";
      /**
       * Starts the time limit of a translation request, `timeMs`, before the database is ready and the caller is known. When it ends,
       * or the caller leaves, while the app still waits for those or for the body, the answer is a 504 or a 499. From there on the
       * handler keeps to it, by `startedAt`.
       */
      timed?: true;
      handle: (asked: AskedByAccount<Path>, services: Services) => Promise<Response>;
    };

/** HEAD gets a 404 where `head` isn't set. A POST that reads no body has to say so. */
type Sent = { method: "GET"; head?: true; body?: never } | { method: "POST"; head?: never; body: Body | "none" };

/** One thing a caller can ask for: how a request reaches it, who may, and what it answers. */
export type Operation<Path extends string = string> = SignIn<Path> &
  Sent & {
    id: string;
    summary: string;
    description?: string;
    /** As OpenAPI and the log write it: `{name}` is a part that varies. */
    path: Path;
    /** What each name in `path` may be, as a whole; flags don't count. Anything else is no such path. */
    params: Record<NamesIn<Path>, RegExp>;
    /** What the API document says of a name in `path`. Without a `schema`, it shows the pattern. */
    paramDocs?: { [Name in NamesIn<Path>]?: { description?: string; schema?: z.ZodType } };
    /** Only for the API document: the handler reads and checks them. */
    requestHeaders?: Record<string, { description: string; pattern: RegExp }>;
    /** Only for the API document, like `requestHeaders`. Without a `schema`, a parameter is a string. */
    query?: Record<string, { description: string; required?: boolean; schema?: z.ZodType }>;
    /** Throws when this installation doesn't offer it. Runs once the caller has signed in, before the body is read. */
    assertOffered?: (services: Services) => void | Promise<void>;
    /** Which API document lists it, "undocumented" for none yet. It grants and refuses nothing: `signIn` and the handler do. */
    audience: "public" | "workspace" | "undocumented";
    /** By status. */
    answers: Record<number, Answer>;
  };

/** Checks an operation's types: a missing sign-in rule, or a name in `path` without its `params`, doesn't compile. */
export const defineOperation = <const Path extends string>(operation: Operation<Path>): Operation => operation as Operation;

export const requestId = z.string().describe("The same as the X-Request-Id header.");

// Here and in the other definitions, a schema with an `id` is listed in the API document under that name.
export const errorSchema = z.object({ error: z.string().describe("What went wrong, in words."), requestId }).meta({ id: "ErrorAnswer" });

export const errorAnswer = (description: string): Answer => ({ description, schema: errorSchema });

/** The answers of an operation that refuses with `codes`, by status. */
export function refusals(...codes: RefusalCode[]): Record<number, Answer> {
  const byStatus = Map.groupBy(codes, (code) => REFUSALS[code][0]);
  return Object.fromEntries(
    [...byStatus].map(([status, codes]): [number, Answer] => {
      const meanings = Object.fromEntries(codes.map((code) => [code, REFUSALS[code][1]]));
      return [
        status,
        {
          description: Object.values(meanings).join(" Or: "),
          schema: z.object({ error: errorSchema.shape.error, code: openCodes(codes, meanings as Record<RefusalCode, string>), requestId }),
          ...(status === REFUSALS.PUBLISHING_NOW[0] ? { headers: ["Retry-After"] } : {}),
        },
      ];
    }),
  );
}
