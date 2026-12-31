import * as z from "zod";
import { jsonText } from "../http.js";
import { type LayerGlossary, type SameText, layerGlossary, textGlossary } from "../overview.js";
import { MAX_LAYERS, layerKeys, sameTextQuery } from "../parse.js";
import { EXAMPLES } from "./examples.js";
import { defineOperation, errorAnswer, refusals } from "./operation.js";
import { describes, entity, marks, placedDraft, reviews } from "./schemas.js";

const sameFields = {
  publish: marks.publish,
  entries: z.array(z.object({ position: z.int().describe("Orders the entries."), entity })).describe("Published entries, by position."),
  drafts: z.array(placedDraft).describe("By at, then stored."),
};

const layerGlossarySchema = describes<LayerGlossary>()(
  z
    .object({
      ...sameFields,
      layers: marks.layers,
      reviews: reviews.describe("The review flags on the published entries of these layers, oldest first."),
      access: z
        .record(z.string(), z.object({ publish: z.boolean() }))
        .describe("What the person who asked may do in each layer asked for, to show the right buttons. Every write checks it again."),
      people: z
        .record(z.string(), z.string())
        .describe(
          "The names of the people who made these drafts, by email. Service accounts, and people who aren't known any more, are left out.",
        ),
    })
    .meta({ id: "LayerGlossary" }),
);

const sameText = describes<SameText>()(z.object(sameFields).meta({ id: "SameText" }));

const search = (request: Request): URLSearchParams => new URL(request.url).searchParams;

export const entryOperations = [
  defineOperation({
    id: "getGlossary",
    method: "GET",
    path: "/api/glossary",
    params: {},
    query: {
      layer: {
        description: `A layer as project:source:locale, such as bookshop:all:pt-PT. Repeat it for each, up to ${MAX_LAYERS}, each once. A locale in any capitalisation is the same layer, and the answer writes it the usual way.`,
        required: true,
        schema: z.array(z.string()),
      },
    },
    summary: "Get the entries and drafts of some layers",
    description:
      "An entry whose draft is in another layer comes with both. A layer without entries answers empty lists. One whose project, content source or locale isn't there answers 404 for the whole request, unless entries or drafts are left in it from when it was.",
    audience: "workspace",
    signIn: "person",
    answers: {
      200: { description: "The entries and drafts, with a mark for each layer.", schema: layerGlossarySchema, example: EXAMPLES.glossary },
      ...refusals("INVALID_REQUEST", "SIGN_IN_REQUIRED", "PROJECT_NOT_FOUND", "SOURCE_NOT_FOUND", "LOCALE_NOT_USED", "PUBLISHING_NOW"),
      500: errorAnswer("Something went wrong."),
    },
    handle: async ({ request, me }, { db }) => jsonText(await layerGlossary(db, layerKeys(search(request).getAll("layer")), me)),
  }),
  defineOperation({
    id: "getSameText",
    method: "GET",
    path: "/api/glossary/same",
    params: {},
    query: {
      entry: { description: "The ref of a rule, dnt, term or marker, such as dnt:8f1c, published or drafted.", required: true },
      project: { description: "Whose content sources to look for: a project's id, or shared for every project.", required: true },
      locale: { description: "A locale tag that the project uses, or global for every locale.", required: true },
    },
    summary: "Find every entry with the same text as one",
    description:
      "Every published or drafted entry and marker that decides what the content sources of the project get for the entry's text, or for its ruleId, in any capitalisation. The text is the drafted one if there is a draft, or the published one if the draft deletes the entry. It always looks in every content source of the project, so it takes no source.",
    audience: "workspace",
    signIn: "person",
    answers: {
      200: { description: "The entries and drafts with the text.", schema: sameText, example: EXAMPLES.sameText },
      ...refusals("INVALID_REQUEST", "SIGN_IN_REQUIRED", "ENTRY_NOT_FOUND", "PROJECT_NOT_FOUND", "LOCALE_NOT_USED", "PUBLISHING_NOW"),
      500: errorAnswer("Something went wrong."),
    },
    handle: async ({ request }, { db }) => {
      const { entry, view } = sameTextQuery(search(request));
      return jsonText(await textGlossary(db, entry, view));
    },
  }),
  defineOperation({
    id: "exportGlossary",
    method: "GET",
    path: "/api/export",
    params: {},
    query: {
      format: { description: "The id of a format that can export, from the overview's formats.", required: true },
      project: { description: "A project's id, or shared. The built-in PolyStella YAML takes a project only.", required: true },
      locale: {
        description: "A locale tag. The built-in PolyStella YAML takes one the project's published default content source uses.",
        required: true,
      },
    },
    summary: "Download a glossary in an export format",
    audience: "workspace",
    signIn: "person",
    answers: {
      200: {
        description: "The file. The format decides its content type.",
        contentType: "*/*",
        headers: ["Content-Disposition"],
        schema: z.string(),
        example: EXAMPLES.export,
      },
      ...refusals("INVALID_REQUEST", "NOTHING_TO_EXPORT", "SIGN_IN_REQUIRED", "PROJECT_NOT_FOUND", "LOCALE_NOT_USED"),
      500: errorAnswer("Something went wrong."),
    },
    handle: ({ request }, { exportGlossary }) => exportGlossary(search(request)),
  }),
];
