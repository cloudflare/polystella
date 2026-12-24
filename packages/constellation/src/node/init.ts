import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
// Also a valid npm name. 53, not the 63 Workers allow, so the bucket "<name>-snapshots" fits R2's 63.
const APP_NAME = /^[a-z0-9](?:[a-z0-9-]{0,51}[a-z0-9])?$/;
export const TARGETS = ["workers", "node"] as const;

export interface InitOptions {
  /** App name; defaults to the directory name. */
  name?: string | undefined;
  /** Where the app runs: Cloudflare Workers (default) or a Node server. */
  target?: (typeof TARGETS)[number] | undefined;
}

const appNameFrom = (directory: string): string =>
  basename(resolve(directory))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

function filesIn(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesIn(join(directory, entry.name)) : [join(directory, entry.name)],
  );
}

const versionIn = (manifest: string): string => (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version;

/** Writes a Constellation app for `target` into `directory`, which must be empty or missing. Returns the files written. */
export function init(directory: string, options: InitOptions = {}): string[] {
  const { target = "workers" } = options;
  if (!(TARGETS as readonly string[]).includes(target)) throw new Error(`“${target}” isn't a target: use ${TARGETS.join(" or ")}.`);
  const name = options.name ?? appNameFrom(directory);
  if (!APP_NAME.test(name)) {
    throw new Error(`“${name}” can't be an app name: use lowercase letters, digits and dashes (up to 53). Pass --name to pick one.`);
  }
  const existed = existsSync(directory);
  if (existed && !statSync(directory).isDirectory()) throw new Error(`${directory} isn't a directory`);
  if (existed && readdirSync(directory).length > 0) throw new Error(`${directory} isn't empty`);

  // The app imports Core's providers, from the same Core this package was built with.
  const core = join(createRequire(import.meta.url).resolve("@cloudflare/polystella-core"), "../../package.json");
  const values: Record<string, string> = {
    name,
    version: versionIn(join(packageRoot, "package.json")),
    coreVersion: versionIn(core),
    date: new Date().toISOString().slice(0, 10),
  };
  try {
    for (const part of ["common", target]) cpSync(join(packageRoot, "template", part), directory, { recursive: true });
    // npm drops .gitignore files from published packages, so the template ships it without the dot.
    renameSync(join(directory, "gitignore"), join(directory, ".gitignore"));
    const files = filesIn(directory);
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      writeFileSync(
        file,
        content.replace(/\{\{(name|version|coreVersion|date)\}\}/g, (_, key: string) => values[key] ?? ""),
      );
    }
    return files.map((file) => relative(directory, file).replaceAll(sep, "/")).sort();
  } catch (error) {
    // Leave the directory as it was, so a rerun isn't refused as "not empty".
    rmSync(directory, { recursive: true, force: true });
    if (existed) mkdirSync(directory);
    throw error;
  }
}
