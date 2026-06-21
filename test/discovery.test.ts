import { describe, it, expect } from 'vitest';
import { parseRepoList, selectTargets } from '../src/discovery.js';
import { DEFAULT_CONFIG } from '../src/config.js';

const SAMPLE = JSON.stringify([
  { name: 'connectors', defaultBranchRef: { name: 'dev' }, isArchived: false, isFork: false },
  { name: 'old-thing', defaultBranchRef: { name: 'main' }, isArchived: true, isFork: false },
  { name: 'forked-lib', defaultBranchRef: { name: 'main' }, isArchived: false, isFork: true },
  { name: 'bluecopa-seed', defaultBranchRef: { name: 'dev' }, isArchived: false, isFork: false },
  { name: 'empty-repo', defaultBranchRef: null, isArchived: false, isFork: false },
  { name: 'blui', defaultBranchRef: { name: 'dev' }, isArchived: false, isFork: false },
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

  it('includes archived repos when includeArchived is true', () => {
    const cfg = { ...DEFAULT_CONFIG, includeArchived: true, ignoreRepos: ['bluecopa-seed'] };
    const names = selectTargets(parseRepoList(SAMPLE), cfg).map((t) => t.name);
    expect(names).toContain('old-thing');
  });
});
