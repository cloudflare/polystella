#!/usr/bin/env node
import process from "node:process";
import { init } from "./init.js";

const USAGE = `Usage: polystella-constellation init <directory> [--name <worker-name>]

Writes a Constellation app for Cloudflare Workers into <directory>, ready to adapt.`;

const [command, ...args] = process.argv.slice(2);
if (command !== "init") {
  console.log(USAGE);
  process.exit(command === undefined || command === "--help" || command === "-h" ? 0 : 1);
}

let directory: string | undefined;
let name: string | undefined;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--name") name = args[++i] ?? "";
  else if (arg?.startsWith("-") || directory !== undefined) {
    console.error(`Unexpected ${arg}\n\n${USAGE}`);
    process.exit(1);
  } else directory = arg;
}
if (directory === undefined) {
  console.error(USAGE);
  process.exit(1);
}

try {
  const files = init(directory, { name });
  console.log(
    `Created ${directory}:\n${files.map((file) => `  ${file}`).join("\n")}\n\nNext: open ${directory}/README.md and follow "Set up".`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
