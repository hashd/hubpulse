import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, cloneUrlFor, DEFAULT_IGNORE_FILES } from '../src/config.js';

describe('loadConfig', () => {
  it('writes a default config file when none exists and returns defaults', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
    const cfg = loadConfig(dir);
    expect(cfg.org).toBe('bluecopa');
    expect(cfg.includeForks).toBe(false);
    expect(cfg.ignoreFiles).toEqual(DEFAULT_IGNORE_FILES);
    expect(existsSync(join(dir, 'ghstats.config.yaml'))).toBe(true);
    // the written file must contain the ignore defaults so the user can edit them
    expect(readFileSync(join(dir, 'ghstats.config.yaml'), 'utf8')).toContain('*.parquet');
  });

  it('merges a user config over defaults', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
    writeFileSync(join(dir, 'ghstats.config.yaml'),
      'org: bluecopa\nignoreRepos:\n  - local-dev-infra\n  - bluecopa-seed\n');
    const cfg = loadConfig(dir);
    expect(cfg.ignoreRepos).toEqual(['local-dev-infra', 'bluecopa-seed']);
    expect(cfg.historyMonths).toBe(6); // default preserved
  });
});

describe('cloneUrlFor', () => {
  it('fills org and name into the template', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
    const cfg = loadConfig(dir);
    expect(cloneUrlFor(cfg, 'connectors')).toBe('git@github.com:bluecopa/connectors.git');
  });
});
