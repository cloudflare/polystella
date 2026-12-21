import { type Entity, type GlossaryFormat, localeGlossary, sameScope } from "@cloudflare/polystella-constellation";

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
    const existing = workspace.dnt.filter((entry) => sameScope(entry.scope, target) && entry.action === "add");
    const terms = new Set(
      content
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );
    return [...terms].map((term): Entity => {
      const match = existing.find((entry) => entry.term.toLowerCase() === term.toLowerCase());
      return { kind: "dnt", value: { id: crypto.randomUUID(), matchCase: false, ...match, scope: target, term, action: "add" } };
    });
  },
};
