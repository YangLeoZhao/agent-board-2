import type { Config } from './types';

export type ParseResult = { ok: true; config: Config } | { ok: false; errors: string[] };

const PLACEHOLDERS = new Set(['prompt', 'model', 'effort', 'max_turns']);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseConfig(input: unknown): ParseResult {
  const errors: string[] = [];

  const obj = (v: unknown, path: string): Obj => {
    if (isObj(v)) return v;
    errors.push(`${path}: missing or not an object`);
    return {};
  };
  const str = (o: Obj, k: string, path: string): string => {
    const v = o[k];
    if (typeof v === 'string' && v !== '') return v;
    errors.push(`${path}.${k}: missing or not a non-empty string`);
    return '';
  };
  const int = (o: Obj, k: string, path: string, min: number): number => {
    const v = o[k];
    if (typeof v === 'number' && Number.isInteger(v) && v >= min) return v;
    errors.push(`${path}.${k}: missing or not an integer >= ${min}`);
    return 0;
  };
  const strs = (o: Obj, k: string, path: string): string[] => {
    const v = o[k];
    if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string')) return v as string[];
    errors.push(`${path}.${k}: missing or not a non-empty list of strings`);
    return [];
  };
  const ints = (o: Obj, k: string, path: string, min: number): number[] => {
    const v = o[k];
    if (Array.isArray(v) && v.length > 0 && v.every((x) => Number.isInteger(x) && x >= min)) return v as number[];
    errors.push(`${path}.${k}: missing or not a non-empty list of integers >= ${min}`);
    return [];
  };
  const command = (o: Obj, k: string): string[] => {
    const argv = strs(o, k, 'agent');
    for (const arg of argv) {
      for (const m of arg.matchAll(/\{([^{}]*)\}/g)) {
        if (!PLACEHOLDERS.has(m[1] ?? '')) errors.push(`agent.${k}: unknown placeholder {${m[1]}}`);
      }
    }
    return argv;
  };

  const root = obj(input, 'config');

  const r = obj(root.repo, 'repo');
  const repo = {
    name: str(r, 'name', 'repo'),
    main: str(r, 'main', 'repo'),
    required_checks: strs(r, 'required_checks', 'repo'),
    merge_method: str(r, 'merge_method', 'repo'),
  };

  const b = obj(root.budgets, 'budgets');
  const budgets = { max_work: int(b, 'max_work', 'budgets', 0), max_env: int(b, 'max_env', 'budgets', 0) };

  const m = obj(root.models, 'models');
  const models = {
    build: str(m, 'build', 'models'),
    review: str(m, 'review', 'models'),
    effort: str(m, 'effort', 'models'),
  };

  const a = obj(root.agent, 'agent');
  const agent = {
    max_turns: int(a, 'max_turns', 'agent', 1),
    build: command(a, 'build'),
    review: command(a, 'review'),
    probe: command(a, 'probe'),
    probe_s: int(a, 'probe_s', 'agent', 1),
  };

  const pr = obj(root.prices, 'prices');
  const prices: Config['prices'] = {};
  for (const [name, entry] of Object.entries(pr)) {
    const e = obj(entry, `prices.${name}`);
    const p = `prices.${name}`;
    prices[name] = { input: int(e, 'input', p, 0), output: int(e, 'output', p, 0), cache_read: int(e, 'cache_read', p, 0) };
  }
  if (Object.keys(pr).length === 0) errors.push('prices: missing or empty');
  for (const k of ['build', 'review'] as const) {
    if (models[k] && !(models[k] in prices)) errors.push(`models.${k}: ${models[k]} has no entry in prices`);
  }

  const l = obj(root.limits, 'limits');
  const lb = obj(l.build, 'limits.build');
  const lr = obj(l.review, 'limits.review');
  const ld = obj(l.diff, 'limits.diff');
  const limits = {
    build: { wall_s: int(lb, 'wall_s', 'limits.build', 1) },
    review: { wall_s: int(lr, 'wall_s', 'limits.review', 1) },
    diff: { max_files: int(ld, 'max_files', 'limits.diff', 1), max_bytes: int(ld, 'max_bytes', 'limits.diff', 1) },
  };

  const t = obj(root.timers, 'timers');
  const timers = {
    heartbeat_s: int(t, 'heartbeat_s', 'timers', 1),
    lease_ttl_s: int(t, 'lease_ttl_s', 'timers', 1),
    ci_timeout_s: int(t, 'ci_timeout_s', 'timers', 1),
    sweep_active_s: int(t, 'sweep_active_s', 'timers', 1),
    sweep_job_s: int(t, 'sweep_job_s', 'timers', 1),
    wait_owner_s: int(t, 'wait_owner_s', 'timers', 1),
    wait_approve_s: int(t, 'wait_approve_s', 'timers', 1),
    no_runner_s: int(t, 'no_runner_s', 'timers', 1),
    stuck_s: int(t, 'stuck_s', 'timers', 1),
  };

  const al = obj(root.alerts, 'alerts');
  const alerts = { repo: str(al, 'repo', 'alerts'), mention: str(al, 'mention', 'alerts'), repeat_s: ints(al, 'repeat_s', 'alerts', 1) };

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, config: { repo, budgets, models, agent, prices, limits, timers, alerts } };
}
