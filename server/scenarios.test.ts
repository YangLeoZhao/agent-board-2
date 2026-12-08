// The scenarios of core/step.test.ts, run again with every event also applied
// to a database through `apply`. After each event the database must hold the
// state `step` returned; after each test, `rebuild` from its events must give
// byte-identical tables.
import { afterEach, vi } from "vitest";
import { opened } from "./test/harness.ts";

vi.mock("../core/test/fixture.ts", async (importOriginal) => {
  const fixture = await importOriginal<typeof import("../core/test/fixture.ts")>();
  const { backed } = await import("./test/harness.ts");
  return { ...fixture, Run: backed(fixture.Run) };
});

afterEach(() => {
  for (const run of opened.splice(0)) run.rebuilt();
});

await import("../core/step.test.ts");
