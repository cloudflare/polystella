import { type Glossary, type GlossaryInflectionRules, parseGlossaryBundle } from "@cloudflare/polystella-core";
import { defaultLocalesKey } from "../releases.js";
import type { SnapshotStore } from "../server/ports.js";
import type { SqlDatabase } from "../server/sql.js";
import { loadServedRelease } from "../server/store.js";
import { TranslationRequestError } from "./request.js";

export interface PublishedGlossary {
  glossary: Glossary;
  inflectionRules: GlossaryInflectionRules | undefined;
}

/** The release one request uses for all its locales. */
export interface PublishedRelease {
  /** Null when the content source has no release yet. */
  number: number | null;
  /** The locale the content source is written in, as its preferred translations were published. */
  contentLocale: string | undefined;
  byLocale: Map<string, PublishedGlossary>;
}

/**
 * Reads the content source's release once: the pinned one, or else its latest. `contentLocale` is today's setting, used
 * where no release says what it was.
 */
export async function loadPublishedRelease(
  { db, snapshots }: { db: SqlDatabase; snapshots: SnapshotStore },
  { project, source }: { project: string; source: string },
  contentLocale: string | undefined,
): Promise<PublishedRelease> {
  const { number, release } = await loadServedRelease(db, { project, source });
  if (!release && number === null) return { number: null, contentLocale, byLocale: new Map() };
  const unavailable = (reason: string, cause?: unknown): never => {
    throw new TranslationRequestError("GLOSSARY_UNAVAILABLE", "The published glossary can't be read, so nothing was translated", {
      cause: new Error(`Release ${release?.number ?? number} of ${project}/${source} ${reason}`, { cause }),
    });
  };
  if (!release) return unavailable("is pinned but doesn't exist");
  const [bundle, defaults] = await Promise.all([snapshots.get(release.snapshot), snapshots.get(defaultLocalesKey(release.snapshot))]).catch(
    (error: unknown) => unavailable("couldn't be loaded", error),
  );
  if (bundle === null) return unavailable("has no stored file");
  const read = (body: string): [unknown, [string, PublishedGlossary][]] => {
    try {
      const raw: unknown = JSON.parse(body);
      const { locales, inflectionRules } = parseGlossaryBundle(raw, "release");
      return [raw, Object.entries(locales).map(([locale, glossary]) => [locale, { glossary, inflectionRules }])];
    } catch {
      // Core's message names glossary entries, so it stays out of the log.
      return unavailable("isn't a valid glossary");
    }
  };
  const [, own] = read(bundle);
  // A release published before these files existed.
  if (defaults === null) return { number: release.number, contentLocale, byLocale: new Map(own) };
  const [raw, others] = read(defaults);
  const { sourceLocale } = raw as { sourceLocale?: unknown };
  return {
    number: release.number,
    contentLocale: typeof sourceLocale === "string" ? sourceLocale : undefined,
    byLocale: new Map([...others, ...own]),
  };
}
