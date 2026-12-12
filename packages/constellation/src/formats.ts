import type { Entity } from "./changes.js";
import { ALL_LOCALES, SHARED, type Scope, type Workspace } from "./model.js";
import { type Release, buildBundle } from "./releases.js";

export interface ExportFile {
  name: string;
  contentType: string;
  content: string;
}

/** A file format the team can export to or import from. Deployments add their own next to the built-ins. */
export interface GlossaryFormat {
  id: string;
  label: string;
  /** One site and locale as published. */
  export?: ((input: { workspace: Workspace; releases: Release[]; site: string; locale: string }) => ExportFile) | undefined;
  /**
   * Entities to add to the draft. `target` is the layer the user picked; formats that carry their own layers may ignore it.
   * `workspace` is the draft view, so matching existing entries makes a re-import update them instead of duplicating.
   */
  import?: ((input: { content: string; target: Scope; workspace: Workspace }) => Entity[]) | undefined;
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

// YAML treats these as non-printable or as line breaks, while JSON leaves them raw.
const yamlScalar = (value: string | number | boolean | null): string =>
  JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029\ufffe\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

// JSON strings are valid YAML double-quoted scalars, so quoting every string sidesteps YAML's implicit typing.
function toYaml(value: Json, indent = ""): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return " []";
    return value.map((item) => `\n${indent}-${toYaml(item, `${indent}  `).replace(/^\n\s*/, " ")}`).join("");
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return " {}";
    return entries.map(([key, item]) => `\n${indent}${yamlScalar(key)}:${toYaml(item, `${indent}  `)}`).join("");
  }
  return ` ${yamlScalar(value)}`;
}

export const polystellaYaml: GlossaryFormat = {
  id: "polystella-yaml",
  label: "PolyStella glossary (YAML)",
  export({ workspace, releases, site, locale }) {
    const release = Math.max(0, ...releases.filter((r) => r.site === site).map((r) => r.number));
    const glossary = buildBundle(workspace, releases, site, release).locales[locale];
    if (!glossary) throw new Error(`${site} doesn't use ${locale}`);
    return {
      name: `${site}-${locale}.yaml`,
      contentType: "application/yaml",
      content: `# ${site} release ${release}, ${locale}\n${toYaml(glossary as unknown as Json).trimStart()}\n`,
    };
  },
};

interface TerminologyFile {
  locale: string;
  terms: { source: string; translation: string; matchCase?: boolean; warning?: string }[];
}

/** One layer's terms. Importing matches existing terms in the layer, so a re-import updates instead of duplicating. */
export const terminologyJson: GlossaryFormat = {
  id: "terminology-json",
  label: "Terminology (JSON)",
  export({ workspace, site, locale }) {
    if (site !== SHARED && !workspace.sites[site]) throw new Error(`No site called ${site}`);
    const terms = workspace.terms.filter((t) => t.scope.site === site && t.scope.locale === locale);
    const file: TerminologyFile = {
      locale,
      terms: terms.map((t) => ({
        source: t.source,
        translation: t.translation,
        matchCase: t.matchCase,
        ...(t.warning ? { warning: t.warning } : {}),
      })),
    };
    return { name: `${site}-${locale}-terminology.json`, contentType: "application/json", content: `${JSON.stringify(file, null, 2)}\n` };
  },
  import({ content, target, workspace }) {
    if (target.locale === ALL_LOCALES) throw new Error("Pick a locale to import terminology into");
    const file = JSON.parse(content) as Partial<TerminologyFile>;
    if (!Array.isArray(file.terms)) throw new Error('Expected { "locale": "…", "terms": [{ "source": "…", "translation": "…" }] }');
    if (file.locale !== undefined && file.locale !== target.locale)
      throw new Error(`This file is for ${file.locale}, not ${target.locale}`);
    const existing = workspace.terms.filter((t) => t.scope.site === target.site && t.scope.locale === target.locale);
    return file.terms.map((t, i): Entity => {
      if (typeof t?.source !== "string" || typeof t.translation !== "string")
        throw new Error(`Term ${i + 1} needs a source and a translation`);
      const match = existing.find((e) => e.source.toLowerCase() === t.source.toLowerCase());
      return {
        kind: "term",
        value: {
          id: match?.id ?? crypto.randomUUID(),
          scope: target,
          source: t.source,
          translation: t.translation,
          matchCase: t.matchCase === true,
          warning: typeof t.warning === "string" && t.warning !== "" ? t.warning : undefined,
        },
      };
    });
  },
};

export const builtInFormats: GlossaryFormat[] = [polystellaYaml, terminologyJson];
