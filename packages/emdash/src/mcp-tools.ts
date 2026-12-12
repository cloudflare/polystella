import type { PluginDefinition } from "emdash";
import { z } from "zod";

import { inputs, outputs } from "./operations.js";

type McpConfig = NonNullable<PluginDefinition["mcp"]>;

const confirm = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe(
    "Leave out on the first call. It then returns a plan and a confirm value; repeat the same call with that value to start the job",
  );

const startFields = inputs.batchStart.pick({ collection: true, locales: true, entryIds: true });

const startOutcome = z.object({
  started: z.boolean().describe("False when the call only returned a plan to confirm"),
  job: outputs.batchJob.optional(),
  summary: z.string().optional().describe("What starting the job would do"),
  confirm: z.string().optional().describe("Send this value back with the same arguments to start the job"),
});

const entryConfirm = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe(
    "Only for publish or updateDraft. Leave out on the first call to receive a plan and confirm value; repeat the same call with that value to go ahead",
  );

const agentTranslateEntryResponse = outputs.translateEntry.extend({
  outcome: z.enum(["checked", "confirmation_required", "created", "updated"]),
  summary: z.string().optional().describe("What running the save or publish would do"),
  confirm: z.string().optional().describe("Send this value back with the same arguments to run the save or publish"),
});

/** Narrower than the REST contract on purpose: a model chooses these arguments, so nothing here can overwrite or publish without the switches and the confirmation in `server/routes/agent.ts`. */
export const MCP_TOOLS = {
  batch_jobs: {
    description: "List the ten most recent translation batch jobs with their status, counts and token cost.",
    route: "batch/jobs",
    input: z.strictObject({}),
    output: outputs.batchJobs,
  },
  batch_results: {
    description: "List one page of a batch job's per-entry results, optionally only the created, updated, skipped or failed ones.",
    route: "batch/results",
    input: z.strictObject(inputs.batchResults.shape),
    output: outputs.batchResults,
  },
  batch_check: {
    description:
      "Before a batch job, check up to 50 source entries without calling the model: ids the job would fail, custom block types it would copy untranslated, and same-page links (#…) to review by hand afterwards.",
    route: "batch/check",
    input: z.strictObject(inputs.batchCheck.shape),
    output: outputs.batchCheck,
  },
  batch_start: {
    description:
      "Queue a job that creates the missing translations of a collection as drafts, for the given locales. Existing translations are skipped and nothing is published. It spends model tokens; follow it with batch_jobs and batch_results.",
    route: "agent/batch-start",
    input: z.strictObject(startFields.shape),
    output: startOutcome,
  },
  batch_start_publish_or_update: {
    description:
      "Like batch_start, plus publish (make each translation live as soon as it is saved) and updateExisting (retranslate and replace existing translations). An administrator must have allowed each in Translation settings. The first call returns a plan and a confirm value; repeat it with that value to start the job.",
    route: "agent/batch-start",
    input: z.strictObject({ ...startFields.shape, ...inputs.batchStart.pick({ publish: true, updateExisting: true }).shape, confirm }),
    output: startOutcome,
    destructive: true,
  },
  batch_cancel: {
    description: "Cancel a running batch job. Translations it already saved stay. A finished or cancelled job is refused with a conflict.",
    route: "batch/cancel",
    input: z.strictObject(inputs.batchJob.shape),
    output: outputs.batchJob,
  },
  batch_retry: {
    description: "Start a new job for the rows of a finished or cancelled job that failed or never ran.",
    route: "agent/batch-retry",
    input: z.strictObject(inputs.batchJob.shape),
    output: outputs.batchJob,
  },
  catalog_status: {
    description:
      "Show one page of a locale's UI-string catalog: source text, deployed text and any override per key, with counts of untranslated and overridden keys. Filter with only and group; follow nextCursor for more.",
    route: "agent/catalog-status",
    input: z.strictObject(inputs.catalogStatus.shape),
    output: outputs.catalogStatus,
  },
  catalog_export: {
    description: "Export a locale's catalog, with enabled overrides applied, as the JSON file to commit to the repository.",
    route: "catalog/export",
    input: z.strictObject(inputs.catalogExport.shape),
    output: outputs.catalogExport,
  },
  collection_policy: {
    description: "Show whether a collection is enabled for translation, its translatable fields and its target locales.",
    route: "policy",
    input: z.strictObject(inputs.policy.shape),
    output: outputs.policy,
  },
  translate_text: {
    description:
      "Translate free text from the source locale into a target locale with the site's glossary and instructions. Nothing is saved. The model defaults to the one set in Translation settings.",
    route: "agent/translate-text",
    input: z.strictObject({
      ...inputs.sandbox.shape,
      model: inputs.sandbox.shape.model.optional().describe("A model the deployment allows; leave out for the configured one"),
    }),
    output: outputs.sandbox,
  },
  translate_entry: {
    description:
      'Check, create, or update one entry\'s translation for selected policy-enabled fields, optional "seo.title"/"seo.description", and optionally picked top-level blocks of Portable Text or blocks fields on updateDraft. action="check" spends no tokens and lists block keys (with Portable Text heading/paragraph style). action="createDraft" (default) creates a missing draft only. action="updateDraft" updates an existing draft only and needs an administrator to allow agents to update existing translations. publish=true makes the saved translation live and needs an administrator to allow agents to publish. An administrator must also allow agents to translate SEO text. The first call for publish or updateDraft returns a plan and confirm value; repeat it with that value to go ahead.',
    route: "agent/translate-entry",
    input: z.strictObject({ ...inputs.translateEntry.shape, confirm: entryConfirm }),
    output: agentTranslateEntryResponse,
    destructive: true,
  },
} satisfies McpConfig["tools"];
