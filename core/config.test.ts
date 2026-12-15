import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { DEFAULT_WAIT_UNVERIFIED_S, parseConfig } from "./config.ts";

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

  // #201: wait_unverified_s is optional, so the files (and an installed runner's copy, and its hash) need not change.
  test("accepts factory.config.json, with wait_unverified_s at its default", () => {
    expect(file.timers.wait_unverified_s).toBeUndefined();
    expect(parseConfig(file)).toEqual({ ok: true, config: { ...file, timers: { ...file.timers, wait_unverified_s: DEFAULT_WAIT_UNVERIFIED_S } } });
    expect(DEFAULT_WAIT_UNVERIFIED_S).toBe(300);
  });

  test("takes wait_unverified_s when given, and checks it", () => {
    const c = copy();
    c.timers.wait_unverified_s = 120;
    const r = parseConfig(c);
    expect(r.ok && r.config.timers.wait_unverified_s).toBe(120);
    c.timers.wait_unverified_s = 0;
    rejects(c, /^config\.timers\.wait_unverified_s: /);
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
    rejects(c, /^config\.agent\.build\[\d+\]: \{token\} is not one of /);
    const d = copy();
    d.agent.probe[d.agent.probe.length - 1] = "{maxturns}";
    rejects(d, /^config\.agent\.probe\[\d+\]: \{maxturns\} is not one of /);
  });

  test("rejects a placeholder that is only part of an argument", () => {
    const c = copy();
    c.agent.build.push("--model={model}");
    rejects(c, /^config\.agent\.build\[\d+\]: --model=\{model\} is not one of /);
    const d = copy();
    d.agent.review.push("x{prompt}");
    rejects(d, /^config\.agent\.review\[\d+\]: x\{prompt\} is not one of /);
    const e = copy();
    e.agent.review.push("{");
    rejects(e, /^config\.agent\.review\[\d+\]: \{ is not one of /);
  });

  test("accepts every allowed placeholder", () => {
    const c = copy();
    c.agent.review = ["x", "{prompt}", "{model}", "{effort}", "{max_turns}"];
    expect(parseConfig(c).ok).toBe(true);
  });

  test("rejects an effort that is not low, medium, high, xhigh or max", () => {
    const c = copy();
    c.models.effort = "huge";
    rejects(c, /^config\.models\.effort: must be one of low, medium, high, xhigh, max$/);
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      expect(parseConfig({ ...copy(), models: { ...file.models, effort } }).ok).toBe(true);
    }
  });

  test("rejects a price without cache_write", () => {
    const c = copy();
    delete c.prices["claude-opus-5-5"].cache_write;
    rejects(c, /^config\.prices\.claude-opus-5-5\.cache_write: missing$/);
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
