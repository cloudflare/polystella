import { translateSegments } from "@cloudflare/polystella-core";
import { hashGlossary, loadGlossariesWithSources } from "@cloudflare/polystella-core/cli/glossary";

import { deletionImpact, previewChanges, previewDigest, resolveModelSettings, sourceLabel } from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { conforming } from "./scenarios/conforming.js";
import { defineTwoSourcesScenario } from "./scenarios/two-sources.js";

// tests/workerd/two-sources.test.ts runs the same scenario on the built package with D1 and R2.
defineTwoSourcesScenario(
  {
    createConstellation: conforming(createConstellation),
    storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }),
    model: { deletionImpact, previewChanges, previewDigest, resolveModelSettings, sourceLabel },
    translateSegments,
    async loadBundle(body, locales) {
      const loaded = await loadGlossariesWithSources({
        config: { locales, glossary: { bundle: { url: "https://constellation.test/api/v1/glossaries/bookshop/source" } } },
        fetch: async () => new Response(body),
        logger: { info: () => undefined, warn: () => undefined },
      });
      return {
        glossaries: new Map([...loaded].map(([locale, { glossary }]) => [locale, glossary])),
        inflectionRules: [...loaded.values()][0]?.inflectionRules,
      };
    },
    fingerprint: hashGlossary,
  },
  "on Node",
);
