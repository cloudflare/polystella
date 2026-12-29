import type { Entity } from "./changes.js";
import { DEFAULT_SOURCE, type Scope, type Workspace } from "./model.js";
import { type Release, buildBundle, latestRelease } from "./releases.js";

export interface ExportFile {
  name: string;
  contentType: string;
  content: string;
}

/**
 * A file format the team can export to or import from. Deployments add their own next to the built-ins.
 *
 * `workspace` has every project, but only the entries of the shared lists and of one project: the `project` you export, or
 * the project of `target` when you import. An export sees the published entries, an import sees them with the drafts
 * applied. If `import` returns an entry for a layer of another project, it runs again with that project's entries too, and
 * only what it returns the last time is saved. So a file with its own layers should return an entry for every layer it
 * names, also where it found no match.
 */
export interface GlossaryFormat {
  id: string;
  label: string;
  /** One project's default source and locale as published. */
  export?: ((input: { workspace: Workspace; releases: Release[]; project: string; locale: string }) => ExportFile) | undefined;
  /**
   * Entities to add to the draft. `target` is the layer the user picked; formats that carry their own layers may ignore it.
   * Matching existing entries in `workspace` makes a re-import update them instead of duplicating.
   * It also runs again for the same file when someone saves or publishes meanwhile.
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
  export({ workspace, releases, project, locale }) {
    const release = latestRelease(releases, project, DEFAULT_SOURCE);
    const glossary = buildBundle(workspace, releases, project, DEFAULT_SOURCE, release).locales[locale];
    if (!glossary) throw new Error(`${project} doesn't use ${locale}`);
    return {
      name: `${project}-${locale}.yaml`,
      contentType: "application/yaml",
      content: `# ${project} release ${release}, ${locale}\n${toYaml(glossary as unknown as Json).trimStart()}\n`,
    };
  },
};

export const builtInFormats: GlossaryFormat[] = [polystellaYaml];
