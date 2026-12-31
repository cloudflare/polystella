import * as z from "zod";
import type { Credential, Person, ServiceAccount } from "../../model.js";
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
  bundle(caller: MachineCaller, context: RequestContext, project: string, source: string, release?: string): Promise<Response>;
}

/** The names between braces in a path. */
type NamesIn<Path extends string> = string extends Path
  ? string
  : Path extends `${string}{${infer Name}}${infer Rest}`
    ? Name | NamesIn<Rest>
    : never;

interface Asked<Path extends string> {
  /** The request as it arrived. */
  request: Request;
  context: RequestContext;
  /** What the path has for each name, as it was sent: never decoded. */
  params: Record<NamesIn<Path>, string>;
}

interface Answer {
  description: string;
  schema: z.ZodType;
}

/** Who may call an operation, checked before its handler runs. The handler checks their grants. */
type SignIn<Path extends string> =
  | { signIn: "none"; handle: (asked: Asked<Path>, services: Services) => Promise<Response> }
  | { signIn: "person"; handle: (asked: Asked<Path> & { me: Person }, services: Services) => Promise<Response> }
  | { signIn: "serviceAccount"; handle: (asked: Asked<Path> & { caller: MachineCaller }, services: Services) => Promise<Response> };

/** One thing a caller can ask for: how a request reaches it, who may, and what it answers. */
export type Operation<Path extends string = string> = SignIn<Path> & {
  id: string;
  /** Only GET so far. Before a POST can move here, whatever calls `handle` has to check its body as `readJson` does. */
  method: "GET";
  /** As OpenAPI and the log write it: `{name}` is a part that varies. */
  path: Path;
  /** What each name in `path` may be, as a whole; flags don't count. Anything else is no such path. */
  params: Record<NamesIn<Path>, RegExp>;
  /** Whether HEAD gets this answer too. Unset, it gets a 404. */
  head?: true;
  /** Which API document lists it. It grants and refuses nothing: `signIn` and the handler do. */
  audience: "public" | "workspace";
  /** By status. */
  answers: Record<number, Answer>;
};

/** Checks an operation's types: a missing sign-in rule, or a name in `path` without its `params`, doesn't compile. */
export const defineOperation = <const Path extends string>(operation: Operation<Path>): Operation => operation as Operation;

const errorSchema = z.object({
  error: z.string().describe("What went wrong, in words."),
  requestId: z.string().describe("The same as the X-Request-Id header."),
});

export const errorAnswer = (description: string): Answer => ({ description, schema: errorSchema });
