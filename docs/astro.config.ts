import { defineConfig } from "astro/config";
import icon from "astro-icon";
import nimbus, { defineConfig as defineNimbusConfig } from "@cloudflare/nimbus-docs";

const nimbusConfig = defineNimbusConfig({
  site: "https://polystella-docs.pcx-team.workers.dev",
  title: "PolyStella",
  description: "Translate content and interface messages with Astro, EmDash, Core and Constellation.",
  locale: "en",
  github: "https://github.com/cloudflare/polystella",
  editPattern: "https://github.com/cloudflare/polystella/edit/main/docs/{path}",
  socialImageAlt: "PolyStella documentation preview",
  review: { enabled: false },
  api: [{ collection: "api", spec: "../packages/constellation/openapi.json", schemaPages: true }],
  sidebar: {
    items: [
      {
        label: "Getting started",
        items: ["getting-started/choose", "getting-started/vocabulary"],
      },
      {
        label: "Concepts",
        items: [
          "concepts/translation",
          "concepts/guidance",
          "concepts/glossaries",
          "concepts/catalog-messages",
          "concepts/validation",
          "concepts/reuse",
        ],
      },
      {
        label: "Astro",
        items: [
          "astro",
          "getting-started/install",
          "getting-started/quick-start",
          "getting-started/mental-model",
          "astro/translate-content",
          "astro/translate-interface",
          "configuration",
          "concepts/how-it-works",
          "concepts/mode-boundary",
          "concepts/r2-cache",
          "concepts/overrides",
          "concepts/runtime-bridge",
          "concepts/ai-marker",
          "adapters/custom-loader",
          { label: "Routing", items: ["routing/configuration", "routing/shims"] },
          {
            label: "Runtime API",
            items: ["runtime-api/locals", "runtime-api/middleware", "runtime-api/explicit-imports", "runtime-api/react-hooks"],
          },
          { label: "Deployment and CI", items: ["operations/ci", "operations/branch-dispatch", "operations/preview-isolation"] },
        ],
      },
      {
        label: "EmDash",
        items: [
          "emdash",
          "emdash/quick-start",
          "emdash/translate-content",
          "emdash/translate-interface",
          "emdash/configuration",
          "emdash/admin-ui",
          "emdash/catalog-overrides",
          "emdash/astro-integration",
          "emdash/api-and-mcp",
          "emdash/cli",
        ],
      },
      {
        label: "Constellation",
        items: [
          "constellation",
          "constellation/setup",
          "constellation/projects",
          "constellation/glossary",
          "constellation/permissions",
          "constellation/models",
        ],
      },
      {
        label: "Core",
        items: [
          "core",
          "core/documents",
          "core/catalogs",
          "core/extending",
          { label: "Content adapters", items: ["adapters/markdown", "adapters/mdx", "adapters/toml", "adapters/json", "adapters/yaml"] },
        ],
      },
      {
        label: "Providers",
        items: [
          "providers",
          "providers/workers-ai",
          "providers/anthropic",
          "providers/model-selection",
          "providers/batching",
          "providers/permanent-errors",
        ],
      },
      {
        label: "Translation API",
        items: [
          "api",
          "api/translate",
          "api/limits",
          "api/errors",
          "api/idempotency",
          { label: "Constellation API reference", link: "/api-reference/" },
        ],
      },
      {
        label: "Reference",
        items: [
          "reference/compatibility",
          "configuration/reference",
          {
            label: "CLI",
            items: ["cli", "cli/translate", "cli/check-ui", "cli/sync-ui", "cli/translate-ui", "cli/audit-mdx"],
          },
          "reference/exports",
          "reference/breaking-changes",
        ],
      },
      { label: "Guides and recipes", autogenerate: { directory: "cookbook" } },
      {
        label: "Troubleshooting",
        autogenerate: { directory: "troubleshooting" },
      },
      "roadmap",
      "contributing",
    ],
  },
});

export default defineConfig({
  output: "static",
  prefetch: {
    prefetchAll: true,
    defaultStrategy: "hover",
  },
  integrations: [
    icon({ iconDir: "src/components" }),
    nimbus(nimbusConfig, {
      rules: {
        "nimbus/frontmatter-shape": "error",
        "nimbus/internal-link": "error",
      },
    }),
  ],
});
