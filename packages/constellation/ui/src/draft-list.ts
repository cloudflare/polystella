import { HEADLINES_AT_ONCE } from "../../src/labels.js";
import type { DraftList, Headline } from "../../src/server/drafts.js";
import { type Sync, messageOf } from "./sync";

type Ask = Sync["ask"];

/** The list as it is on screen. An error leaves the last list there. */
export interface Loaded {
  list: DraftList | null;
  error: string | null;
}

/**
 * Loads the list each time the returned function runs, and resolves to it, or to null when that failed. An answer that
 * comes after a newer one is dropped. The same drafts keep the same object, so nothing is drawn or asked again.
 */
export function listLoader(ask: Ask, show: (loaded: Loaded) => void): () => Promise<DraftList | null> {
  let issued = 0;
  let applied = 0;
  let list: DraftList | null = null;
  let text = "";
  return async () => {
    const turn = ++issued;
    try {
      const answer = await ask<DraftList>("/api/drafts");
      if (turn < applied) return list;
      applied = turn;
      const now = JSON.stringify(answer);
      if (now !== text) [text, list] = [now, answer];
      show({ list, error: null });
      return list;
    } catch (e) {
      if (turn < applied) return list;
      applied = turn;
      show({ list, error: messageOf(e) });
      return null;
    }
  };
}

/**
 * Asks for the headlines of the drafts (`[ref, version]`) that `known` lacks or has in another version, and gives each
 * answer to `add`. Resolves false when a draft turns out to be gone or newer, so the list is behind.
 */
export async function loadHeadlines(
  ask: Ask,
  drafts: (readonly [ref: string, version: string])[],
  known: ReadonlyMap<string, Headline>,
  add: (headlines: Headline[]) => void,
  signal: AbortSignal,
): Promise<boolean> {
  const wanted = drafts.filter(([ref, version]) => known.get(ref)?.version !== version);
  let current = true;
  for (let i = 0; i < wanted.length; i += HEADLINES_AT_ONCE) {
    const some = wanted.slice(i, i + HEADLINES_AT_ONCE);
    const { headlines } = await ask<{ headlines: Headline[] }>("/api/drafts/headlines", { refs: some.map(([ref]) => ref) }, signal);
    signal.throwIfAborted();
    add(headlines);
    const versions = new Map(headlines.map((h) => [h.ref, h.version]));
    current &&= some.every(([ref, version]) => versions.get(ref) === version);
  }
  return current;
}
