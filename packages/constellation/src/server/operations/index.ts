import { authOperations } from "./auth.js";
import { documentOperations } from "./document.js";
import { draftOperations } from "./drafts.js";
import { entryOperations } from "./entries.js";
import { glossaryOperations } from "./glossaries.js";
import { healthOperations } from "./health.js";
import { modelOperations } from "./models.js";
import type { Operation } from "./operation.js";
import { overviewOperations } from "./overview.js";
import { peopleOperations } from "./people.js";
import { publishOperations } from "./publish.js";
import { requestOperations } from "./requests.js";
import { ruleOperations } from "./rules.js";
import { serviceAccountOperations } from "./service-accounts.js";
import { translateOperations } from "./translate.js";
import { workspaceOperations } from "./workspace.js";

/** Every route of the app, in the order the API documents list them. */
export const OPERATIONS: readonly Operation[] = [
  ...translateOperations,
  ...glossaryOperations,
  ...healthOperations,
  ...workspaceOperations,
  ...overviewOperations,
  ...entryOperations,
  ...ruleOperations,
  ...draftOperations,
  ...publishOperations,
  ...requestOperations,
  ...modelOperations,
  ...peopleOperations,
  ...serviceAccountOperations,
  ...authOperations,
  ...documentOperations,
];
