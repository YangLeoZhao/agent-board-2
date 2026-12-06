import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../core/config';

const load = () => JSON.parse(readFileSync(new URL('../factory.config.json', import.meta.url), 'utf8'));

describe('parseConfig', () => {
  it('accepts factory.config.json and returns it unchanged', () => {
    const raw = load();
    const r = parseConfig(raw);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.config).toEqual(raw);
  });

  it('rejects a missing key', () => {
    const raw = load();
    delete raw.timers.stuck_s;
    const r = parseConfig(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join('\n')).toContain('timers.stuck_s');
  });

  it('rejects a missing section', () => {
    const raw = load();
    delete raw.alerts;
    expect(parseConfig(raw).ok).toBe(false);
  });

  it('rejects a negative budget', () => {
    const raw = load();
    raw.budgets.max_work = -1;
    const r = parseConfig(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join('\n')).toContain('budgets.max_work');
  });

  it('rejects a model with no entry in the price table', () => {
    const raw = load();
    raw.models.review = 'claude-unpriced';
    const r = parseConfig(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join('\n')).toContain('models.review');
  });

  it('rejects an agent command with an unknown placeholder', () => {
    const raw = load();
    raw.agent.build.push('{ticket}');
    const r = parseConfig(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join('\n')).toContain('{ticket}');
  });

  it('accepts each of the four placeholders', () => {
    const raw = load();
    raw.agent.review = ['x', '{prompt}', '{model}', '{effort}', '{max_turns}'];
    expect(parseConfig(raw).ok).toBe(true);
  });
});
