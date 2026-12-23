import { parse } from "yaml";

/** Parses YAML without its warnings, which quote the file's own lines in the log. Errors still throw; `"silent"` would hide them. */
export function parseYaml(source: string): unknown {
  return parse(source, { logLevel: "error" });
}
