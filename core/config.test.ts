import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { parseConfig } from "./config.ts";

const root = new URL("../", import.meta.url);
const file = JSON.parse(readFileSync(new URL("factory.config.json", root), "utf8"));
const copy = () => structuredClone(file);

function rejects(config: unknown, error: RegExp) {
  const r = parseConfig(config);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.errors).toContainEqual(expect.stringMatching(error));
}

describe("parseConfig", () => {
  test("factory.config.json holds the values of design §3.13", () => {
    const doc = readFileSync(new URL("research/v2-tech-design.md", root), "utf8");
    const section = doc.slice(doc.indexOf("\n### 3.13 Config"), doc.indexOf("\n### 3.14 "));
    expect(file).toEqual(JSON.parse(/```json\n([\s\S]*?)```/.exec(section)![1]!));
  });

  test("accepts factory.config.json", () => {
    expect(parseConfig(file)).toEqual({ ok: true, config: file });
  });

  test("rejects a missing key", () => {
    const c = copy();
    delete c.timers.stuck_s;
    rejects(c, /^config\.timers\.stuck_s: missing$/);
    rejects({ ...copy(), alerts: undefined }, /^config\.alerts: must be an object$/);
    const { budgets: _, ...noBudgets } = copy();
    rejects(noBudgets, /^config\.budgets: missing$/);
  });

  test("rejects a negative budget", () => {
    const c = copy();
    c.budgets.max_work = -1;
    rejects(c, /^config\.budgets\.max_work: must be at least 0$/);
    const d = copy();
    d.budgets.max_env = -3;
    rejects(d, /^config\.budgets\.max_env: must be at least 0$/);
  });

  test("rejects a model that has no entry in the price table", () => {
    const c = copy();
    c.models.review = "claude-sonnet-5-5";
    rejects(c, /^config\.models\.review: claude-sonnet-5-5 has no entry in config\.prices$/);
    const d = copy();
    d.prices = {};
    rejects(d, /^config\.models\.build: /);
  });

  test("rejects an agent command with an unknown placeholder", () => {
    const c = copy();
    c.agent.build.push("{token}");
    rejects(c, /^config\.agent\.build\[\d+\]: unknown placeholder \{token\}$/);
    const d = copy();
    d.agent.probe[d.agent.probe.length - 1] = "say {maxturns}";
    rejects(d, /^config\.agent\.probe\[\d+\]: unknown placeholder \{maxturns\}$/);
  });

  test("accepts every allowed placeholder", () => {
    const c = copy();
    c.agent.review = ["x", "{prompt}", "{model}", "{effort}", "--n={max_turns}"];
    expect(parseConfig(c).ok).toBe(true);
  });

  test("rejects an unknown key, a wrong type, and a value that is not JSON", () => {
    const c = copy();
    c.budgets.max_wrok = 1;
    rejects(c, /^config\.budgets\.max_wrok: unknown key$/);
    const d = copy();
    d.timers.heartbeat_s = "30";
    rejects(d, /^config\.timers\.heartbeat_s: must be an integer$/);
    rejects(null, /^config: must be an object$/);
  });
});
