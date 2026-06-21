import { describe, it, expect } from 'vitest';
import {
  formatNumber, formatNet, columnsFor, renderTable, toCsv,
  resolveHierarchy, buildDrillTree, renderDrillTree, drillTreeToCsv,
  type DrillNode,
} from '../src/report.js';
import type { ReportRow } from '../src/types.js';

// Per-level rows for hierarchy ['dev','project','filetype'] (as runHierarchy would return).
const L1: ReportRow[] = [ // by dev
  { dev: 'satya', commits: 30, added: 300, deleted: 100, net: 200, churn: 400 },
  { dev: 'ravi',  commits: 10, added: 150, deleted: 20,  net: 130, churn: 170 },
];
const L2: ReportRow[] = [ // by dev, project
  { dev: 'satya', project: 'bluedb', commits: 20, added: 200, deleted: 60, net: 140, churn: 260 },
  { dev: 'satya', project: 'samyx',  commits: 10, added: 100, deleted: 40, net: 60,  churn: 140 },
  { dev: 'ravi',  project: 'bluedb', commits: 10, added: 150, deleted: 20, net: 130, churn: 170 },
];
const L3: ReportRow[] = [ // by dev, project, filetype
  { dev: 'satya', project: 'bluedb', filetype: 'TypeScript', commits: 0, added: 160, deleted: 50, net: 110, churn: 210 },
  { dev: 'satya', project: 'bluedb', filetype: 'SQL',        commits: 0, added: 40,  deleted: 10, net: 30,  churn: 50 },
  { dev: 'satya', project: 'samyx',  filetype: 'TypeScript', commits: 0, added: 100, deleted: 40, net: 60,  churn: 140 },
  { dev: 'ravi',  project: 'bluedb', filetype: 'TypeScript', commits: 0, added: 150, deleted: 20, net: 130, churn: 170 },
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

describe('resolveHierarchy', () => {
  it('returns null when no drilldown chain is given', () => {
    expect(resolveHierarchy('dev', undefined, undefined)).toBeNull();
    expect(resolveHierarchy('dev', [], undefined)).toBeNull();
  });
  it('returns [by, ...chain] for valid combos', () => {
    expect(resolveHierarchy('dev', ['project', 'filetype'], undefined)).toEqual(['dev', 'project', 'filetype']);
    expect(resolveHierarchy('filetype', ['dev', 'project'], undefined)).toEqual(['filetype', 'dev', 'project']);
  });
  it('throws when combined with trend', () => {
    expect(() => resolveHierarchy('dev', ['project'], 'month')).toThrow(/trend/);
  });
  it('throws when by is dev-project', () => {
    expect(() => resolveHierarchy('dev-project', ['filetype'], undefined)).toThrow(/dev-project/);
  });
  it('throws on a duplicate dimension', () => {
    expect(() => resolveHierarchy('dev', ['dev'], undefined)).toThrow(/distinct/);
    expect(() => resolveHierarchy('dev', ['project', 'project'], undefined)).toThrow(/distinct/);
  });
  it('throws on an unknown chain dim', () => {
    expect(() => resolveHierarchy('dev', ['bogus' as never], undefined)).toThrow(/one of/);
  });
});

describe('buildDrillTree', () => {
  it('builds a depth-3 tree with subtotals straight from each level (no summing)', () => {
    const roots = buildDrillTree([L1, L2, L3], ['dev', 'project', 'filetype'], 'churn', 25);
    expect(roots.map((r) => r.key)).toEqual(['satya', 'ravi']); // churn 400 > 170
    const satya = roots[0];
    expect(satya.row).toMatchObject({ commits: 30, added: 300, churn: 400 }); // exact, from L1
    expect(satya.children.map((c) => c.key)).toEqual(['bluedb', 'samyx']); // churn 260 > 140
    const bluedb = satya.children[0];
    expect(bluedb.dim).toBe('project');
    expect(bluedb.children.map((c) => c.key)).toEqual(['TypeScript', 'SQL']); // churn 210 > 50
    expect(bluedb.children[0].dim).toBe('filetype');
  });

  it('top caps level-1 groups only; deeper levels keep all children', () => {
    const roots = buildDrillTree([L1, L2, L3], ['dev', 'project', 'filetype'], 'churn', 1);
    expect(roots.map((r) => r.key)).toEqual(['satya']); // ravi dropped
    expect(roots[0].children.map((c) => c.key)).toEqual(['bluedb', 'samyx']); // both kept
    expect(roots[0].children[0].children).toHaveLength(2); // TypeScript + SQL kept
  });

  it('breaks metric ties by key ascending (deterministic)', () => {
    const rows: ReportRow[] = [
      { filetype: 'SQL', commits: 0, added: 10, deleted: 0, net: 10, churn: 10 },
      { filetype: 'Go',  commits: 0, added: 10, deleted: 0, net: 10, churn: 10 },
    ];
    const roots = buildDrillTree([rows], ['filetype'], 'churn', 25);
    expect(roots.map((r) => r.key)).toEqual(['Go', 'SQL']); // equal churn -> key asc
  });
});

describe('renderDrillTree', () => {
  it('nests with └ and blanks commits on language rows', () => {
    const roots = buildDrillTree([L1, L2, L3], ['dev', 'project', 'filetype'], 'churn', 25);
    const out = renderDrillTree(roots, ['dev', 'project', 'filetype'], 'all');
    expect(out).toContain('Developer');
    expect(out).toContain('satya');
    expect(out).toContain('└ bluedb');
    expect(out).toContain('└ TypeScript');
    // a dev row shows its commit count; the language rows show a dash
    expect(out).toContain('30');
    expect(out).toMatch(/TypeScript[^\n]*-/);
  });

  it('drops the Commits column for an all-language view', () => {
    const roots = buildDrillTree([L3.filter((r) => r.dev === 'satya' && r.project === 'bluedb')
      .map((r) => ({ filetype: r.filetype, commits: r.commits, added: r.added, deleted: r.deleted, net: r.net, churn: r.churn }))],
      ['filetype'], 'churn', 25);
    const out = renderDrillTree(roots, ['filetype'], 'all');
    expect(out).toContain('Language');
    expect(out).not.toContain('Commits');
  });
});

describe('drillTreeToCsv', () => {
  it('flattens to leaf rows carrying every ancestor key; commits blank on language leaves', () => {
    const roots = buildDrillTree([L1, L2, L3], ['dev', 'project', 'filetype'], 'churn', 25);
    const csv = drillTreeToCsv(roots, ['dev', 'project', 'filetype'], 'all');
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe('dev,project,filetype,commits,added,deleted,net,churn');
    // first leaf: satya/bluedb/TypeScript (churn 210), commits blank
    expect(lines[1]).toBe('satya,bluedb,TypeScript,,160,50,110,210');
    expect(lines.every((l) => !l.includes('└'))).toBe(true);
  });
});

describe('columnsFor filetype (flat)', () => {
  it('emits a Language column and omits Commits', () => {
    expect(columnsFor('filetype', 'all').map((c) => c.key)).toEqual(['filetype', 'added', 'deleted', 'net', 'churn']);
  });
  it('adds a Period column under trend, still no Commits', () => {
    expect(columnsFor('filetype', 'churn', 'month').map((c) => c.key)).toEqual(['filetype', 'period', 'churn']);
  });
});
