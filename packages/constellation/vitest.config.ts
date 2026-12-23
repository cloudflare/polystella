import { defineConfig } from "vitest/config";

// Every request prints a log line; show them only for a failing test.
export default defineConfig({ test: { silent: "passed-only" } });
