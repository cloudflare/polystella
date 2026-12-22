import {
  type Entity,
  type GlossaryFormat,
  ignoresCase,
  localeGlossary,
  sameScope,
  termsOverlap,
} from "@cloudflare/polystella-constellation";

/**
 * An example format: a Do not translate list as plain text, one term per line.
 * Copy it to read and write your own files, then add it to `formats` in your server entry (src/worker.ts or src/server.ts).
 */
export const plainTextDoNotTranslate: GlossaryFormat = {
  id: "dnt-text",
  label: "Do not translate (plain text, one term per line)",
  export({ workspace, project, locale }) {
    const terms = localeGlossary(workspace, project, locale).doNotTranslate.map((entry) =>
      typeof entry === "string" ? entry : entry.term,
    );
    return {
      name: `${project}-${locale}-do-not-translate.txt`,
      contentType: "text/plain",
      content: terms.map((term) => `${term}\n`).join(""),
    };
  },
  import({ content, target, workspace }) {
    // Matching existing entries makes a re-import update them, keeping their settings, instead of adding duplicates.
    const existing = workspace.dnt.filter((entry) => sameScope(entry.scope, target));
    const terms = new Set(
      content
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );
    const updated = new Set<string>();
    return [...terms].flatMap((term): Entity[] => {
      // An entry matches the line it can match the same text as, so an exact "API" and "api" stay two entries.
      const match =
        existing.find((entry) => entry.term === term) ??
        existing.find((entry) => termsOverlap(entry.term, ignoresCase(entry), term, false));
      if (match && updated.has(match.id)) return [];
      if (match) updated.add(match.id);
      return [{ kind: "dnt", value: { id: crypto.randomUUID(), ...match, scope: target, term } }];
    });
  },
};
