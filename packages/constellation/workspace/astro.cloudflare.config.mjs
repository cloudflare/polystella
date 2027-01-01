// @ts-check
import cloudflare from "@astrojs/cloudflare";
import { defineConfig } from "astro/config";

import base from "./astro.config.mjs";

export default defineConfig({
  ...base,
  adapter: cloudflare({ imageService: "passthrough" }),
  outDir: "./dist/workerd",
});
