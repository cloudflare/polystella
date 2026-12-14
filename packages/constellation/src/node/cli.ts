#!/usr/bin/env node
import process from "node:process";
import { TARGETS, init } from "./init.js";

const USAGE = `Usage: polystella-constellation init <directory> [--target <workers|node>] [--name <app-name>]

Writes a Constellation app into <directory>, ready to adapt:
  --target workers  Cloudflare Workers with D1, R2 and Access (default)
  --target node     A Node 24 server with SQLite, files on disk, and passkey or Access sign-in`;

const [command, ...args] = process.argv.slice(2);
if (command !== "init") {
  console.log(USAGE);
  process.exit(command === undefined || command === "--help" || command === "-h" ? 0 : 1);
}

let directory: string | undefined;
let name: string | undefined;
let target: (typeof TARGETS)[number] = "workers";
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--name") name = args[++i] ?? "";
  else if (arg === "--target") {
    const value = args[++i];
    const known = TARGETS.find((t) => t === value);
    if (known === undefined) {
      console.error(`--target must be ${TARGETS.join(" or ")}\n\n${USAGE}`);
      process.exit(1);
    }
    target = known;
  } else if (arg?.startsWith("-") || directory !== undefined) {
    console.error(`Unexpected ${arg}\n\n${USAGE}`);
    process.exit(1);
  } else directory = arg;
}
if (directory === undefined) {
  console.error(USAGE);
  process.exit(1);
}

try {
  const files = init(directory, { name, target });
  console.log(
    `Created ${directory}:\n${files.map((file) => `  ${file}`).join("\n")}\n\nNext: open ${directory}/README.md and follow "Set up".`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
