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

export const DEFAULT_FILETYPES: Record<string, string[]> = {
  TypeScript: ['ts', 'tsx', 'mts', 'cts'],
  JavaScript: ['js', 'jsx', 'mjs', 'cjs'],
  Python: ['py', 'pyi'],
  SQL: ['sql'],
  Go: ['go'],
  Rust: ['rs'],
  Java: ['java', 'kt'],
  Shell: ['sh', 'bash', 'zsh'],
  Config: ['json', 'yaml', 'yml', 'toml', 'ini', 'env', 'conf', 'properties'],
  Web: ['html', 'htm', 'css', 'scss', 'sass', 'less', 'vue', 'svelte'],
  'Proto/IDL': ['proto', 'graphql', 'gql'],
  Docs: ['md', 'mdx', 'rst', 'txt'],
};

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
  filetypes: DEFAULT_FILETYPES,
};

const CONFIG_NAME = 'ghstats.config.yaml';

const STRING_KEYS = ['org', 'cacheDir', 'db', 'cloneUrlTemplate'] as const;
const NUMBER_KEYS = ['historyMonths'] as const;
const BOOLEAN_KEYS = ['includeArchived', 'includeForks'] as const;
const STRING_ARRAY_KEYS = ['ignoreRepos', 'ignoreAuthors', 'ignoreFiles'] as const;

function validateUserConfig(user: Record<string, unknown>): void {
  const bad = (key: string, expected: string): never => {
    throw new Error(`${CONFIG_NAME}: "${key}" must be ${expected}`);
  };
  for (const key of STRING_KEYS) {
    if (key in user && typeof user[key] !== 'string') bad(key, 'a string');
  }
  for (const key of NUMBER_KEYS) {
    if (key in user && typeof user[key] !== 'number') bad(key, 'a number');
  }
  for (const key of BOOLEAN_KEYS) {
    if (key in user && typeof user[key] !== 'boolean') bad(key, 'a boolean');
  }
  for (const key of STRING_ARRAY_KEYS) {
    if (key in user) {
      const v = user[key];
      if (!Array.isArray(v) || !v.every((e) => typeof e === 'string')) {
        bad(key, 'a list of strings');
      }
    }
  }
  if ('filetypes' in user) {
    const v = user.filetypes;
    const ok = v !== null && typeof v === 'object' && !Array.isArray(v)
      && Object.values(v as Record<string, unknown>).every(
        (arr) => Array.isArray(arr) && arr.every((e) => typeof e === 'string'),
      );
    if (!ok) bad('filetypes', 'a map of language -> list of extensions');
  }
}

export function loadConfig(cwd: string): Config {
  const path = join(cwd, CONFIG_NAME);
  if (!existsSync(path)) {
    writeFileSync(path, stringify(DEFAULT_CONFIG), 'utf8');
    return { ...DEFAULT_CONFIG };
  }
  const user = (parse(readFileSync(path, 'utf8')) ?? {}) as Record<string, unknown>;
  validateUserConfig(user);
  return { ...DEFAULT_CONFIG, ...(user as Partial<Config>) };
}

export function cloneUrlFor(config: Config, name: string): string {
  return config.cloneUrlTemplate.replace('{org}', config.org).replace('{name}', name);
}
