import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as t from '../core/types';

const design = readFileSync(new URL('../research/v2-tech-design.md', import.meta.url), 'utf8');

// The SQL block of design section 8 (until server/schema.sql exists, then read that instead).
function schemaSql(): string {
  const start = design.indexOf('\n## 8. Storage');
  const end = design.indexOf('\n## 9.', start);
  const section = design.slice(start, end);
  const m = section.match(/```sql\n([\s\S]*?)\n```/);
  if (!m) throw new Error('no sql block in design section 8');
  return m[1] as string;
}

// Every `CHECK (col IN ('a', 'b'))` over text values, keyed by table.column.
function checkLists(sql: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const block of sql.split(/CREATE TABLE /).slice(1)) {
    const table = block.match(/^(\w+)/)![1];
    for (const m of block.matchAll(/CHECK \((\w+) IN\s*\(([^)]*)\)\)/g)) {
      const values = [...(m[2] as string).matchAll(/'([^']*)'/g)].map((v) => v[1] as string);
      if (values.length > 0) out[`${table}.${m[1]}`] = values;
    }
  }
  return out;
}

const expected: Record<string, readonly string[]> = {
  'factory.halt_reason': t.HALT_REASONS,
  'factory.baseline': t.BASELINES,
  'tickets.phase': t.PHASES,
  'tickets.park_reason': t.TICKET_PARK_REASONS,
  'tickets.pr': t.PR_STATES,
  'tickets.ci': t.CI_STATES,
  'jobs.kind': t.JOB_KINDS,
  'jobs.cause': t.JOB_CAUSES,
  'jobs.state': t.JOB_STATES,
  'jobs.park_reason': t.JOB_PARK_REASONS,
  'jobs.outcome': t.JOB_OUTCOMES,
  'effects.kind': t.EFFECT_KINDS,
  'effects.state': t.EFFECT_STATES,
};

describe('enums equal the schema CHECK lists', () => {
  const found = checkLists(schemaSql());

  it('covers every text CHECK list in the schema, so a new one needs an enum', () => {
    expect(Object.keys(found).sort()).toEqual(Object.keys(expected).sort());
  });

  for (const [key, values] of Object.entries(expected)) {
    it(key, () => {
      expect([...values]).toEqual(found[key]);
    });
  }
});
