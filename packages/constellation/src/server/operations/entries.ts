import * as z from "zod";
import { jsonText } from "../http.js";
import { type LayerGlossary, type SameText, layerGlossary, textGlossary } from "../overview.js";
import { MAX_LAYERS, layerKeys, textQuery } from "../parse.js";
import { EXAMPLES } from "./examples.js";
import { defineOperation, errorAnswer } from "./operation.js";
import { describes, entity, marks, placedDraft } from "./schemas.js";

const sameFields = {
  publish: marks.publish,
  entries: z.array(z.object({ position: z.int().describe("Orders the entries."), entity })).describe("Published entries, by position."),
  drafts: z.array(placedDraft).describe("By at, then stored."),
};

const layerGlossarySchema = describes<LayerGlossary>()(z.object({ ...sameFields, layers: marks.layers }).meta({ id: "LayerGlossary" }));

const sameText = describes<SameText>()(z.object(sameFields).meta({ id: "SameText" }));

const search = (request: Request): URLSearchParams => new URL(request.url).searchParams;

const TORN = errorAnswer("People kept publishing while it was read. Try again.");

export const entryOperations = [
  defineOperation({
    id: "getGlossary",
    method: "GET",
    path: "/api/glossary",
    params: {},
    query: {
      layer: {
        description: `A layer as project:source:locale, such as bookshop:all:pt-PT. Repeat it for each, up to ${MAX_LAYERS}, each once. A locale in any capitalisation is the same layer, and the answer writes it the usual way. It doesn't check that the content source exists.`,
        required: true,
        schema: z.array(z.string()),
      },
    },
    summary: "Get the entries and drafts of some layers",
    description: "An entry whose draft is in another layer comes with both.",
    audience: "workspace",
    signIn: "person",
    answers: {
      200: { description: "The entries and drafts, with a mark for each layer.", schema: layerGlossarySchema, example: EXAMPLES.glossary },
      400: errorAnswer("A layer is missing, sent twice or not one."),
      401: errorAnswer("Nobody is signed in."),
      404: errorAnswer("No such project."),
      500: errorAnswer("Something went wrong."),
      503: TORN,
    },
    handle: async ({ request }, { db }) => jsonText(await layerGlossary(db, layerKeys(search(request).getAll("layer")))),
  }),
  defineOperation({
    id: "getSameText",
    method: "GET",
    path: "/api/glossary/same",
    params: {},
    query: {
      list: { description: "The list to look in.", required: true, schema: z.enum(["rules", "dnt", "terms"]) },
      text: { description: "The text, or a rule's ruleId, in any capitalisation. At most 500 characters.", required: true },
      view: {
        description: "Whose content sources must get it: project:all:locale or shared:all:locale, such as bookshop:all:pt-PT.",
        required: true,
      },
    },
    summary: "Find every entry with a text",
    description: "Every published or drafted entry and marker with this text that decides what the content sources of view get for it.",
    audience: "workspace",
    signIn: "person",
    answers: {
      200: { description: "The entries and drafts with the text.", schema: sameText, example: EXAMPLES.sameText },
      400: errorAnswer("list, text or view is missing or wrong."),
      401: errorAnswer("Nobody is signed in."),
      404: errorAnswer("No such project."),
      500: errorAnswer("Something went wrong."),
      503: TORN,
    },
    handle: async ({ request }, { db }) => jsonText(await textGlossary(db, textQuery(search(request)))),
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
      400: errorAnswer("A parameter is wrong, or the format has nothing to export."),
      401: errorAnswer("Nobody is signed in."),
      500: errorAnswer("Something went wrong."),
    },
    handle: ({ request }, { exportGlossary }) => exportGlossary(search(request)),
  }),
];
