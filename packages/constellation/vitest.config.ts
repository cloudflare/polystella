import { configDefaults, defineConfig } from "vitest/config";

// Every request prints a log line; show them only for a failing test.
// `workspace/` holds Playwright tests, which `test:workspace` runs.
export default defineConfig({ test: { silent: "passed-only", exclude: [...configDefaults.exclude, "workspace/**"] } });
