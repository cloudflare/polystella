import { glossaryOperations } from "./glossaries.js";
import { healthOperations } from "./health.js";
import type { Operation } from "./operation.js";
import { ruleOperations } from "./rules.js";

/** Every operation that is defined. handler.ts still answers the other routes itself. */
export const OPERATIONS: readonly Operation[] = [...healthOperations, ...glossaryOperations, ...ruleOperations];
