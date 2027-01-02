import * as z from "zod";
import type { Credential, Person, ServiceAccount } from "../../model.js";
import { openCodes } from "../../translation/codes.js";
import type { TranslationLimits } from "../../translation/limits.js";
import type { PasskeyAuth } from "../passkeys.js";
import type { SnapshotStore } from "../ports.js";
import { REFUSALS, type RefusalCode } from "../refusals.js";
import type { RequestContext } from "../request-log.js";
import type { SqlDatabase } from "../sql.js";

/** A service account and the key or linked identity it proved itself with. */
export interface MachineCaller {
  account: ServiceAccount;
  credential: Credential;
}

/** What ends an approval request. */
export type Settlement = "approve" | "return" | "withdraw";

/** What handlers use of the app. Code that is still in handler.ts comes in as a function. */
export interface Services {
  db: SqlDatabase;
  snapshots: SnapshotStore;
  admins: string[];
  /** Resolves once the database is ready. Already done where `signIn` isn't "none". */
  migrated(): Promise<void>;
  /** Makes a translator for every model offered, as a request with no stored model settings would; nothing when translation is off. */
  makeTranslators(): void;
  /** What one translation request may hold and how long it may take in this installation. */
  requestLimits: TranslationLimits;
  /** A release's glossaries: the one named, or else the pinned or newest. */
  bundle(asked: Omit<AskedByAccount, "params"> & { params: { project: string; source: string; release?: string } }): Promise<Response>;
  /** The OpenAPI document of the operations whose audience is "public". */
  publicDocument(): object;
  /** Throws `TRANSLATION_OFF` when this installation has no model provider. */
  assertTranslates(): void;
  translate(asked: AskedByAccount): Promise<Response>;
  requestChanges(caller: MachineCaller, body: Record<string, unknown>): Promise<Response>;
  withdrawRequest(caller: MachineCaller, id: string): Promise<Response>;
  /** What `GET /api/workspace` answers `me`. Reads the model prices afterwards when that is due, as `overview` does. */
  workspace(me: Person): Promise<Response>;
  /** What `GET /api/overview` answers `me`. */
  overview(me: Person): Promise<Response>;
  /** The download `GET /api/export` answers, for what `query` asks. */
  exportGlossary(query: URLSearchParams): Promise<Response>;
  // What people save. Each checks the fields of the body it gets, and what `me` may do. All but `saveDrafts` and `preview` answer
  // what `GET /api/overview` answers `me`.
  importEntries(me: Person, body: Record<string, unknown>): Promise<Response>;
  keepFlagged(me: Person, body: Record<string, unknown>): Promise<Response>;
  /** Answers only the entries it was sent. */
  saveDrafts(me: Person, body: Record<string, unknown>): Promise<Response>;
  discardDrafts(me: Person, body: Record<string, unknown>): Promise<Response>;
  /** What a publish, an approval or a change to a project would do. It stores nothing. */
  preview(me: Person, body: Record<string, unknown>): Promise<Response>;
  publish(me: Person, body: Record<string, unknown>): Promise<Response>;
  pinRelease(me: Person, project: string, body: Record<string, unknown>): Promise<Response>;
  askApproval(me: Person, body: Record<string, unknown>): Promise<Response>;
  settleRequest(me: Person, id: string, action: Settlement, body: Record<string, unknown>): Promise<Response>;
  // What admins and publishers set. Each checks the fields of the body it gets, and what `me` may do. All but three answer what
  // `GET /api/overview` answers `me`.
  savePerson(me: Person, body: Record<string, unknown>): Promise<Response>;
  saveModelSettings(me: Person, body: Record<string, unknown>): Promise<Response>;
  saveModelPrice(me: Person, body: Record<string, unknown>): Promise<Response>;
  /** Answers only the sources that couldn't be read. */
  refreshModelPrices(me: Person): Promise<Response>;
  /** Answers the new account's id, and its first key. */
  createServiceAccount(me: Person, body: Record<string, unknown>): Promise<Response>;
  updateServiceAccount(me: Person, id: string, body: Record<string, unknown>): Promise<Response>;
  /** Answers only the key, the one time it is shown. */
  addServiceAccountKey(me: Person, id: string, body: Record<string, unknown>): Promise<Response>;
  linkMachineIdentity(me: Person, id: string, body: Record<string, unknown>): Promise<Response>;
  revokeCredential(me: Person, id: string, credential: string): Promise<Response>;
  /** Constellation's own sign-in, for operations with `needsPasskeys`. Throws in an app without it, which serves none of them. */
  passkeyAuth(): PasskeyAuth;
}

/** The names between braces in a path. Each is a whole part of it, from one slash to the next. */
type NamesIn<Path extends string> = string extends Path
  ? string
  : Path extends `${infer Part}/${infer Rest}`
    ? NamesIn<Part> | NamesIn<Rest>
    : Path extends `{${infer Name}}`
      ? Name
      : never;

/** A request whose address and method fit a route. Nobody has asked who sent it. */
export interface Arrived<Path extends string = string> {
  /** The request as it arrived. By the time a handler gets it, a body the route takes is already read. */
  request: Request;
  context: RequestContext;
  /** What the address has for each name in the path, decoded once and checked by its pattern. */
  params: Record<NamesIn<Path>, string>;
}

export interface Asked<Path extends string = string> extends Arrived<Path> {
  /** The JSON object that was sent, whose fields the handler checks. Empty when the route takes none. */
  body: Record<string, unknown>;
}

export interface AskedByPerson<Path extends string = string> extends Asked<Path> {
  me: Person;
}

export interface AskedByAccount<Path extends string = string> extends Asked<Path> {
  caller: MachineCaller;
  /** When the app started on it. The time limit of a `timed` route counts from here. */
  startedAt: number;
}

/** Who may use a route, checked before its handler runs. The handler checks their grants. */
type SignIn<Path extends string> =
  | { signIn: "none"; handle: (asked: Asked<Path>, services: Services) => Promise<Response> }
  | { signIn: "person"; handle: (asked: AskedByPerson<Path>, services: Services) => Promise<Response> }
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

/** The JSON object a POST takes. It is read once the caller has signed in, and anything else is refused. */
export interface Body {
  /** The most bytes it may have, never above `MAX_BODY_BYTES`, which is the limit when this is unset. */
  maxBytes?: (services: Services) => number;
  /** Gives the refusal of a broken or too large one a code: `INVALID_REQUEST` or `REQUEST_TOO_LARGE`. */
  coded?: true;
}

/** HEAD gets what GET does, without the body. A POST that reads no body has to say so. */
type Sent = { method: "GET"; body?: never } | { method: "POST"; body: Body | "none" };

/** What the app needs to answer a request: where it is sent, who may send it and what runs. */
export type Route<Path extends string = string> = SignIn<Path> &
  Sent & {
    /** As OpenAPI and the log write it: `{name}` is a part that varies. */
    path: Path;
    /** What each name in `path` may be, as a whole; flags don't count. Anything else is no such address. */
    params: Record<NamesIn<Path>, RegExp>;
    /** Throws when this installation doesn't offer it. Runs once the caller has signed in, before the body is read. */
    assertOffered?: (services: Services) => void | Promise<void>;
  };

/** What the API documents say of the headers an answer can have, by name. */
export const ANSWER_HEADERS = {
  "X-Request-Id": { required: true, description: "The app's ID for the request.", schema: { type: "string" } },
  "Retry-After": {
    description: "Seconds to wait before sending the same request again. Absent when waiting doesn't help.",
    schema: { type: "integer" },
  },
  "Set-Cookie": {
    required: true,
    description: "The session cookie, or an empty one that removes it. It is HttpOnly, and Secure except on http://localhost.",
    schema: { type: "string" },
  },
  "Content-Disposition": { required: true, description: "Says to save the file, and under which name.", schema: { type: "string" } },
};

/** What an API document says of a body. Nothing is checked with it: the handler checks what was sent, and says what is wrong with it. */
export interface Described {
  schema: z.ZodType;
  example?: object | string;
}

export interface Answer extends Described {
  description: string;
  /** Of an answer that isn't JSON. */
  contentType?: string;
  /** Beside X-Request-Id, which every answer has. */
  headers?: (keyof typeof ANSWER_HEADERS)[];
}

/** A route with what the API documents say about it. */
export type Operation<Path extends string = string> = Route<Path> &
  ({ method: "GET" } | { method: "POST"; body: Described | "none" }) & {
    id: string;
    summary: string;
    description?: string;
    /** Of the names in `path`. Without a `schema`, a document shows the pattern. */
    paramDocs?: { [Name in NamesIn<Path>]?: { description?: string; schema?: z.ZodType } };
    /** The handler reads and checks them. */
    requestHeaders?: Record<string, { description: string; pattern: RegExp }>;
    /** Only for the API document, like `requestHeaders`. Without a `schema`, a parameter is a string. */
    query?: Record<string, { description: string; required?: boolean; schema?: z.ZodType }>;
    /** Which API document lists it, "undocumented" for none yet. It grants and refuses nothing: `signIn` and the handler do. */
    audience: "public" | "workspace" | "undocumented";
    /** Only an app with `passkeys()` has this route. In any other, its address doesn't exist. */
    needsPasskeys?: true;
    /** By status. */
    answers: Record<number, Answer>;
  };

/** Checks an operation's types: a missing sign-in rule, or a name in `path` without its `params`, doesn't compile. */
export const defineOperation = <const Path extends string>(operation: Operation<Path>): Operation => operation as Operation;

export const requestId = z.string().describe("The same as the X-Request-Id header.");

// Here and in the other definitions, a schema with an `id` is listed in the API document under that name.
export const errorSchema = z.object({ error: z.string().describe("What went wrong, in words."), requestId }).meta({ id: "ErrorAnswer" });

export const errorAnswer = (description: string): Answer => ({ description, schema: errorSchema });

/** The body of a refusal with one of `codes`. */
export const refusalSchema = (codes: readonly RefusalCode[]) => {
  const meanings = Object.fromEntries(codes.map((code) => [code, REFUSALS[code][1]])) as Record<RefusalCode, string>;
  return z.object({ error: errorSchema.shape.error, code: openCodes(codes, meanings), requestId });
};

/** A code an operation refuses with, and its status where that isn't the usual one. */
export type Refused = RefusalCode | readonly [status: number, code: RefusalCode];

/** The codes that come with a Retry-After. */
const WAITS: RefusalCode[] = ["PRICES_REFRESH_TOO_SOON", "PUBLISHING_NOW"];

/** The answers of an operation that refuses with `codes`, by status. */
export function refusals(...codes: Refused[]): Record<number, Answer> {
  const withStatus = codes.map((code) => (typeof code === "string" ? ([REFUSALS[code][0], code] as const) : code));
  const byStatus = Map.groupBy(withStatus, ([status]) => status);
  return Object.fromEntries(
    [...byStatus].map(([status, refused]): [number, Answer] => {
      const codes = refused.map(([, code]) => code);
      return [
        status,
        {
          description: codes.map((code) => REFUSALS[code][1]).join(" Or: "),
          schema: refusalSchema(codes),
          ...(codes.some((code) => WAITS.includes(code)) ? { headers: ["Retry-After"] } : {}),
        },
      ];
    }),
  );
}

/** What every operation of a person that takes a body refuses with. A full database can also stop one that only reads. */
export const BODY_REFUSALS = [
  "INVALID_REQUEST",
  "SIGN_IN_REQUIRED",
  "REQUEST_TOO_LARGE",
  "UNSUPPORTED_MEDIA_TYPE",
  "STORAGE_FULL",
] as const satisfies RefusalCode[];

/** The 500 of an operation that stores something. */
export const SAVE_BROKE = errorAnswer(
  "Something went wrong, before or after it was saved. Load what it changes again before you send it again.",
);

/** What saving drafts, and publishing them, refuse when an entry's layer isn't there or can't hold it. */
export const entryRefusals = (status: 400 | 409): Refused[] =>
  (["PROJECT_NOT_FOUND", "SOURCE_NOT_FOUND", "LOCALE_NOT_USED", "ID_RETIRED", "STATE_ALREADY_SET"] as const).map((code) => [status, code]);
