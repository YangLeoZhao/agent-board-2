// parseSettings decides whether the Devin adapter starts: exactly
// {"org_id": "org-...", "max_acu_limit": n} and an optional "devin_mode" and "devin_mode_hard", and every problem named.
// A start removes the job folders a killed adapter left in its work_dir, a day old, before its first lease (T308).

import { mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { DEVIN_MODES, parseSettings, start } from "./devin-main.ts";
import { LEFT_MS } from "./main.ts";
import { FakeDevin, KEY, ORG } from "./test/fake-devin.ts";
import { World } from "./test/world.ts";

const ORG_ID = "settings_file: org_id: must be the organization id, org-...";
const LIMIT = "settings_file: max_acu_limit: must be a positive integer";
const MODE = "settings_file: devin_mode: must be one of normal, fast, fusion, lite, ultra, fast-ultra, swe-2-medium, swe-2-high, swe-2-max";
const MODE_HARD = "settings_file: devin_mode_hard: must be one of normal, fast, fusion, lite, ultra, fast-ultra, swe-2-medium, swe-2-high, swe-2-max";
const BOTH = "settings_file: org_id: must be the organization id, org-...; max_acu_limit: must be a positive integer";

function refusal(v: unknown): string {
  try {
    parseSettings(v);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("parseSettings accepted it");
}

describe("parseSettings", () => {
  test("returns a valid object as given", () => {
    for (const o of [
      { org_id: "org-abc123", max_acu_limit: 10 },
      { org_id: "org-A_b-9", max_acu_limit: 1 },
      { org_id: "org-x", max_acu_limit: Number.MAX_SAFE_INTEGER },
    ]) {
      expect(parseSettings(o)).toBe(o);
      expect(parseSettings(o)).toEqual({ ...o });
    }
  });

  test("refuses an org_id that is missing, not a string, or not org- then letters, digits, _ or -", () => {
    expect(refusal({ max_acu_limit: 10 })).toBe(ORG_ID);
    for (const org_id of [undefined, null, 42, true, ["org-abc"], { id: "org-abc" }]) {
      expect(refusal({ org_id, max_acu_limit: 10 })).toBe(ORG_ID);
    }
    for (const org_id of ["", "org-", "org", "abc", "ORG-abc", "Org-abc", "xorg-abc", "org_abc", " org-abc", "org-abc ", "org-a b", "org-a.b", "org-a/b", "org-é", "org-abc\n"]) {
      expect(refusal({ org_id, max_acu_limit: 10 })).toBe(ORG_ID);
    }
  });

  test("refuses a max_acu_limit that is missing, zero, negative, a fraction or a string", () => {
    expect(refusal({ org_id: "org-abc" })).toBe(LIMIT);
    for (const max_acu_limit of [0, -0, -1, -10, 0.5, 1.5, "10", "1", null, true, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(refusal({ org_id: "org-abc", max_acu_limit })).toBe(LIMIT);
    }
  });

  test("accepts devin_mode absent or any of the nine documented modes", () => {
    const absent = { org_id: "org-abc", max_acu_limit: 10 };
    expect(parseSettings(absent)).toBe(absent);
    expect(parseSettings(absent)).toEqual({ org_id: "org-abc", max_acu_limit: 10 });
    expect(DEVIN_MODES).toEqual(["normal", "fast", "fusion", "lite", "ultra", "fast-ultra", "swe-2-medium", "swe-2-high", "swe-2-max"]);
    for (const devin_mode of DEVIN_MODES) {
      const o = { org_id: "org-abc", max_acu_limit: 10, devin_mode };
      expect(parseSettings(o)).toBe(o);
    }
  });

  test("refuses a devin_mode outside the list, a number or an empty string", () => {
    for (const devin_mode of ["agent", "Fusion", " fusion", "ultra2", 1, 0, "", null, undefined, ["fusion"]]) {
      expect(refusal({ org_id: "org-abc", max_acu_limit: 10, devin_mode })).toBe(MODE);
    }
  });

  test("accepts devin_mode_hard absent or any of the nine documented modes", () => {
    const absent = { org_id: "org-abc", max_acu_limit: 10, devin_mode: "fusion" };
    expect(parseSettings(absent)).toBe(absent);
    for (const devin_mode_hard of DEVIN_MODES) {
      const o = { org_id: "org-abc", max_acu_limit: 10, devin_mode_hard };
      expect(parseSettings(o)).toBe(o);
    }
  });

  test("refuses a devin_mode_hard outside the list, a number or an empty string", () => {
    for (const devin_mode_hard of ["agent", "Ultra", " ultra", "ultra2", 1, 0, "", null, undefined, ["ultra"]]) {
      expect(refusal({ org_id: "org-abc", max_acu_limit: 10, devin_mode_hard })).toBe(MODE_HARD);
    }
  });

  test("refuses an extra key as unknown, naming it", () => {
    expect(refusal({ org_id: "org-abc", max_acu_limit: 10, repo: "x" })).toBe("settings_file: repo: unknown key");
    expect(refusal({ org_id: "org-abc", max_acu_limit: 10, a: 1, b: 2 })).toBe("settings_file: a: unknown key; b: unknown key");
  });

  test("refuses a value that is not an object", () => {
    for (const v of [null, undefined, "org-abc", 10, true, []]) expect(refusal(v)).toBe(BOTH);
    expect(refusal(["org-abc", 10])).toBe(`${BOTH}; 0: unknown key; 1: unknown key`);
  });

  test("names every problem in one error", () => {
    expect(refusal({ org_id: "abc", max_acu_limit: -1, extra: true })).toBe(`${BOTH}; extra: unknown key`);
    expect(refusal({ org_id: 1, max_acu_limit: 2.5, x: 1, y: 2 })).toBe(`${BOTH}; x: unknown key; y: unknown key`);
    expect(refusal({ org_id: "bad", extra: 1 })).toBe(`${BOTH}; extra: unknown key`);
    expect(refusal({ org_id: "bad", max_acu_limit: 0, devin_mode: "agent", extra: 1 })).toBe(`${BOTH}; ${MODE.slice("settings_file: ".length)}; extra: unknown key`);
    expect(refusal({ org_id: "bad", max_acu_limit: 0, devin_mode: "agent", devin_mode_hard: "", extra: 1 }))
      .toBe(`${BOTH}; ${MODE.slice("settings_file: ".length)}; ${MODE_HARD.slice("settings_file: ".length)}; extra: unknown key`);
  });
});

test("a start removes the job folders a day old in its work_dir, before its first lease", async () => {
  const w = new World();
  await w.serve();
  const devin = new FakeDevin(w);
  await devin.serve();
  const { token_file: _, ...r } = JSON.parse(readFileSync(w.runnerConfig(), "utf8")) as Record<string, string>;
  writeFileSync(join(w.dir, "devin-api-key"), `${KEY}\n`, { mode: 0o600 });
  writeFileSync(join(w.dir, "devin-settings.json"), JSON.stringify({ org_id: ORG, max_acu_limit: 7 }));
  const config = join(w.dir, "devin.json");
  writeFileSync(config, JSON.stringify({
    ...r, name: "devin", devin_api: devin.url, key_file: join(w.dir, "devin-api-key"), settings_file: join(w.dir, "devin-settings.json"),
  }));
  const now = Date.now();
  for (const [name, ms] of [["job-1-1", now - LEFT_MS - 60_000], ["job-2-2", now - LEFT_MS + 60_000]] as const) {
    mkdirSync(join(w.work, name, "repo"), { recursive: true });
    utimesSync(join(w.work, name), ms / 1000, ms / 1000);
  }
  const log: string[] = [];
  // start leases nothing: what is gone when it returns went before the first lease.
  await start([config], (l) => log.push(l));
  expect(readdirSync(w.work)).toEqual(["job-2-2"]);
  expect(log).toContain("runner: removed job-1-1, left by a runner that was killed");
});
