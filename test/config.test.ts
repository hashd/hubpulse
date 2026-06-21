import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, cloneUrlFor, DEFAULT_IGNORE_FILES, DEFAULT_FILETYPES } from '../src/config.js';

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

  it('rejects a scalar where a list of strings is required', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
    writeFileSync(join(dir, 'ghstats.config.yaml'), 'ignoreFiles: just-a-string\n');
    expect(() => loadConfig(dir)).toThrow(/ignoreFiles/);
  });

  it('accepts a fully-valid user config without over-rejecting', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
    writeFileSync(join(dir, 'ghstats.config.yaml'),
      'org: acme\ncacheDir: .cache/r\ndb: .cache/x.db\ncloneUrlTemplate: "https://github.com/{org}/{name}.git"\n'
      + 'historyMonths: 12\nincludeArchived: true\nincludeForks: false\n'
      + 'ignoreRepos:\n  - a\n  - b\nignoreAuthors:\n  - bot\nignoreFiles:\n  - "*.md"\n');
    const cfg = loadConfig(dir);
    expect(cfg.org).toBe('acme');
    expect(cfg.historyMonths).toBe(12);
    expect(cfg.includeArchived).toBe(true);
    expect(cfg.ignoreFiles).toEqual(['*.md']);
  });
});

describe('cloneUrlFor', () => {
  it('fills org and name into the template', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
    const cfg = loadConfig(dir);
    expect(cloneUrlFor(cfg, 'connectors')).toBe('git@github.com:bluecopa/connectors.git');
  });
});

describe('config filetypes', () => {
  it('ships a default language map containing TypeScript', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
    const cfg = loadConfig(dir);
    expect(cfg.filetypes).toEqual(DEFAULT_FILETYPES);
    expect(cfg.filetypes.TypeScript).toContain('ts');
  });

  it('lets a user replace the filetypes map', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
    writeFileSync(join(dir, 'ghstats.config.yaml'), 'filetypes:\n  Python:\n    - py\n');
    const cfg = loadConfig(dir);
    expect(cfg.filetypes).toEqual({ Python: ['py'] });
  });

  it('rejects a non-object filetypes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
    writeFileSync(join(dir, 'ghstats.config.yaml'), 'filetypes: nope\n');
    expect(() => loadConfig(dir)).toThrow(/filetypes/);
  });

  it('rejects filetypes whose values are not string arrays', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
    writeFileSync(join(dir, 'ghstats.config.yaml'), 'filetypes:\n  TypeScript: 5\n');
    expect(() => loadConfig(dir)).toThrow(/filetypes/);
  });
});
