// parseConfig: validate factory.config.json (design §3.13) into a Config, or
// return every error found. Unknown keys are errors, so a typo cannot pass as
// a missing key with a default.

import { EFFORTS, MERGE_METHODS, type Config } from "./types.ts";

export type ConfigResult = { ok: true; config: Config } | { ok: false; errors: string[] };

const PLACEHOLDERS = new Set(["{prompt}", "{model}", "{effort}", "{max_turns}"]);

type Check = (v: unknown, path: string, errors: string[]) => void;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function int(min: number): Check {
  return (v, path, errors) => {
    if (typeof v !== "number" || !Number.isSafeInteger(v)) errors.push(`${path}: must be an integer`);
    else if (v < min) errors.push(`${path}: must be at least ${min}`);
  };
}

const text: Check = (v, path, errors) => {
  if (typeof v !== "string" || v === "") errors.push(`${path}: must be a non-empty string`);
};

const repoName: Check = (v, path, errors) => {
  if (typeof v !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(v)) errors.push(`${path}: must be "owner/name"`);
};

function oneOf(values: readonly string[]): Check {
  return (v, path, errors) => {
    if (typeof v !== "string" || !values.includes(v)) errors.push(`${path}: must be one of ${values.join(", ")}`);
  };
}

function list(item: Check, minLength: number): Check {
  return (v, path, errors) => {
    if (!Array.isArray(v)) return void errors.push(`${path}: must be an array`);
    if (v.length < minLength) errors.push(`${path}: must have at least ${minLength} entries`);
    v.forEach((x, i) => item(x, `${path}[${i}]`, errors));
  };
}

const command: Check = (v, path, errors) => {
  list(text, 1)(v, path, errors);
  if (!Array.isArray(v)) return;
  // A placeholder fills one whole argument; any other brace is an error (design §9).
  v.forEach((arg, i) => {
    if (typeof arg === "string" && /[{}]/.test(arg) && !PLACEHOLDERS.has(arg)) {
      errors.push(`${path}[${i}]: ${arg} is not one of ${[...PLACEHOLDERS].join(", ")}`);
    }
  });
};

// A key a config written before it may leave out; parseConfig gives it its default.
const OPTIONAL = new WeakSet<Check>();
const optional = (check: Check): Check => {
  const c: Check = (v, path, errors) => check(v, path, errors);
  OPTIONAL.add(c);
  return c;
};

function object(fields: Record<string, Check>): Check {
  return (v, path, errors) => {
    if (!isObject(v)) return void errors.push(`${path}: must be an object`);
    for (const [key, check] of Object.entries(fields)) {
      if (!(key in v)) {
        if (!OPTIONAL.has(check)) errors.push(`${path}.${key}: missing`);
      } else check(v[key], `${path}.${key}`, errors);
    }
    for (const key of Object.keys(v)) {
      if (!(key in fields)) errors.push(`${path}.${key}: unknown key`);
    }
  };
}

function record(value: Check): Check {
  return (v, path, errors) => {
    if (!isObject(v)) return void errors.push(`${path}: must be an object`);
    for (const [key, x] of Object.entries(v)) value(x, `${path}.${key}`, errors);
  };
}

const positive = int(1);
// A ticket at the owner whose diff no reading could vouch for is alerted after this long (#201).
export const DEFAULT_WAIT_UNVERIFIED_S = 300;
const nonNegative = int(0);

const configCheck = object({
  repo: object({ name: repoName, main: text, required_checks: list(text, 1), merge_method: oneOf(MERGE_METHODS) }),
  budgets: object({ max_work: nonNegative, max_env: nonNegative }),
  models: object({ build: text, review: text, effort: oneOf(EFFORTS) }),
  agent: object({ max_turns: positive, build: command, review: command, probe: command, probe_s: positive }),
  prices: record(object({ input: nonNegative, output: nonNegative, cache_read: nonNegative, cache_write: nonNegative })),
  limits: object({
    build: object({ wall_s: positive }),
    review: object({ wall_s: positive }),
    diff: object({ max_files: positive, max_bytes: positive }),
  }),
  timers: object({
    heartbeat_s: positive, lease_ttl_s: positive, ci_timeout_s: positive, ci_start_s: positive,
    sweep_active_s: positive, sweep_job_s: positive,
    wait_owner_s: positive, wait_unverified_s: optional(positive), wait_approve_s: positive, no_runner_s: positive, stuck_s: positive,
  }),
  alerts: object({ repo: repoName, mention: text, repeat_s: list(positive, 1) }),
});

export function parseConfig(json: unknown): ConfigResult {
  const errors: string[] = [];
  configCheck(json, "config", errors);
  if (errors.length > 0) return { ok: false, errors };
  // #201: optional, so an installed runner's config, which predates it, keeps its hash and still parses.
  const raw = json as Config;
  const config: Config = { ...raw, timers: { ...raw.timers, wait_unverified_s: raw.timers.wait_unverified_s ?? DEFAULT_WAIT_UNVERIFIED_S } };
  for (const role of ["build", "review"] as const) {
    const model = config.models[role];
    if (!Object.hasOwn(config.prices, model)) errors.push(`config.models.${role}: ${model} has no entry in config.prices`);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, config };
}
