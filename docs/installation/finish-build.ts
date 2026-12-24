import { createHash } from "node:crypto";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { AstroIntegration } from "astro";

/** Files for a public website. They name its address, which an installation doesn't have. */
const WEBSITE_ONLY = ["_headers", "nimbus-api"];

/** Hashes of every inline block of one kind: Astro's own CSP option leaves some of Nimbus's out. */
const hashes = (html: string, tag: "script" | "style"): string =>
  [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "g"))]
    .flatMap(([, body]) => (body ? [`'sha256-${createHash("sha256").update(body).digest("base64")}'`] : []))
    .join(" ");

/** The browser may only load from and call this installation, so a typed key can't be sent anywhere else. */
function policy(html: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' ${hashes(html, "script")}`,
    `style-src 'self' ${hashes(html, "style")}`,
    // Highlighted code and method colours are style attributes.
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

export function finishInstallationBuild(): AstroIntegration {
  return {
    name: "finish-installation-build",
    hooks: {
      "astro:build:done": async ({ dir }) => {
        const root = fileURLToPath(dir);
        for (const name of WEBSITE_ONLY) await rm(join(root, name), { recursive: true, force: true });
        for (const name of await readdir(root, { recursive: true })) {
          if (!name.endsWith(".html")) continue;
          const file = join(root, name);
          const html = await readFile(file, "utf8");
          if (!html.includes("<head>")) throw new Error(`${name} has no <head> to put the security policy in`);
          // First in the head, because a policy only covers what comes after it.
          const meta = `<head><meta http-equiv="content-security-policy" content="${policy(html)}">`;
          await writeFile(file, html.replace("<head>", meta));
        }
      },
    },
  };
}
