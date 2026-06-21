import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import type { Config } from './types.js';

export const DEFAULT_IGNORE_FILES: string[] = [
  // Docs & prose
  '*.md', '*.mdx', '*.mdc', '*.rst', '*.txt', '*.mmd', '*.pdf',
  // Lockfiles & dependency pins
  '*.lock', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'uv.lock',
  'poetry.lock', 'Cargo.lock', 'go.sum', 'Pipfile.lock', 'requirements*.txt',
  // Data files
  '*.parquet', '*.csv', '*.jsonl', '*.arrow', '*.bin',
  // Generated / compiled / minified
  '*.min.js', '*.min.css', '*.map', '*.class', '*.pb.go', '*_pb2.py', '*.generated.*',
  'dist/**', 'build/**', 'out/**', 'target/**', '.next/**', '.svelte-kit/**',
  // Snapshots & fixtures
  '**/__snapshots__/**', '*.snap',
  // Binary assets
  '*.svg', '*.png', '*.jpg', '*.jpeg', '*.gif', '*.ico', '*.woff', '*.woff2', '*.ttf', '*.eot',
  // Meta / trivial
  '.gitkeep', '.gitignore', '.dockerignore', '.gitattributes', '.DS_Store',
  // Vendored
  'vendor/**', 'node_modules/**', '.venv/**', '__pycache__/**',
];

export const DEFAULT_CONFIG: Config = {
  org: 'bluecopa',
  cacheDir: '.cache/repos',
  db: '.cache/ghstats.db',
  historyMonths: 6,
  includeArchived: false,
  includeForks: false,
  cloneUrlTemplate: 'git@github.com:{org}/{name}.git',
  ignoreRepos: ['local-dev-infra', 'bluecopa-seed'],
  ignoreAuthors: ['[bot]', 'dependabot', 'renovate', 'github-actions'],
  ignoreFiles: DEFAULT_IGNORE_FILES,
};

const CONFIG_NAME = 'ghstats.config.yaml';

export function loadConfig(cwd: string): Config {
  const path = join(cwd, CONFIG_NAME);
  if (!existsSync(path)) {
    writeFileSync(path, stringify(DEFAULT_CONFIG), 'utf8');
    return { ...DEFAULT_CONFIG };
  }
  const user = (parse(readFileSync(path, 'utf8')) ?? {}) as Partial<Config>;
  return { ...DEFAULT_CONFIG, ...user };
}

export function cloneUrlFor(config: Config, name: string): string {
  return config.cloneUrlTemplate.replace('{org}', config.org).replace('{name}', name);
}
