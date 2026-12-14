import { type Entity, type GlossaryFormat, localeGlossary, sameScope } from "@cloudflare/polystella-constellation";

/**
 * An example format: a Do not translate list as plain text, one term per line.
 * Copy it to read and write your own files, then add it to `formats` in src/worker.ts.
 */
export const plainTextDoNotTranslate: GlossaryFormat = {
  id: "dnt-text",
  label: "Do not translate (plain text, one term per line)",
  export({ workspace, site, locale }) {
    const terms = localeGlossary(workspace, site, locale).doNotTranslate.map((entry) => (typeof entry === "string" ? entry : entry.term));
    return {
      name: `${site}-${locale}-do-not-translate.txt`,
      contentType: "text/plain",
      content: terms.map((term) => `${term}\n`).join(""),
    };
  },
  import({ content, target, workspace }) {
    // Matching existing entries makes a re-import update them instead of adding duplicates.
    const existing = workspace.dnt.filter((entry) => sameScope(entry.scope, target) && entry.action === "add");
    const terms = new Set(
      content
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );
    return [...terms].map((term): Entity => ({
      kind: "dnt",
      value: {
        id: existing.find((entry) => entry.term.toLowerCase() === term.toLowerCase())?.id ?? crypto.randomUUID(),
        scope: target,
        term,
        matchCase: false,
        action: "add",
      },
    }));
  },
};
