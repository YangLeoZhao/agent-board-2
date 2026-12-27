// What a job's time went to (T359): only fixed words and bounded numbers pass.
import { describe, expect, test } from "vitest";
import { WORK_COMMANDS_MAX, WORK_DROPPED, WORK_LABELS, isWork, workOr, type Work, type WorkCommand } from "./work.ts";

const COMMAND: WorkCommand = { what: "check", s: 812, exit: null, ended: false };
const WORK: Work = { clone_s: 9, vm_s: 41, session_s: 2700, load: [3.1, 11.4], more: 0, commands: [COMMAND] };

// The longest a load prints as JSON: 17 digits behind "0.00000".
const LONGEST_LOAD = 0.0000010000000000000002;

const command = (over: Record<string, unknown>) => ({ ...WORK, commands: [{ ...COMMAND, ...over }] });
const drop = (k: keyof Work) => Object.fromEntries(Object.entries(WORK).filter(([key]) => key !== k));

describe("isWork", () => {
  // Written out: a word or a command more is a change made on purpose, here too, and a runner that sends it to an
  // older server has its `work` dropped (T367).
  test("the nine words and the twenty commands", () => {
    expect(WORK_LABELS).toEqual(["install", "check", "suite", "test-file", "types", "model-check", "conformance", "simulation", "other"]);
    expect(WORK_COMMANDS_MAX).toBe(20);
  });

  test.each<[string, Work]>([
    ["the ticket's example", WORK],
    ["nothing begun", { clone_s: null, vm_s: null, session_s: null, load: [0, 0], more: 0, commands: [] }],
    ["every label", { ...WORK, commands: WORK_LABELS.map((what, i) => ({ what, s: 60 + i, exit: i, ended: true })) }],
    ["at its upper limits", {
      clone_s: 86_400, vm_s: 86_400, session_s: 86_400, load: [1_000, 1_000], more: 10_000,
      commands: Array.from({ length: WORK_COMMANDS_MAX }, () => ({ what: "other" as const, s: 86_400, exit: 255, ended: true })),
    }],
    ["a load with a fraction", { ...WORK, load: [LONGEST_LOAD, 999.9999999999999] }],
  ])("%s passes", (_, w) => {
    expect(isWork(w)).toBe(true);
    expect(isWork(JSON.parse(JSON.stringify(w)))).toBe(true);
  });

  test("the largest that passes is under 1,500 characters", () => {
    const w: Work = {
      clone_s: 86_400, vm_s: 86_400, session_s: 86_400, load: [LONGEST_LOAD, LONGEST_LOAD], more: 10_000,
      commands: Array.from({ length: WORK_COMMANDS_MAX }, () => ({ what: "model-check" as const, s: 86_400, exit: 255, ended: false })),
    };
    expect(Math.max(...WORK_LABELS.map((l) => l.length))).toBe("model-check".length);
    expect(String(LONGEST_LOAD)).toHaveLength(24);
    expect(isWork(w)).toBe(true);
    expect(JSON.stringify(w).length).toBeLessThan(1_500);
  });

  test.each<[string, unknown]>([
    ["null", null],
    ["an array", [WORK]],
    ["a string", JSON.stringify(WORK)],
    ["a field more", { ...WORK, host: "a" }],
    ["a field more on a command", command({ cmd: "npm test" })],
    ...(Object.keys(WORK) as (keyof Work)[]).map((k): [string, unknown] => [`without ${k}`, drop(k)]),
    ["a command without ended", { ...WORK, commands: [{ what: "check", s: 1, exit: null }] }],
    ["a command's own text for what", command({ what: "npm run check" })],
    ["a file for what", command({ what: "core/work.test.ts" })],
    ["a label in capitals", command({ what: "CHECK" })],
    ["a null what", command({ what: null })],
    ["a good command and then a bad one", { ...WORK, commands: [COMMAND, { ...COMMAND, what: "npm test" }] }],
    ["a bad twentieth command", {
      ...WORK, commands: [...Array.from({ length: WORK_COMMANDS_MAX - 1 }, () => COMMAND), { ...COMMAND, exit: 256 }],
    }],
    [`${WORK_COMMANDS_MAX + 1} commands`, { ...WORK, commands: Array.from({ length: WORK_COMMANDS_MAX + 1 }, () => COMMAND) }],
    ["commands that are not a list", { ...WORK, commands: { 0: COMMAND } }],
    ["a command that is not an object", { ...WORK, commands: ["check"] }],
    ["seconds of a command over a day", command({ s: 86_401 })],
    ["negative seconds of a command", command({ s: -1 })],
    ["a fraction of a second", command({ s: 1.5 })],
    ["seconds as text", command({ s: "812" })],
    ["a null s", command({ s: null })],
    ["an exit over 255", command({ exit: 256 })],
    ["a negative exit", command({ exit: -1 })],
    ["an exit with a fraction", command({ exit: 1.5 })],
    ["ended as a number", command({ ended: 0 })],
    ["clone seconds over a day", { ...WORK, clone_s: 86_401 }],
    ["machine seconds over a day", { ...WORK, vm_s: 86_401 }],
    ["session seconds over a day", { ...WORK, session_s: 86_401 }],
    ["negative session seconds", { ...WORK, session_s: -1 }],
    ["session seconds with a fraction", { ...WORK, session_s: 2700.5 }],
    ["more over 10,000", { ...WORK, more: 10_001 }],
    ["a negative more", { ...WORK, more: -1 }],
    ["a null more", { ...WORK, more: null }],
    ["a null load", { ...WORK, load: null }],
    ["one load", { ...WORK, load: [3.1] }],
    ["three loads", { ...WORK, load: [3.1, 11.4, 2] }],
    ["a load over 1,000", { ...WORK, load: [3.1, 1_000.5] }],
    ["a negative load", { ...WORK, load: [-0.1, 11.4] }],
    ["a load that is not a number", { ...WORK, load: [3.1, "11.4"] }],
    ["a load that is not finite", { ...WORK, load: [Infinity, 11.4] }],
    ["a load that is NaN", { ...WORK, load: [NaN, 11.4] }],
  ])("%s does not pass", (_, v) => {
    expect(isWork(v)).toBe(false);
  });
});

describe("workOr", () => {
  test("a work that passes is itself, as it was sent", () => {
    const sent = JSON.parse(JSON.stringify(WORK));
    expect(workOr(sent)).toBe(sent);
    expect(workOr(sent)).toEqual(WORK);
  });

  test.each<[string, unknown]>([
    ["a word more", command({ what: "lint" })],
    ["a field more", { ...WORK, host: "a" }],
    ["a command's own text", command({ what: "npm run check" })],
    ["null", null],
    ["a text", "npm test"],
  ])("%s is the word", (_, v) => {
    expect(WORK_DROPPED).toBe("dropped");
    expect(workOr(v)).toBe("dropped");
  });
});
