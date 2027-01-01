// Loads only on Workers: `cloudflare:workers` exists nowhere else. What a Node app loads too belongs in ../cloudflare.ts.
export { type CapacityNamespace, CapacityObject, durableCapacity } from "../capacity/durable-object.js";
