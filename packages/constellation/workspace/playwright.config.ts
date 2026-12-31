import { defineConfig, devices } from "@playwright/test";

const NODE = "http://127.0.0.1:4331";
const WORKERD = "http://127.0.0.1:4332";
// Screens must not call out, so any `fetch` in server code stops the Node server, even one that is caught.
const NO_FETCH = "globalThis.fetch=(input)=>{console.error('Server code called fetch:',String(input.url??input));process.exit(1)}";

// The servers run the production builds, so build both first (the `test:workspace` script does).
export default defineConfig({
  testDir: "./tests",
  outputDir: "./test-results",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  reporter: [[process.env.CI ? "github" : "list"], ["html", { open: "never", outputFolder: "./playwright-report" }]],
  use: { ...devices["Desktop Chrome"], serviceWorkers: "block", trace: "retain-on-failure" },
  projects: [
    { name: "node", use: { baseURL: NODE } },
    { name: "workerd", use: { baseURL: WORKERD } },
  ],
  webServer: [
    {
      command: `node --import "data:text/javascript,${NO_FETCH}" dist/node/server/entry.mjs`,
      env: { HOST: "127.0.0.1", PORT: new URL(NODE).port },
      url: NODE,
    },
    {
      // --ignore-lock also stops Astro from moving the server to the background when an AI agent runs it.
      command: `astro preview --config astro.cloudflare.config.mjs --host 127.0.0.1 --port ${new URL(WORKERD).port} --ignore-lock`,
      url: WORKERD,
    },
  ],
});
