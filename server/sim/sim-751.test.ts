// Simulation seeds 751-1000 (see sim.test.ts and check-aggregate.ts).
import { describe } from "vitest";
import { registerSimChunk } from "./sim-chunk.ts";

describe("simulation harness (seeds 751-1000)", () => {
  registerSimChunk(751);
});
