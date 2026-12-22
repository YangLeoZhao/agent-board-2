// envRefusals and templateRefusals stop the runner from starting when the
// environment or the agent's argument lists could replace the subscription
// token. Expected messages are taken from the current code.

import { describe, expect, test } from "vitest";
import type { Config } from "../core/types.ts";
import { envRefusals, FORBIDDEN_ENV, templateRefusals } from "./account.ts";

const SUFFIX = "set: each would replace the subscription token";
const envMessage = (...names: string[]): string => `${names.join(", ")} ${SUFFIX}`;

describe("envRefusals", () => {
  test("an empty env, or one with only unrelated names, is not refused", () => {
    expect(envRefusals({})).toEqual([]);
    expect(envRefusals({ PATH: "/usr/bin", HOME: "/home/x", ANTHROPIC_MODEL: "fake-model" })).toEqual([]);
  });

  test.each([...FORBIDDEN_ENV, "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"])("%s alone gives one message naming it", (name) => {
    expect(envRefusals({ PATH: "/usr/bin", [name]: "fake-value" })).toEqual([envMessage(name)]);
  });

  test("several at once give one message, names sorted and joined with a comma and a space", () => {
    const env = {
      CLAUDE_CODE_USE_BEDROCK: "1",
      ANTHROPIC_BASE_URL: "https://fake.invalid",
      ANTHROPIC_API_KEY: "fake-key",
      ANTHROPIC_AUTH_TOKEN: "fake-token",
      PATH: "/usr/bin",
    };
    expect(envRefusals(env)).toEqual([envMessage("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK")]);
  });

  test("a key with value undefined is ignored; a key set to the empty string is refused", () => {
    expect(envRefusals({ ANTHROPIC_API_KEY: undefined, CLAUDE_CODE_USE_BEDROCK: undefined })).toEqual([]);
    expect(envRefusals({ ANTHROPIC_API_KEY: "" })).toEqual([envMessage("ANTHROPIC_API_KEY")]);
    expect(envRefusals({ ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: "" })).toEqual([envMessage("ANTHROPIC_AUTH_TOKEN")]);
  });

  test("near misses are not refused", () => {
    expect(envRefusals({ CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth" })).toEqual([]);
    expect(envRefusals({ anthropic_api_key: "fake-key" })).toEqual([]);
  });

  test("the values never appear in the message", () => {
    const values = ["FAKE-VALUE-AAAA", "FAKE-VALUE-BBBB", "FAKE-VALUE-CCCC", "FAKE-VALUE-DDDD"];
    const env = {
      ANTHROPIC_API_KEY: values[0],
      ANTHROPIC_AUTH_TOKEN: values[1],
      ANTHROPIC_BASE_URL: values[2],
      CLAUDE_CODE_USE_BEDROCK: values[3],
    };
    const out = envRefusals(env).join("\n");
    expect(out).not.toBe("");
    for (const v of values) expect(out).not.toContain(v);
  });
});

type Agent = Config["agent"];
const agent = (lists: Partial<Pick<Agent, "build" | "review" | "probe">> = {}): Agent => ({
  max_turns: 10,
  probe_s: 60,
  build: ["-p", "--setting-sources", "user"],
  review: ["-p", "--setting-sources", "user"],
  probe: ["-p", "--setting-sources", "user"],
  ...lists,
});
const helperMessage = (k: string, arg: string): string => `config.agent.${k}: ${arg} could give the agent an apiKeyHelper`;

describe("templateRefusals", () => {
  test("clean argument lists are not refused", () => {
    expect(templateRefusals(agent())).toEqual([]);
    expect(templateRefusals(agent({ build: [], review: [], probe: [] }))).toEqual([]);
  });

  test("--settings and --settings=x.json are refused; --setting-sources and user are not", () => {
    expect(templateRefusals(agent({ build: ["--settings", "x.json"] }))).toEqual([helperMessage("build", "--settings")]);
    expect(templateRefusals(agent({ build: ["--settings=x.json"] }))).toEqual([helperMessage("build", "--settings=x.json")]);
    expect(templateRefusals(agent({ build: ["--setting-sources", "user"] }))).toEqual([]);
    expect(templateRefusals(agent({ build: ["--settingsx"] }))).toEqual([]);
  });

  test.each(["apiKeyHelper", "apikeyhelper", "APIKEYHELPER", '{"ApiKeyHelper":"echo x"}', "--foo=xapiKEYhelperx"])(
    "an argument containing %s is refused",
    (arg) => {
      expect(templateRefusals(agent({ review: ["-p", arg] }))).toEqual([helperMessage("review", arg)]);
    },
  );

  test("each message names its list, one message per bad argument", () => {
    const out = templateRefusals(agent({
      build: ["--settings=a.json", "-p", "apiKeyHelper"],
      review: ["-p"],
      probe: ["--settings", "b.json"],
    }));
    expect(out).toEqual([
      helperMessage("build", "--settings=a.json"),
      helperMessage("build", "apiKeyHelper"),
      helperMessage("probe", "--settings"),
    ]);
  });

  test("a long bad argument is cut to 40 characters in the message", () => {
    const arg = `--settings=${"x".repeat(100)}.json`;
    const [msg, ...rest] = templateRefusals(agent({ probe: [arg] }));
    expect(rest).toEqual([]);
    expect(msg).toBe(helperMessage("probe", arg.slice(0, 40)));
    expect(arg.slice(0, 40)).toHaveLength(40);
    expect(msg).not.toContain(arg.slice(0, 41));
  });

  // Current behaviour: the cut keeps the first 40 characters, so an inline
  // settings JSON that carries a helper command shows that command's start.
  test("the cut keeps the start of an inline helper command", () => {
    const arg = '--settings={"apiKeyHelper":"echo FAKE-SECRET-1234567890"}';
    expect(templateRefusals(agent({ build: [arg] }))).toEqual([helperMessage("build", '--settings={"apiKeyHelper":"echo FAKE-SE')]);
  });
});
