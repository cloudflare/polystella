// The API reference every Constellation installation serves at /reference/, with Try it.
import nimbus, { defineConfig as defineNimbusConfig } from "@cloudflare/nimbus-docs";
import { defineConfig } from "astro/config";
import icon from "astro-icon";

import { finishInstallationBuild } from "./finish-build.ts";

export default defineConfig({
  base: "/reference",
  outDir: "../../packages/constellation/dist/ui/reference",
  output: "static",
  integrations: [
    icon({ iconDir: "src/components" }),
    nimbus(
      defineNimbusConfig({
        // Only for links Nimbus must write in full, which these pages don't show.
        site: "https://constellation.invalid",
        title: "Constellation API",
        locale: "en",
        search: false,
        review: { enabled: false },
        agents: { discovery: false },
        api: [
          {
            collection: "api",
            spec: "../../packages/constellation/openapi.json",
            publishSpec: false,
            schemaPages: true,
            publishCoordinates: false,
            // A translation can outlast Try it's 30 seconds, and a call cut off there is still paid for.
            tryIt: { proxy: false, credentials: "include", limits: { timeout: 300 } },
          },
        ],
      }),
      { validateMdx: false, sitemap: false },
    ),
    finishInstallationBuild(),
  ],
});
