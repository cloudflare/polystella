import * as z from "zod";
import { EXAMPLES } from "./examples.js";
import { BODY_REFUSALS, SAVE_BROKE, defineOperation, refusals } from "./operation.js";
import { SAVED, publishGrant } from "./overview.js";

export const peopleOperations = [
  defineOperation({
    id: "savePerson",
    method: "POST",
    path: "/api/people",
    params: {},
    summary: "Set a person's name and where they publish",
    description: "For admins. Replaces both, and adds someone who isn't listed yet. The last save wins.",
    audience: "workspace",
    signIn: "person",
    body: {
      schema: z.object({
        email: z.string().max(320).describe("Who it is, in any case."),
        name: z.string().max(200),
        grants: z.array(publishGrant).describe("Where they publish directly. An admin publishes everywhere, whatever is here."),
      }),
      example: EXAMPLES.sent.person,
    },
    answers: { 200: SAVED, ...refusals(...BODY_REFUSALS, "ADMINS_ONLY"), 500: SAVE_BROKE },
    handle: ({ me, body }, { savePerson }) => savePerson(me, body),
  }),
];
