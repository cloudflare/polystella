import { defineReadJsonScenario } from "./scenarios/read-json.js";

// tests/workerd/read-json.test.ts runs the same scenario in workerd.
defineReadJsonScenario("on Node");
