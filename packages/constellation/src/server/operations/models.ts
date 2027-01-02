import * as z from "zod";
import type { ModelSettingsBreak } from "../../models.js";
import { openCodes } from "../../translation/codes.js";
import { EXAMPLES } from "./examples.js";
import { BODY_REFUSALS, SAVE_BROKE, defineOperation, errorAnswer, refusalSchema, refusals } from "./operation.js";
import { SAVED, modelSettings, price } from "./overview.js";
import { describes, scope } from "./schemas.js";

const settingsBreak = describes<ModelSettingsBreak>()(
  z
    .object({
      view: scope.describe("Where requests would fail."),
      problem: openCodes(["no-models", "unavailable", "not-allowed", "temperature"], {
        "no-models": "The allowed lists leave no model.",
        unavailable: "The installation doesn't offer these models.",
        "not-allowed": "An allowed list leaves these models out.",
        temperature: "These models take no temperature.",
      }),
      models: z.array(z.string()),
      from: scope.nullable().describe("The layer that sets it, or null for the installation's own models."),
      excludedBy: z.array(scope).optional().describe("For no-models: the layers whose allowed lists leave none."),
    })
    .meta({ id: "ModelSettingsBreak" }),
);

const CONFLICT = refusals("MODEL_SETTINGS_CHANGED", "MODEL_SETTINGS_BREAK", "CHANGED_MEANWHILE")[409];

export const modelOperations = [
  defineOperation({
    id: "saveModelSettings",
    method: "POST",
    path: "/api/model-settings",
    params: {},
    summary: "Set or reset a layer's model settings",
    description: "Needs publish rights on the layer. They apply at once: there is no draft, approval or release.",
    audience: "workspace",
    signIn: "person",
    body: {
      schema: z.object({
        scope,
        settings: modelSettings.nullable().describe("All the layer's own settings, or null to inherit everything."),
        revision: z.int().min(0).nullish().describe("The revision the person saw. Left out or 0 when the layer had none."),
      }),
      example: EXAMPLES.sent.modelSettings,
    },
    answers: {
      200: SAVED,
      ...refusals(...BODY_REFUSALS, "PUBLISH_NOT_ALLOWED", [400, "PROJECT_NOT_FOUND"], [400, "SOURCE_NOT_FOUND"], [400, "LOCALE_NOT_USED"]),
      409: {
        description: CONFLICT?.description ?? "",
        schema: z.union([
          refusalSchema(["MODEL_SETTINGS_CHANGED", "CHANGED_MEANWHILE"]),
          z.object({ ...refusalSchema(["MODEL_SETTINGS_BREAK"]).shape, breaks: z.array(settingsBreak) }),
        ]),
        example: EXAMPLES.settingsBreak,
      },
      500: SAVE_BROKE,
    },
    handle: ({ me, body }, { saveModelSettings }) => saveModelSettings(me, body),
  }),
  defineOperation({
    id: "saveModelPrice",
    method: "POST",
    path: "/api/model-prices",
    params: {},
    summary: "Set a model's price, or remove the one set here",
    description:
      "Needs publish rights on the shared layer for all locales. It counts over the price from any other source, and the last save wins.",
    audience: "workspace",
    signIn: "person",
    body: {
      schema: z.object({
        model: z.string().max(200).describe("A model this installation offers."),
        price: price.nullable().describe("Null removes the price set here."),
      }),
      example: EXAMPLES.sent.modelPrice,
    },
    answers: { 200: SAVED, ...refusals(...BODY_REFUSALS, "PUBLISH_NOT_ALLOWED"), 500: SAVE_BROKE },
    handle: ({ me, body }, { saveModelPrice }) => saveModelPrice(me, body),
  }),
  defineOperation({
    id: "refreshModelPrices",
    method: "POST",
    path: "/api/model-prices/refresh",
    params: {},
    summary: "Read the model prices from their sources now",
    description:
      "Needs publish rights on the shared layer for all locales. The overview has the new prices. Once a refresh starts, it counts towards the one-minute wait, even if it fails.",
    audience: "workspace",
    signIn: "person",
    body: { schema: z.object({}), example: {} },
    answers: {
      200: {
        description: "The sources were read.",
        schema: z.object({ failed: z.array(z.string()).describe("Sources that couldn't be read. Their last prices stay.") }),
        example: EXAMPLES.pricesRead,
      },
      ...refusals(...BODY_REFUSALS, "PUBLISH_NOT_ALLOWED", "PRICES_REFRESH_TOO_SOON"),
      500: errorAnswer("Something went wrong, before or after the prices were saved. The overview says when each was last read."),
    },
    handle: ({ me }, { refreshModelPrices }) => refreshModelPrices(me),
  }),
];
