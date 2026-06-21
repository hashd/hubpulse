import { describe, it, expect } from 'vitest';
import { parseRepoList, selectTargets } from '../src/discovery.js';
import { DEFAULT_CONFIG } from '../src/config.js';

const SAMPLE = JSON.stringify([
  { name: 'connectors', defaultBranchRef: { name: 'dev' }, isArchived: false, isFork: false, pushedAt: '2026-06-01T00:00:00Z' },
  { name: 'old-thing', defaultBranchRef: { name: 'main' }, isArchived: true, isFork: false, pushedAt: '2024-01-01T00:00:00Z' },
  { name: 'forked-lib', defaultBranchRef: { name: 'main' }, isArchived: false, isFork: true, pushedAt: '2026-01-01T00:00:00Z' },
  { name: 'bluecopa-seed', defaultBranchRef: { name: 'dev' }, isArchived: false, isFork: false, pushedAt: '2026-05-01T00:00:00Z' },
  { name: 'empty-repo', defaultBranchRef: null, isArchived: false, isFork: false, pushedAt: null },
  { name: 'blui', defaultBranchRef: { name: 'dev' }, isArchived: false, isFork: false, pushedAt: '2026-06-10T00:00:00Z' },
]);

describe('parseRepoList', () => {
  it('parses gh JSON output', () => {
    const repos = parseRepoList(SAMPLE);
    expect(repos).toHaveLength(6);
    expect(repos[0].name).toBe('connectors');
  });
});

describe('selectTargets', () => {
  it('drops archived, forks, ignored repos, and null-default-branch repos', () => {
    const cfg = { ...DEFAULT_CONFIG, ignoreRepos: ['bluecopa-seed', 'local-dev-infra'] };
    const targets = selectTargets(parseRepoList(SAMPLE), cfg);
    expect(targets.map((t) => t.name).sort()).toEqual(['blui', 'connectors']);
    expect(targets.find((t) => t.name === 'connectors')).toMatchObject({
      defaultBranch: 'dev', cloneUrl: 'git@github.com:bluecopa/connectors.git',
    });
  });

  it('includes forks when includeForks is true', () => {
    const cfg = { ...DEFAULT_CONFIG, includeForks: true, ignoreRepos: ['bluecopa-seed'] };
    const names = selectTargets(parseRepoList(SAMPLE), cfg).map((t) => t.name);
    expect(names).toContain('forked-lib');
  });
});
