import { parseGlossaryBundle, translateSegments } from "@cloudflare/polystella-core";
import { deletionImpact, previewChanges, previewDigest, resolveModelSettings, sourceLabel } from "@cloudflare/polystella-constellation";
import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { createConstellation } from "@cloudflare/polystella-constellation/server";
import { env } from "cloudflare:test";

import { conforming } from "../../packages/constellation/tests/scenarios/conforming.js";
import { defineTwoSourcesScenario } from "../../packages/constellation/tests/scenarios/two-sources.js";

// The built package without nodejs_compat, on D1 and R2: the same scenario as packages/constellation/tests/two-sources.test.ts.
defineTwoSourcesScenario(
  {
    createConstellation: conforming(createConstellation),
    storage: () => ({ db: d1(env.DB), snapshots: r2(env.SNAPSHOTS) }),
    model: { deletionImpact, previewChanges, previewDigest, resolveModelSettings, sourceLabel },
    translateSegments,
    async loadBundle(body, locales) {
      const bundle = parseGlossaryBundle(JSON.parse(body), "bundle");
      return {
        glossaries: new Map(locales.flatMap((locale) => (bundle.locales[locale] ? [[locale, bundle.locales[locale]] as const] : []))),
        inflectionRules: bundle.inflectionRules,
      };
    },
    // Core's hash needs node:crypto and is a function of the glossary's content, so the content stands in for it here.
    fingerprint: (glossary) => JSON.stringify(glossary),
  },
  "in workerd",
);
