import { describe, it, expect } from 'vitest';
import {
  formatNumber, formatNet, columnsFor, renderTable, toCsv,
  groupDrilldown, renderDrilldownTable, resolveDrilldownPrimary,
} from '../src/report.js';
import type { ReportRow } from '../src/types.js';

const DP_ROWS: ReportRow[] = [
  { dev: 'Alice', project: 'api', commits: 10, added: 100, deleted: 20, net: 80, churn: 120 },
  { dev: 'Alice', project: 'web', commits: 5, added: 50, deleted: 10, net: 40, churn: 60 },
  { dev: 'Bob', project: 'api', commits: 8, added: 200, deleted: 50, net: 150, churn: 250 },
];

const ROWS: ReportRow[] = [
  { dev: 'Alice', commits: 42, added: 3120, deleted: 1840, net: 1280, churn: 4960 },
  { dev: 'Bob', commits: 31, added: 2005, deleted: 420, net: 1585, churn: 2425 },
];

describe('formatting', () => {
  it('adds thousands separators', () => expect(formatNumber(3120)).toBe('3,120'));
  it('signs net values', () => {
    expect(formatNet(1280)).toBe('+1,280');
    expect(formatNet(-40)).toBe('-40');
  });
  it('signs zero as +0', () => expect(formatNet(0)).toBe('+0'));
});

describe('columnsFor', () => {
  it('all-metric by dev shows the four LOC columns + commits', () => {
    const cols = columnsFor('dev', 'all').map((c) => c.key);
    expect(cols).toEqual(['dev', 'commits', 'added', 'deleted', 'net', 'churn']);
  });
  it('single-metric shows only that column', () => {
    expect(columnsFor('dev', 'churn').map((c) => c.key)).toEqual(['dev', 'commits', 'churn']);
  });
  it('dev-project trend adds project and period columns', () => {
    expect(columnsFor('dev-project', 'all', 'month').map((c) => c.key))
      .toEqual(['dev', 'project', 'period', 'commits', 'added', 'deleted', 'net', 'churn']);
  });
});

describe('renderTable', () => {
  it('renders headers and values', () => {
    const out = renderTable(ROWS, 'dev', 'all');
    expect(out).toContain('Developer');
    expect(out).toContain('Alice');
    expect(out).toContain('3,120');
    expect(out).toContain('+1,280');
  });

  it('renders a second row with its formatted churn', () => {
    const out = renderTable(ROWS, 'dev', 'churn');
    expect(out).toContain('Bob');
    expect(out).toContain('2,425'); // Bob's churn, thousands-separated
  });
});

describe('toCsv', () => {
  it('emits a header and raw numeric rows', () => {
    const csv = toCsv(ROWS, 'dev', 'all');
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe('dev,commits,added,deleted,net,churn');
    expect(lines[1]).toBe('Alice,42,3120,1840,1280,4960');
  });
  it('quotes fields containing commas', () => {
    const csv = toCsv([{ dev: 'Last, First', commits: 1, added: 1, deleted: 0, net: 1, churn: 1 }], 'dev', 'all');
    expect(csv).toContain('"Last, First"');
  });
});

describe('groupDrilldown', () => {
  it('groups by primary, subtotals = sum of children, orders groups + children by sort desc', () => {
    const groups = groupDrilldown(DP_ROWS, 'dev', 'churn', 25);
    expect(groups.map((g) => g.subtotal.dev)).toEqual(['Bob', 'Alice']); // churn 250 > 180
    const alice = groups.find((g) => g.subtotal.dev === 'Alice')!;
    expect(alice.subtotal).toMatchObject({ commits: 15, added: 150, deleted: 30, net: 120, churn: 180 });
    expect(alice.children.map((c) => c.project)).toEqual(['api', 'web']); // churn 120 > 60
  });

  it('top limits the number of PRIMARY groups, not the children', () => {
    // Give the surviving top group (Bob) TWO projects so the children-not-truncated
    // invariant is actually exercised (not vacuously true).
    const rows: ReportRow[] = [
      { dev: 'Bob', project: 'api', commits: 8, added: 200, deleted: 50, net: 150, churn: 250 },
      { dev: 'Bob', project: 'web', commits: 3, added: 90, deleted: 10, net: 80, churn: 100 },
      { dev: 'Alice', project: 'api', commits: 10, added: 100, deleted: 20, net: 80, churn: 120 },
    ];
    const groups = groupDrilldown(rows, 'dev', 'churn', 1); // Bob total churn 350 > Alice 120
    expect(groups).toHaveLength(1); // Alice's group dropped by top=1
    expect(groups[0].subtotal.dev).toBe('Bob');
    expect(groups[0].children).toHaveLength(2); // BOTH of Bob's projects kept — children not truncated
  });

  it('works in the inverse direction (by project, drilldown dev)', () => {
    const groups = groupDrilldown(DP_ROWS, 'project', 'churn', 25);
    expect(groups.map((g) => g.subtotal.project)).toEqual(['api', 'web']); // 370 > 60
    const api = groups.find((g) => g.subtotal.project === 'api')!;
    expect(api.subtotal).toMatchObject({ commits: 18, added: 300, deleted: 70, net: 230, churn: 370 });
    expect(api.children.map((c) => c.dev)).toEqual(['Bob', 'Alice']); // churn 250 > 120
  });

  it('respects a different sort key (net)', () => {
    const groups = groupDrilldown(DP_ROWS, 'dev', 'net', 25);
    expect(groups.map((g) => g.subtotal.dev)).toEqual(['Bob', 'Alice']); // net 150 > 120
  });
});

describe('renderDrilldownTable', () => {
  it('renders primary subtotal rows with indented secondary children', () => {
    const groups = groupDrilldown(DP_ROWS, 'dev', 'churn', 25);
    const out = renderDrilldownTable(groups, 'dev', 'all');
    expect(out).toContain('Developer');
    expect(out).toContain('Alice');
    expect(out).toContain('└ api'); // indented secondary (project) child
    expect(out).toContain('└ web');
    expect(out).toContain('+120'); // Alice subtotal net, signed
  });
});

describe('drill-down CSV (flat dev,project rows via toCsv)', () => {
  it('emits flat rows with both columns in hierarchical order, no subtotal/glyph rows', () => {
    const groups = groupDrilldown(DP_ROWS, 'dev', 'churn', 25);
    const flat = groups.flatMap((g) => g.children);
    const csv = toCsv(flat, 'dev-project', 'all');
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe('dev,project,commits,added,deleted,net,churn');
    expect(lines[1]).toBe('Bob,api,8,200,50,150,250'); // Bob group first (churn 250)
    expect(lines[2]).toBe('Alice,api,10,100,20,80,120');
    expect(lines[3]).toBe('Alice,web,5,50,10,40,60');
    expect(lines.every((l) => !l.includes('└'))).toBe(true); // no tree glyphs in CSV
  });
});

describe('resolveDrilldownPrimary', () => {
  it('returns the primary dim for valid combos', () => {
    expect(resolveDrilldownPrimary('dev', 'project', undefined)).toBe('dev');
    expect(resolveDrilldownPrimary('project', 'dev', undefined)).toBe('project');
  });
  it('returns null when no drilldown requested', () => {
    expect(resolveDrilldownPrimary('dev', undefined, undefined)).toBeNull();
  });
  it('throws when drilldown equals by', () => {
    expect(() => resolveDrilldownPrimary('dev', 'dev', undefined)).toThrow();
  });
  it('throws when by is dev-project', () => {
    expect(() => resolveDrilldownPrimary('dev-project', 'project', undefined)).toThrow();
  });
  it('throws when combined with trend', () => {
    expect(() => resolveDrilldownPrimary('dev', 'project', 'month')).toThrow();
  });
});
