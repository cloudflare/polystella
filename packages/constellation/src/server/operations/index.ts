import { documentOperations } from "./document.js";
import { glossaryOperations } from "./glossaries.js";
import { healthOperations } from "./health.js";
import type { Operation } from "./operation.js";
import { requestOperations } from "./requests.js";
import { ruleOperations } from "./rules.js";
import { translateOperations } from "./translate.js";

/** Every operation that is defined, in the order the API documents list them. The code of the other routes is still in handler.ts. */
export const OPERATIONS: readonly Operation[] = [
  ...translateOperations,
  ...glossaryOperations,
  ...healthOperations,
  ...ruleOperations,
  ...requestOperations,
  ...documentOperations,
];
