// Simulation seeds 251-500 (see sim.test.ts and check-aggregate.ts).
import { describe } from "vitest";
import { registerSimChunk } from "./sim-chunk.ts";

describe("simulation harness (seeds 251-500)", () => {
  registerSimChunk(251);
});
