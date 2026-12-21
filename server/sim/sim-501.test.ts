// Simulation seeds 501-750 (see sim.test.ts and check-aggregate.ts).
import { describe } from "vitest";
import { registerSimChunk } from "./sim-chunk.ts";

describe("simulation harness (seeds 501-750)", () => {
  registerSimChunk(501);
});
