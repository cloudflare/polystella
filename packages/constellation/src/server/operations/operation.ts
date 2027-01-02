import * as z from "zod";
import type { Capacity } from "../../capacity/capacity.js";
import type { Credential, Person, ServiceAccount } from "../../model.js";
import type { TranslationLimits } from "../../translation/limits.js";
import type { SnapshotStore } from "../ports.js";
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
  /** Set when the installation shares its AI capacity. */
  capacity: Capacity | undefined;
  /** Every model offered. */
  modelIds: string[];
  /** What one translation request may hold and how long it may take in this installation. */
  requestLimits: TranslationLimits;
  /** A release's glossaries: the one named, or else the pinned or newest. */
  bundle(asked: Omit<AskedByAccount, "params"> & { params: { project: string; source: string; release?: string } }): Promise<Response>;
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
interface Body {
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
    assertOffered?: (services: Services) => void;
  };

interface Answer {
  description: string;
  schema: z.ZodType;
}

/** A route with what the API documents say about it. */
export type Operation<Path extends string = string> = Route<Path> & {
  id: string;
  /** Which API document lists it. It grants and refuses nothing: `signIn` and the handler do. */
  audience: "public" | "workspace";
  /** By status. */
  answers: Record<number, Answer>;
};

/** Checks a route's types: a missing sign-in rule, or a name in `path` without its `params`, doesn't compile. */
export const defineRoute = <const Path extends string>(route: Route<Path>): Route => route as Route;

/** `defineRoute` for an operation. */
export const defineOperation = <const Path extends string>(operation: Operation<Path>): Operation => operation as Operation;

const errorSchema = z.object({
  error: z.string().describe("What went wrong, in words."),
  requestId: z.string().describe("The same as the X-Request-Id header."),
});

export const errorAnswer = (description: string): Answer => ({ description, schema: errorSchema });
