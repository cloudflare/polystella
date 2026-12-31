#!/usr/bin/env node
// Generates a TypeScript client from an API document with Forge: `node scripts/generate-client.mjs <document.json> <folder>`.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const forge = path.join(path.dirname(createRequire(import.meta.url).resolve("@cloudflare/forge/package.json")), "bin/forge.cjs");

// Changes to Forge's `_/transport.ts`, the only generated file this touches. Forge always requires a token and sends it: left
// out, the host's fetch, cookies or sign-in do the signing in. Remove those three once Forge supports a client without a token.
// `HeadersInit` is only in the DOM's types, so without this the client doesn't type-check with Node's alone.
export const TRANSPORT_CHANGES = [
  {
    name: "the required `token` option",
    expected: `  /**
   * The API token, sent as \`Authorization: Bearer <token>\`.
   */
  token: string;
`,
    replacement: `  /**
   * The API token, sent as \`Authorization: Bearer <token>\`. Left out, the client
   * sends no \`Authorization\` header of its own.
   */
  token?: string | undefined;
`,
  },
  {
    name: "the check that refuses a missing or empty token",
    expected: `    if (typeof options?.token !== 'string' || options.token === '') {
      throw new TypeError('createClient: token is required');
    }
`,
    replacement: `    if (options?.token !== undefined && (typeof options.token !== 'string' || options.token === '')) {
      throw new TypeError('createClient: token must be a non-empty string, or left out');
    }
`,
  },
  {
    name: "the line that sends the token",
    expected: `    headers.set('authorization', \`Bearer \${this.#options.token}\`);
`,
    replacement: `    if (this.#options.token !== undefined) {
      headers.set('authorization', \`Bearer \${this.#options.token}\`);
    }
`,
  },
  {
    name: "the type of the client's `headers`",
    expected: `   * Headers sent with every request.
   */
  headers?: HeadersInit;
`,
    replacement: `   * Headers sent with every request.
   */
  headers?: NonNullable<RequestInit['headers']>;
`,
  },
  {
    name: "the type of a call's `headers`",
    expected: `   * Headers sent with the request, which replace those of the client.
   */
  headers?: HeadersInit;
`,
    replacement: `   * Headers sent with the request, which replace those of the client.
   */
  headers?: NonNullable<RequestInit['headers']>;
`,
  },
];

/** Forge's `_/transport.ts` with TRANSPORT_CHANGES made. Throws when the file isn't the one they were written for. */
export function changeTransport(source) {
  let changed = source;
  let rest = source;
  for (const { name, expected, replacement } of TRANSPORT_CHANGES) {
    const parts = changed.split(expected);
    if (parts.length !== 2) {
      throw new Error(`Forge's _/transport.ts changed: expected ${name} once, found it ${parts.length - 1} times:\n${expected}`);
    }
    changed = parts.join(replacement);
    rest = rest.replace(expected, "");
  }
  // Another use of the token would have none of the guards above, and another `HeadersInit` would break Node's types.
  const other = /^.*(\.token\b|authorization|\bHeadersInit\b).*$/im.exec(rest);
  if (other) {
    throw new Error(`Forge's _/transport.ts changed: this line uses the token or HeadersInit, and no change covers it:\n${other[0]}`);
  }
  return changed;
}

/** Where a document says `format: date-time` or `date`. Forge types these as `Temporal`, which Node 24 doesn't have. */
function dates(node, at = "#") {
  if (typeof node !== "object" || node === null) return [];
  const own = node.format === "date-time" || node.format === "date" ? [`${at} (${node.format})`] : [];
  return [...own, ...Object.entries(node).flatMap(([key, value]) => dates(value, `${at}/${key}`))];
}

/** Runs the pinned Forge, without TRANSPORT_CHANGES. */
export function runForge(document, out) {
  const args = [forge, "generate", "--input", path.resolve(document), "--target", "ts", "--out", out];
  const result = spawnSync(process.execPath, args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Forge failed:\n${result.error?.message ?? result.stderr}`);
}

function refuseUsed(out) {
  if (existsSync(out) && readdirSync(out).length > 0) throw new Error(`${out} isn't empty: delete it first`);
}

/** Writes the client of the JSON document `document` into `out`, which must be empty or not exist. */
export function generateClient(document, out) {
  // A file Forge no longer writes would otherwise stay in the client.
  refuseUsed(out);
  const found = dates(JSON.parse(readFileSync(document, "utf8")));
  if (found.length > 0) {
    throw new Error(`${document} has date formats, which the client can't read on Node 24. Use a plain string:\n${found.join("\n")}`);
  }
  // Generated aside, so a failure never leaves a half-made client in `out`.
  const temporary = mkdtempSync(path.join(tmpdir(), "constellation-client-"));
  try {
    runForge(document, temporary);
    const transport = path.join(temporary, "_", "transport.ts");
    writeFileSync(transport, changeTransport(readFileSync(transport, "utf8")));
    // Again, for files that appeared meanwhile. `force: false` below still never overwrites one.
    refuseUsed(out);
    mkdirSync(out, { recursive: true });
    for (const name of readdirSync(temporary)) {
      cpSync(path.join(temporary, name), path.join(out, name), { recursive: true, force: false, errorOnExist: true });
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

// Real paths, or running it through a link would do nothing and still succeed.
const entry = process.argv[1];
if (entry && existsSync(entry) && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  const [document, out, ...more] = process.argv.slice(2);
  if (document === undefined || out === undefined || more.length > 0) {
    console.error("Usage: node scripts/generate-client.mjs <document.json> <folder>");
    process.exit(2);
  }
  try {
    generateClient(document, out);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
