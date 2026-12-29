import { canDeliver } from "../../src/index.js";
import type { ConstellationOverview } from "../../src/server/index.js";
import type { DraftsPreview, SourcePreview } from "../../src/server/preview.js";
import { plural } from "./describe";
import { HttpError, messageOf } from "./sync";

/** What a preview says when nothing is ticked, which needs no question. */
export const NOTHING: DraftsPreview = {
  publish: null,
  request: null,
  discarded: [],
  titles: [],
  conflicts: [],
  sources: [],
  lines: [],
  unchanged: [],
};

/** One question to the server. A new object is a new question, also with the same body. */
export interface Question {
  body: object;
}

export type Reply<T> = { question: Question } & ({ answer: T } | { error: unknown });

export interface Asking<T> {
  /** Milliseconds to wait first. */
  delay: number;
  ask: (body: object, signal: AbortSignal) => Promise<T>;
  /** What on screen the question is about, and what loads that again. */
  state: object | null;
  reload: () => Promise<object | null>;
  /** The body a 409 last reloaded for. One object for each screen, kept from question to question. */
  reloaded: { body: string | null };
}

/**
 * Asks `question` and gives the reply to `done`, unless the returned function runs before that. A 409 means the screen is
 * behind, so it reloads first: a new state is a new question, and only without one is the refusal the reply. It reloads
 * once for the same body until there is a reply, or a refusal that stays would go round.
 */
export function put<T>(
  question: Question,
  { delay, ask, state, reload, reloaded }: Asking<T>,
  done: (reply: Reply<T>) => void,
): () => void {
  const stop = new AbortController();
  const reply = (r: Reply<T>) => {
    if (stop.signal.aborted) return;
    reloaded.body = null;
    done(r);
  };
  const refused = async (error: unknown) => {
    const body = JSON.stringify(question.body);
    const behind = error instanceof HttpError && error.status === 409 && reloaded.body !== body;
    if (behind && !stop.signal.aborted) {
      reloaded.body = body;
      const now = await reload();
      if (now !== null && now !== state) return;
    }
    reply({ question, error });
  };
  const timer = setTimeout(() => {
    ask(question.body, stop.signal).then((answer) => reply({ question, answer }), refused);
  }, delay);
  return () => {
    clearTimeout(timer);
    stop.abort();
  };
}

/** What the button does to the ticked changes, as the server divides them. */
export function actionText({ publish, request }: Pick<DraftsPreview, "publish" | "request">): string {
  if (!publish && !request) return "Publish";
  if (publish?.removes?.blockedBy.length) return "Blocked by a pending request";
  if (publish && request)
    return `Publish ${publish.drafts.length.toLocaleString("en")}, request ${request.drafts.length.toLocaleString("en")}`;
  return publish
    ? `Publish ${plural(publish.drafts.length, "change")}`
    : `Request approval for ${plural(request?.drafts.length ?? 0, "change")}`;
}

/** The release note until someone writes their own: the first few titles, and how many more there are. */
export function noteFor({ publish, request, titles }: DraftsPreview): string {
  const more = (publish?.drafts.length ?? 0) + (request?.drafts.length ?? 0) - titles.length;
  return `${titles.join(", ")}${more > 0 ? ` and ${more.toLocaleString("en")} more` : ""}`;
}

/** A source that gets a release but stays on its pin. */
export interface PinWarning {
  project: string;
  source: string;
  pin: number;
  next: number;
  /** This person can move the pin along. */
  movable: boolean;
}

export const pinWarnings = (
  sources: SourcePreview[],
  { sourceDelivery, me, retiredSources }: Pick<ConstellationOverview, "sourceDelivery" | "me" | "retiredSources">,
): PinWarning[] =>
  sources.flatMap(({ project, source, release }) => {
    const pin = sourceDelivery.find((d) => d.project === project && d.source === source)?.pin ?? null;
    if (!release || pin === null) return [];
    return [{ project, source, pin, next: release.number, movable: canDeliver(me.grants, project, source, retiredSources) }];
  });

/** What a person read before pressing the button. */
export interface Shown {
  answer: DraftsPreview;
  pins: PinWarning[];
}

/** Everything a person could read there, so without the fingerprint. */
const readable = ({ answer: { publish, ...rest }, pins }: Shown): string =>
  JSON.stringify([rest, publish && { ...publish, fingerprint: "" }, pins]);

/**
 * Publishes what `shown` says. When someone else published in between, it looks again once, and publishes that only if it
 * reads the same. `send` answers the error of a refused publish, or null. Resolves to the error left, or null once published.
 */
export async function publishShown(
  shown: Shown,
  send: (answer: DraftsPreview) => Promise<unknown>,
  lookAgain: () => Promise<Shown | null>,
): Promise<string | null> {
  const refused = await send(shown.answer);
  if (refused === null) return null;
  if (refused instanceof HttpError && refused.code === "PUBLISHED_SINCE") {
    const now = await lookAgain();
    if (now && readable(now) === readable(shown)) {
      const again = await send(now.answer);
      return again === null ? null : messageOf(again);
    }
  }
  return messageOf(refused);
}
