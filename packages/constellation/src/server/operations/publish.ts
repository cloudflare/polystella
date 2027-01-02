import * as z from "zod";
import type { GlossaryLine } from "../../preview.js";
import { ID } from "../parse.js";
import type { DraftsPreview, RemovalPreview, RequestPreview } from "../preview.js";
import { EXAMPLES } from "./examples.js";
import { BODY_REFUSALS, SAVE_BROKE, defineOperation, entryRefusals, errorAnswer, refusals } from "./operation.js";
import { SAVED } from "./overview.js";
import { describes, movePins, note, pair, project, seenDraft } from "./schemas.js";

const seenDrafts = z.array(seenDraft).min(1);

const removal = describes<RemovalPreview>()(
  z
    .object({
      title: z.string(),
      lines: z
        .array(
          z.object({
            tone: z.enum(["danger", "warning", "neutral"]),
            text: z.string(),
            items: z.array(z.string()).describe("A few names."),
            more: z.int().describe("How many names items leaves out."),
          }),
        )
        .describe("Each kind of loss, in words."),
      blockedBy: z.array(z.string()).describe("Approval requests that have to be withdrawn or returned first."),
      needs: z.array(z.string()).describe("Layers it removes something from where this person can't publish."),
      who: z.array(z.string()).describe("Who can publish it."),
    })
    .meta({ id: "RemovalPreview", description: "What a publish removes." }),
);

const flags = { ignoreCase: z.boolean().optional(), inflections: z.boolean().optional(), warnOnly: z.boolean().optional() };
const renderings = z.array(z.string()).min(1) as unknown as z.ZodType<[string, ...string[]], [string, ...string[]]>;

const glossaryLine = describes<GlossaryLine>()(
  z
    .union([
      z.object({ list: z.literal("doNotTranslate"), entry: z.union([z.string(), z.object({ term: z.string(), ...flags })]) }),
      z.object({
        list: z.literal("preferredTranslations"),
        source: z.string(),
        entry: z.union([z.string(), z.object({ translation: z.union([z.string(), renderings]), ...flags })]),
      }),
      z.object({
        list: z.literal("styleRules"),
        entry: z.object({
          category: z.string(),
          instruction: z.string(),
          when: z.union([z.object({ terms: z.array(z.string()) }), z.object({ pattern: z.string() })]).optional(),
        }),
      }),
      z.object({
        list: z.literal("inflectionRules"),
        rule: z.union([z.object({ language: z.string(), suffix: pair }), z.object({ language: z.string(), words: z.array(z.string()) })]),
      }),
    ])
    .meta({ id: "GlossaryLine", description: "One entry of a glossary, as the model gets it." }),
);

const sourcesFields = {
  sources: z
    .array(
      z.object({
        project: z.string(),
        source: z.string(),
        name: z.string(),
        release: z
          .object({ number: z.int(), locales: z.array(z.string()), dropped: z.array(z.string()) })
          .nullable()
          .describe("The release it makes, or null."),
        diffs: z
          .array(z.object({ locale: z.string(), removed: z.array(z.int()), added: z.array(z.int()) }))
          .describe("Each locale whose glossary changes. The numbers are places in lines."),
        deleted: z.boolean(),
        settings: z.boolean().describe("The content source's own settings change, such as its format."),
      }),
    )
    .describe("What it does to each content source it changes."),
  lines: z.array(glossaryLine).describe("Every line that diffs name, once."),
  unchanged: z
    .array(z.object({ project: z.string(), name: z.string() }))
    .describe("Projects this could change and doesn't. Others aren't listed."),
  conflicts: z.array(z.string()).describe("Refs that someone published over since they were drafted."),
};

const draftsPreview = describes<DraftsPreview>()(
  z
    .object({
      ...sourcesFields,
      publish: z
        .object({ drafts: z.array(seenDraft), removes: removal.nullable(), fingerprint: z.string().describe("What a publish sends back.") })
        .nullable()
        .describe("What this person can publish, or null. sources is about these drafts, or about those of request without them."),
      request: z
        .object({ drafts: z.array(seenDraft), removes: removal.nullable(), needs: z.array(z.string()) })
        .nullable()
        .describe("What someone else has to approve, or null. needs names the layers where this person can't publish."),
      discarded: z
        .array(z.object({ why: z.string(), refs: z.array(z.string()) }))
        .describe("Drafts, sent or not, that a removal discards."),
      titles: z.array(z.string()).describe("The first few titles, for the release note."),
    })
    .meta({ id: "DraftsPreview" }),
);

const requestPreview = describes<RequestPreview>()(
  z
    .object({
      ...sourcesFields,
      removes: removal.nullable(),
      confirm: z.string().describe("What an approval sends back."),
      moved: z.boolean().describe("It does something else now than when it was asked for."),
    })
    .meta({ id: "RequestPreview" }),
);

export const publishOperations = [
  defineOperation({
    id: "preview",
    method: "POST",
    path: "/api/preview",
    params: {},
    summary: "See what a publish, an approval or a change to a project would do",
    description: "Stores nothing. Send one of drafts, request and project. A publish and an approval check everything again.",
    audience: "workspace",
    signIn: "person",
    body: {
      schema: z.union([
        z.object({ drafts: seenDrafts.describe("Drafts to publish.") }),
        z.object({ request: z.string().describe("The id of a pending approval request.") }),
        z.object({
          project: z
            .object({ id: z.string(), after: project.nullable().describe("The project as it would be saved, or null to delete it.") })
            .describe("A change that nobody drafted yet."),
        }),
      ]),
      example: EXAMPLES.sent.drafts,
    },
    answers: {
      200: {
        description: "What it would do: a DraftsPreview for drafts, a RequestPreview for request, and only what it removes for project.",
        schema: z.union([draftsPreview, requestPreview, z.object({ removes: removal.nullable() })]),
        example: EXAMPLES.preview,
      },
      ...refusals(...BODY_REFUSALS, "DRAFTS_CHANGED", "REQUEST_NOT_FOUND", "REQUEST_CLOSED"),
      500: errorAnswer("Something went wrong."),
    },
    handle: ({ me, body }, { preview }) => preview(me, body),
  }),
  defineOperation({
    id: "publish",
    method: "POST",
    path: "/api/publish",
    params: {},
    summary: "Publish drafts",
    description: "Publishes all of them or none, and only what the preview with this fingerprint showed.",
    audience: "workspace",
    signIn: "person",
    body: {
      schema: z.object({
        drafts: seenDrafts,
        note: note.optional().describe("The release note."),
        fingerprint: z.string().max(100).describe("From the preview the person saw."),
        movePins,
      }),
      example: EXAMPLES.sent.publish,
    },
    answers: {
      200: SAVED,
      ...refusals(
        ...BODY_REFUSALS,
        "PUBLISH_NOT_ALLOWED",
        "PIN_NOT_ALLOWED",
        ...entryRefusals(409),
        "DRAFTS_CHANGED",
        "PUBLISHED_SINCE",
        "PREVIEW_OUTDATED",
        "PUBLISHED_OVER",
        "REMOVAL_BLOCKED",
      ),
      500: SAVE_BROKE,
    },
    handle: ({ me, body }, { publish }) => publish(me, body),
  }),
  defineOperation({
    id: "pinRelease",
    method: "POST",
    path: "/api/projects/{project}/pin",
    params: { project: ID },
    paramDocs: { project: { description: "The project's id." } },
    summary: "Choose which release a content source serves",
    audience: "workspace",
    signIn: "person",
    body: {
      schema: z.object({
        source: z.string().describe("The content source's id."),
        release: z.int().nullable().describe("A release's number, or null for always the latest."),
      }),
      example: EXAMPLES.sent.pin,
    },
    answers: {
      200: SAVED,
      ...refusals(...BODY_REFUSALS, "PIN_NOT_ALLOWED", "PROJECT_NOT_FOUND", "SOURCE_NOT_FOUND", "CHANGED_MEANWHILE"),
      500: SAVE_BROKE,
    },
    handle: ({ me, params, body }, { pinRelease }) => pinRelease(me, params.project, body),
  }),
];
