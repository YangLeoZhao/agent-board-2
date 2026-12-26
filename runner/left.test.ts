// The job and check folders a killed runner left in work_dir: a start removes those not changed for a day (T262).

import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { tempDir } from "../core/test/temp.ts";
import { clearLeft, LEFT_MS } from "./main.ts";
import { World } from "./test/world.ts";

// A folder with a file in it, then its time set to `ms`: writing the file would change it.
function folder(dir: string, name: string, ms: number): void {
  mkdirSync(join(dir, name, "repo"), { recursive: true });
  writeFileSync(join(dir, name, "repo", "a.txt"), "x\n");
  utimesSync(join(dir, name), ms / 1000, ms / 1000);
}

describe("clearLeft", () => {
  test("removes only the job and check folders a day old, with a line for each", async () => {
    const dir = tempDir("left-");
    const now = Math.floor(Date.now() / 1000) * 1000;
    for (const name of ["job-4-9", "check-2-1", "sandboxes", "job-4", "job-4-9-old", "my-job-4-9"]) folder(dir, name, now - LEFT_MS);
    folder(dir, "job-5-10", now - LEFT_MS + 1000);
    const log: string[] = [];
    await clearLeft(dir, now, (l) => log.push(l));
    expect(readdirSync(dir).sort()).toEqual(["job-4", "job-4-9-old", "job-5-10", "my-job-4-9", "sandboxes"]);
    expect(log).toEqual([
      "runner: removed check-2-1, left by a runner that was killed",
      "runner: removed job-4-9, left by a runner that was killed",
    ]);
  });

  test("a work_dir that does not exist is no error and logs nothing", async () => {
    const log: string[] = [];
    await clearLeft(join(tempDir("left-"), "missing"), Date.now(), (l) => log.push(l));
    expect(log).toEqual([]);
  });

  test("a start removes an old job folder before its first lease", async () => {
    const w = new World();
    await w.serve();
    w.useLocalAgent();
    w.refuseLease = { error: "config_hash mismatch", runner_config_hash: "a", server_config_hash: "b" };
    const left = join(w.work, "job-1-1");
    folder(w.work, "job-1-1", Date.now() - LEFT_MS - 60_000);
    let goneAt409: boolean | null = null;
    const refused = new Promise<void>((resolve) => {
      const push = w.log.push.bind(w.log);
      w.log.push = (...lines: string[]) => {
        const n = push(...lines);
        if (goneAt409 === null && lines.some((l) => l.includes("409"))) {
          goneAt409 = !existsSync(left);
          resolve();
        }
        return n;
      };
    });
    expect(await w.run({ env: { RUNNER_UNSAFE_LOCAL: "1" }, until: refused })).toBe(0);
    expect(goneAt409).toBe(true);
    expect(w.log).toContain("runner: removed job-1-1, left by a runner that was killed");
  });
});
