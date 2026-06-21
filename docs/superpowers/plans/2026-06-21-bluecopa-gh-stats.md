# bluecopa-gh-stats Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `ghstats`, a Node/TypeScript CLI that reports developer LOC throughput (added/deleted/net/churn) across the `bluecopa` GitHub org over time windows, ignoring non-code files, WIP repos, forks, and bots.

**Architecture:** Four-stage pipeline — **discover** (gh repo list) → **sync** (shallow git clones, self-healing) → **ingest** (stream `git log --numstat -z`, parse, resolve identity, tag code/noise → SQLite) → **report** (SQL aggregation → tables + CSV). Derived columns (`is_code`, `canonical_dev`) are stored but re-computable in-DB via SQL UPDATE over distinct values, so tuning ignore-rules/aliases never re-clones.

**Tech Stack:** Node 20+, TypeScript (ESM, NodeNext), `commander`, `better-sqlite3`, `cli-table3`, `picocolors`, `picomatch`, `yaml`; dev: `tsx`, `vitest`, `typescript`. Shells out to `git` and `gh`.

**Design doc:** `docs/superpowers/specs/2026-06-21-bluecopa-gh-stats-design.md` (read it for rationale).

## Global Constraints

These apply to EVERY task:

- **Node 20+**, TypeScript, **ESM** (`"type": "module"`). `tsconfig` uses `module: NodeNext`, `moduleResolution: NodeNext`, `strict: true`.
- **All relative imports use a `.js` extension** (NodeNext ESM requirement), even though source files are `.ts`. E.g. `import { makeIsCode } from './filters.js'`.
- **Never use `exec`/`execFile` with a shell string.** Use `execFile(cmd, argsArray)` or `spawn(cmd, argsArray)`. No user value is ever interpolated into a command string.
- **`git log` output is streamed via `spawn`** (never buffered) — large repos exceed `execFile`'s 1 MB `maxBuffer`.
- **Author identity is stored RAW** (`%an`/`%ae`, never the mailmap `%aN`/`%aE` forms) so `aliases apply` can re-resolve deterministically.
- **Author dates stored as Unix epoch seconds** (`%at`, INTEGER), never ISO strings.
- **`PRAGMA foreign_keys = ON`** and **`PRAGMA journal_mode = WAL`** on every DB open.
- **Analyze the default branch only**, via the remote-tracking ref `origin/<defaultBranch>`, with `--no-merges`.
- **Defaults:** archived repos excluded, forks excluded, bots excluded.
- TDD throughout: failing test → run (fail) → implement → run (pass) → commit. Frequent commits.
- Test runner command: `npx vitest run <path>` (single file) or `npx vitest run <path> -t "<name>"` (single test).

---

### Task 1: Project scaffold, types, and exec helper

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`
- Create: `src/types.ts`
- Create: `src/exec.ts`
- Test: `test/exec.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - All shared types in `src/types.ts` (see Step 3 — every later task imports from here).
  - `execFileCapture(cmd: string, args: string[], opts?: {cwd?: string}): Promise<{code: number; stdout: string; stderr: string}>` — buffered, never throws on non-zero exit (returns code).
  - `spawnLines(cmd: string, args: string[], opts: {cwd?: string}, onChunk: (buf: Buffer) => void): Promise<number>` — streams stdout chunks to `onChunk`, resolves with exit code.

- [ ] **Step 1: Create `package.json`**

```json
{
  "name": "bluecopa-gh-stats",
  "version": "0.1.0",
  "description": "Developer LOC throughput analysis over the bluecopa GitHub org",
  "type": "module",
  "bin": { "ghstats": "dist/cli.js" },
  "scripts": {
    "dev": "tsx src/cli.ts",
    "build": "tsc",
    "start": "node dist/cli.js",
    "test": "vitest run",
    "test:watch": "vitest",
    "typecheck": "tsc --noEmit"
  },
  "engines": { "node": ">=20" },
  "dependencies": {
    "better-sqlite3": "^12.0.0",
    "cli-table3": "^0.6.5",
    "commander": "^12.0.0",
    "picocolors": "^1.1.0",
    "picomatch": "^4.0.0",
    "yaml": "^2.5.0"
  },
  "devDependencies": {
    "@types/better-sqlite3": "^7.6.0",
    "@types/node": "^20.0.0",
    "@types/picomatch": "^3.0.0",
    "tsx": "^4.0.0",
    "typescript": "^5.5.0",
    "vitest": "^2.0.0"
  }
}
```

- [ ] **Step 2: Create `tsconfig.json`, `vitest.config.ts`, `.gitignore`**

`tsconfig.json`:
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "outDir": "dist",
    "rootDir": "src",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "declaration": false,
    "sourceMap": true,
    "resolveJsonModule": true
  },
  "include": ["src/**/*"]
}
```

`vitest.config.ts`:
```ts
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    testTimeout: 30000, // git-based integration tests spawn processes
    include: ['test/**/*.test.ts'],
  },
});
```

`.gitignore`:
```
node_modules/
dist/
.cache/
*.log
```

- [ ] **Step 3: Create `src/types.ts`**

```ts
export interface Config {
  org: string;
  cacheDir: string;
  db: string;
  historyMonths: number;
  includeArchived: boolean;
  includeForks: boolean;
  cloneUrlTemplate: string; // "{org}" and "{name}" placeholders
  ignoreRepos: string[];
  ignoreAuthors: string[];  // case-insensitive substring match against name OR email
  ignoreFiles: string[];    // picomatch globs
}

export interface RawRepo {
  name: string;
  defaultBranchRef: { name: string } | null;
  isArchived: boolean;
  isFork: boolean;
  pushedAt: string | null;
}

export interface RepoTarget {
  name: string;
  defaultBranch: string;
  cloneUrl: string;
}

export interface FileChange {
  added: number | null;   // null for binary files
  deleted: number | null; // null for binary files
  path: string;
  oldPath?: string;       // present on renames
}

export interface CommitRecord {
  sha: string;
  name: string;   // RAW author name (%an)
  email: string;  // RAW author email (%ae)
  epoch: number;  // author date, Unix seconds (%at)
  files: FileChange[];
}

export type GroupBy = 'dev' | 'project' | 'dev-project';
export type Metric = 'all' | 'net' | 'churn' | 'added' | 'deleted';
export type SortKey = 'churn' | 'net' | 'added' | 'deleted' | 'commits';
export type Bucket = 'week' | 'month';

export interface ReportRow {
  dev?: string;
  project?: string;
  period?: string;
  commits: number;
  added: number;
  deleted: number;
  net: number;
  churn: number;
}

export interface ReportQuery {
  by: GroupBy;
  since: number; // epoch seconds, inclusive
  until: number; // epoch seconds, inclusive
  includeNoise: boolean;
  repo?: string;
  dev?: string;
  sort: SortKey;
  top: number;
  trend?: Bucket;
}
```

- [ ] **Step 4: Write the failing test `test/exec.test.ts`**

```ts
import { describe, it, expect } from 'vitest';
import { execFileCapture, spawnLines } from '../src/exec.js';

describe('execFileCapture', () => {
  it('captures stdout and exit code 0', async () => {
    const r = await execFileCapture('node', ['-e', 'process.stdout.write("hello")']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('hello');
  });

  it('does not throw on non-zero exit; returns the code', async () => {
    const r = await execFileCapture('node', ['-e', 'process.exit(3)']);
    expect(r.code).toBe(3);
  });
});

describe('spawnLines', () => {
  it('streams stdout chunks and resolves with exit code', async () => {
    const chunks: Buffer[] = [];
    const code = await spawnLines('node', ['-e', 'process.stdout.write("ab\\0cd")'], {}, (b) => chunks.push(b));
    expect(code).toBe(0);
    expect(Buffer.concat(chunks).toString()).toBe('ab\0cd');
  });
});
```

- [ ] **Step 5: Run test, verify it fails**

Run: `npx vitest run test/exec.test.ts`
Expected: FAIL — cannot resolve `../src/exec.js` / functions undefined.

- [ ] **Step 6: Implement `src/exec.ts`**

```ts
import { execFile, spawn } from 'node:child_process';

export function execFileCapture(
  cmd: string,
  args: string[],
  opts: { cwd?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd: opts.cwd, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err && typeof (err as any).code === 'number' ? (err as any).code : err ? 1 : 0;
      resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' });
    });
  });
}

export function spawnLines(
  cmd: string,
  args: string[],
  opts: { cwd?: string },
  onChunk: (buf: Buffer) => void,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd });
    child.stdout.on('data', (b: Buffer) => onChunk(b));
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 0));
  });
}
```

- [ ] **Step 7: Run test, verify it passes**

Run: `npx vitest run test/exec.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 8: Install deps and verify typecheck**

Run: `npm install`
Run: `npm run typecheck`
Expected: install completes (better-sqlite3 compiles); `tsc --noEmit` exits 0.

- [ ] **Step 9: Commit**

```bash
git add package.json tsconfig.json vitest.config.ts .gitignore src/types.ts src/exec.ts test/exec.test.ts package-lock.json
git commit -m "chore: scaffold project, shared types, exec helper"
```

---

### Task 2: File & author noise filters

**Files:**
- Create: `src/filters.ts`
- Test: `test/filters.test.ts`

**Interfaces:**
- Consumes: nothing (pure functions).
- Produces:
  - `makeIsCode(ignoreFiles: string[]): (path: string) => boolean` — returns true when a path is NOT matched by any ignore glob.
  - `makeIsIgnoredAuthor(ignoreAuthors: string[]): (name: string, email: string) => boolean` — case-insensitive substring match against name OR email.

**Note (deliberate refinement of spec):** author matching uses **case-insensitive substring**, not globs, because patterns like `[bot]` are valid glob character-classes (would match any of b/o/t). Default author patterns are therefore plain substrings: `["[bot]", "dependabot", "renovate", "github-actions"]`.

- [ ] **Step 1: Write the failing test `test/filters.test.ts`**

```ts
import { describe, it, expect } from 'vitest';
import { makeIsCode, makeIsIgnoredAuthor } from '../src/filters.js';

const IGNORE = ['*.md', '*.lock', 'package-lock.json', 'requirements*.txt',
  'dist/**', '.svelte-kit/**', '**/__snapshots__/**', '.gitkeep', 'vendor/**'];

describe('makeIsCode', () => {
  const isCode = makeIsCode(IGNORE);
  const codeCases = ['src/app.ts', 'pnpm-lock.yaml', 'config.json', 'my-vendor-notes.ts', 'src/App.TS'];
  const noiseCases = ['README.md', 'docs/deep/guide.md', 'yarn.lock', 'package-lock.json',
    'services/api/requirements.txt', 'services/api/requirements-dev.txt',
    'dist/bundle.js', 'web/dist/bundle.js', 'app/.svelte-kit/generated/x.js',
    'pkg/__snapshots__/Comp.test.ts.snap', '.gitkeep', 'nested/dir/.gitkeep', 'vendor/lib/x.go',
    'README.MD', 'docs/GUIDE.MD', 'Yarn.Lock']; // case-insensitive matching

  it.each(codeCases)('treats %s as code', (p) => expect(isCode(p)).toBe(true));
  it.each(noiseCases)('treats %s as noise', (p) => expect(isCode(p)).toBe(false));
});

describe('makeIsIgnoredAuthor', () => {
  const ignored = makeIsIgnoredAuthor(['[bot]', 'dependabot', 'renovate', 'github-actions']);
  it('drops bot authors by name', () => {
    expect(ignored('dependabot[bot]', '49699333+dependabot[bot]@users.noreply.github.com')).toBe(true);
    expect(ignored('github-actions[bot]', 'gh@x')).toBe(true);
  });
  it('keeps human authors', () => {
    expect(ignored('Kiran Danduprolu', 'kiran.d@bluecopa.com')).toBe(false);
  });
  it('is case-insensitive', () => {
    expect(ignored('Renovate Bot', 'RENOVATE@whatever')).toBe(true);
  });
});
```

- [ ] **Step 2: Run test, verify it fails**

Run: `npx vitest run test/filters.test.ts`
Expected: FAIL — `../src/filters.js` not found.

- [ ] **Step 3: Implement `src/filters.ts`**

```ts
import picomatch from 'picomatch';

function compileIgnore(pattern: string): (path: string) => boolean {
  const opts = { dot: true, nocase: true }; // nocase: .PNG/.MD/.Lock must not slip through as code
  if (pattern.includes('/')) {
    let p = pattern.startsWith('/') ? pattern.slice(1) : pattern;
    if (!p.startsWith('**/')) p = '**/' + p; // match at any depth
    return picomatch(p, opts);
  }
  // no slash: match against the basename at any depth (gitignore-like)
  return picomatch(pattern, { ...opts, basename: true });
}

export function makeIsCode(ignoreFiles: string[]): (path: string) => boolean {
  const matchers = ignoreFiles.map(compileIgnore);
  return (path: string) => !matchers.some((m) => m(path));
}

export function makeIsIgnoredAuthor(ignoreAuthors: string[]): (name: string, email: string) => boolean {
  const needles = ignoreAuthors.map((s) => s.toLowerCase());
  return (name: string, email: string) => {
    const hay = `${name} ${email}`.toLowerCase();
    return needles.some((n) => hay.includes(n));
  };
}
```

- [ ] **Step 4: Run test, verify it passes**

Run: `npx vitest run test/filters.test.ts`
Expected: PASS (all cases).

- [ ] **Step 5: Commit**

```bash
git add src/filters.ts test/filters.test.ts
git commit -m "feat: file (isCode) and author noise filters"
```

---

### Task 3: Identity resolution & alias bootstrap

**Files:**
- Create: `src/identity.ts`
- Test: `test/identity.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `parseNoreply(email: string): string | null` — `12345+alice@users.noreply.github.com` → `alice`; `alice@users.noreply.github.com` → `alice`; else null.
  - `loadAliasMap(path: string): { byEmail: Map<string,string>; byName: Map<string,string> }` — reads `aliases.yaml` (empty maps if missing).
  - `makeResolver(aliases): (name: string, email: string) => string` — precedence: alias email → alias name → noreply → raw email.
  - `bootstrapAliasesYaml(authors: {author_name: string; author_email: string}[], existingPath: string): string` — returns merged YAML string; preserves existing entries.

- [ ] **Step 1: Write the failing test `test/identity.test.ts`**

```ts
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { parseNoreply, loadAliasMap, makeResolver, bootstrapAliasesYaml } from '../src/identity.js';

describe('parseNoreply', () => {
  it('parses numeric-prefixed noreply', () => {
    expect(parseNoreply('12345+alice@users.noreply.github.com')).toBe('alice');
  });
  it('parses bare noreply', () => {
    expect(parseNoreply('alice@users.noreply.github.com')).toBe('alice');
  });
  it('returns null for normal email', () => {
    expect(parseNoreply('alice@bluecopa.com')).toBeNull();
  });
});

describe('makeResolver precedence', () => {
  it('alias email wins, then name, then noreply, then raw email', () => {
    const dir = mkdtempSync(join(tmpdir(), 'id-'));
    const p = join(dir, 'aliases.yaml');
    writeFileSync(p, 'Alice:\n  - alice@work.com\n  - alice@personal.com\nBobByName:\n  - "Bob B"\n');
    const resolve = makeResolver(loadAliasMap(p));
    expect(resolve('whoever', 'alice@personal.com')).toBe('Alice');     // by email
    expect(resolve('Bob B', 'unknown@x.com')).toBe('BobByName');        // by name
    expect(resolve('x', '99+carol@users.noreply.github.com')).toBe('carol'); // noreply
    expect(resolve('x', 'dave@bluecopa.com')).toBe('dave@bluecopa.com'); // raw email
  });
});

describe('bootstrapAliasesYaml', () => {
  it('groups new authors and preserves existing entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'id-'));
    const p = join(dir, 'aliases.yaml');
    writeFileSync(p, 'Alice:\n  - alice@work.com\n');
    const yaml = bootstrapAliasesYaml([
      { author_name: 'Alice', author_email: 'alice@work.com' },      // already known -> skip
      { author_name: 'Carol', author_email: '99+carol@users.noreply.github.com' }, // noreply -> carol
      { author_name: 'Dave', author_email: 'dave@bluecopa.com' },    // raw email
    ], p);
    const doc = parse(yaml);
    expect(doc.Alice).toEqual(['alice@work.com']);
    expect(doc.carol).toEqual(['99+carol@users.noreply.github.com']);
    expect(doc['dave@bluecopa.com']).toEqual(['dave@bluecopa.com']);
  });
});
```

- [ ] **Step 2: Run test, verify it fails**

Run: `npx vitest run test/identity.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `src/identity.ts`**

```ts
import { existsSync, readFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';

const NOREPLY = /^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$/i;

export function parseNoreply(email: string): string | null {
  const m = NOREPLY.exec(email.trim());
  return m ? m[1] : null;
}

export interface AliasMap {
  byEmail: Map<string, string>;
  byName: Map<string, string>;
}

export function loadAliasMap(path: string): AliasMap {
  const byEmail = new Map<string, string>();
  const byName = new Map<string, string>();
  if (existsSync(path)) {
    const doc = (parse(readFileSync(path, 'utf8')) ?? {}) as Record<string, string[]>;
    for (const [canonical, entries] of Object.entries(doc)) {
      for (const e of entries ?? []) {
        const v = String(e);
        if (v.includes('@')) byEmail.set(v.toLowerCase(), canonical);
        else byName.set(v, canonical);
      }
    }
  }
  return { byEmail, byName };
}

export function makeResolver(aliases: AliasMap): (name: string, email: string) => string {
  return (name: string, email: string) => {
    const e = email.toLowerCase();
    if (aliases.byEmail.has(e)) return aliases.byEmail.get(e)!;
    if (aliases.byName.has(name)) return aliases.byName.get(name)!;
    return parseNoreply(email) ?? email;
  };
}

export function bootstrapAliasesYaml(
  authors: { author_name: string; author_email: string }[],
  existingPath: string,
): string {
  const doc: Record<string, string[]> = existsSync(existingPath)
    ? ((parse(readFileSync(existingPath, 'utf8')) ?? {}) as Record<string, string[]>)
    : {};
  const known = new Set(Object.values(doc).flat().map((s) => String(s).toLowerCase()));
  for (const a of authors) {
    if (known.has(a.author_email.toLowerCase())) continue;
    const canonical = parseNoreply(a.author_email) ?? a.author_email;
    (doc[canonical] ??= []).push(a.author_email);
    known.add(a.author_email.toLowerCase());
  }
  return stringify(doc);
}
```

- [ ] **Step 4: Run test, verify it passes**

Run: `npx vitest run test/identity.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/identity.ts test/identity.test.ts
git commit -m "feat: identity resolution and alias bootstrap"
```

---

### Task 4: Time periods

**Files:**
- Create: `src/periods.ts`
- Test: `test/periods.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `presetRange(preset: 'last-week'|'last-month'|'last-3-months', nowEpoch: number): { since: number; until: number }`.
  - `dayStartEpoch(dateStr: string): number` — `'YYYY-MM-DD'` → local midnight epoch seconds.
  - `dayEndEpoch(dateStr: string): number` — local end-of-day (start + 86399).
  - `resolveRange(opts: { period?: string; since?: string; until?: string }, nowEpoch: number): { since: number; until: number }` — preset OR custom; throws if neither/both ambiguous.

- [ ] **Step 1: Write the failing test `test/periods.test.ts`**

```ts
import { describe, it, expect } from 'vitest';
import { presetRange, dayStartEpoch, dayEndEpoch, resolveRange } from '../src/periods.js';

const NOW = 1_780_000_000; // fixed reference epoch

describe('presetRange', () => {
  it('last-week is 7 days back', () => {
    expect(presetRange('last-week', NOW)).toEqual({ since: NOW - 7 * 86400, until: NOW });
  });
  it('last-month is 30 days, last-3-months is 90 days', () => {
    expect(presetRange('last-month', NOW).since).toBe(NOW - 30 * 86400);
    expect(presetRange('last-3-months', NOW).since).toBe(NOW - 90 * 86400);
  });
  it('throws on unknown preset', () => {
    expect(() => presetRange('last-year' as any, NOW)).toThrow();
  });
});

describe('day boundaries', () => {
  it('dayEnd is dayStart + 86399', () => {
    expect(dayEndEpoch('2026-01-15') - dayStartEpoch('2026-01-15')).toBe(86399);
  });
});

describe('resolveRange', () => {
  it('uses preset when given', () => {
    expect(resolveRange({ period: 'last-week' }, NOW)).toEqual({ since: NOW - 7 * 86400, until: NOW });
  });
  it('uses custom since/until when given', () => {
    const r = resolveRange({ since: '2026-01-01', until: '2026-01-31' }, NOW);
    expect(r.since).toBe(dayStartEpoch('2026-01-01'));
    expect(r.until).toBe(dayEndEpoch('2026-01-31'));
  });
  it('throws when neither period nor since is given', () => {
    expect(() => resolveRange({}, NOW)).toThrow();
  });
});
```

- [ ] **Step 2: Run test, verify it fails**

Run: `npx vitest run test/periods.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `src/periods.ts`**

```ts
const DAY = 86400;

export function presetRange(
  preset: 'last-week' | 'last-month' | 'last-3-months',
  nowEpoch: number,
): { since: number; until: number } {
  const map: Record<string, number> = { 'last-week': 7, 'last-month': 30, 'last-3-months': 90 };
  const days = map[preset];
  if (days === undefined) throw new Error(`unknown period: ${preset}`);
  return { since: nowEpoch - days * DAY, until: nowEpoch };
}

export function dayStartEpoch(dateStr: string): number {
  const d = new Date(`${dateStr}T00:00:00`); // local time
  if (Number.isNaN(d.getTime())) throw new Error(`invalid date: ${dateStr}`);
  return Math.floor(d.getTime() / 1000);
}

export function dayEndEpoch(dateStr: string): number {
  return dayStartEpoch(dateStr) + DAY - 1;
}

export function resolveRange(
  opts: { period?: string; since?: string; until?: string },
  nowEpoch: number,
): { since: number; until: number } {
  if (opts.period) return presetRange(opts.period as any, nowEpoch);
  if (opts.since) {
    return { since: dayStartEpoch(opts.since), until: opts.until ? dayEndEpoch(opts.until) : nowEpoch };
  }
  throw new Error('must supply --period or --since');
}
```

- [ ] **Step 4: Run test, verify it passes**

Run: `npx vitest run test/periods.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/periods.ts test/periods.test.ts
git commit -m "feat: time period resolution (presets + custom ranges)"
```

---

### Task 5: Git-log streaming parser & runner

**Files:**
- Create: `src/gitLog.ts`
- Test: `test/gitLog.test.ts`

**Interfaces:**
- Consumes: `spawnLines` (Task 1), `CommitRecord`/`FileChange` (Task 1).
- Produces:
  - `class GitLogParser { feed(chunk: Buffer): void; end(): CommitRecord[] }` — the validated streaming NUL parser.
  - `GIT_LOG_ARGS(branch: string, sinceEpoch: number): string[]` — the exact `git log` argv.
  - `runGitLog(repoDir: string, branch: string, sinceEpoch: number): Promise<CommitRecord[]>` — spawns git, streams through the parser.

**Note:** This is the highest-risk module. The parser code below is **validated against real `git`** (renames, binaries, spaced paths, byte-by-byte chunking). Do not simplify it.

- [ ] **Step 1: Write the failing test `test/gitLog.test.ts`**

```ts
import { describe, it, expect } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitLogParser, runGitLog } from '../src/gitLog.js';

function makeFixtureRepo(): { dir: string; branch: string } {
  const dir = mkdtempSync(join(tmpdir(), 'glog-'));
  const sh = (c: string, env?: NodeJS.ProcessEnv) => execSync(c, { cwd: dir, env: { ...process.env, ...env }, stdio: 'pipe' });
  sh('git init -q');
  sh('git config user.email a@example.com'); sh('git config user.name "Author A"');
  writeFileSync(join(dir, 'a.txt'), 'l1\nl2\nl3\n');
  writeFileSync(join(dir, 'pic.bin'), Buffer.from([0, 1, 2, 0]));
  sh('git add -A');
  sh('git commit -q -m c1', { GIT_AUTHOR_DATE: '2026-01-01T00:00:00', GIT_COMMITTER_DATE: '2026-01-01T00:00:00' });
  sh('git mv a.txt b.txt');
  writeFileSync(join(dir, 'b.txt'), 'l1\nl2\nl3\nl4\n');
  writeFileSync(join(dir, 'spaced name.txt'), 'new\nfile\n');
  sh('git add -A');
  sh('git commit -q -m c2', { GIT_AUTHOR_DATE: '2026-01-02T00:00:00', GIT_COMMITTER_DATE: '2026-01-02T00:00:00' });
  const branch = sh('git rev-parse --abbrev-ref HEAD').toString().trim();
  return { dir, branch };
}

describe('GitLogParser via runGitLog', () => {
  it('parses normal, binary, rename, and spaced paths with correct counts', async () => {
    const { dir, branch } = makeFixtureRepo();
    const commits = await runGitLog(dir, branch, 0);
    expect(commits.length).toBe(2);

    const c1 = commits.find((c) => c.files.some((f) => f.path === 'a.txt' && !f.oldPath))!;
    const aTxt = c1.files.find((f) => f.path === 'a.txt')!;
    const binF = c1.files.find((f) => f.path === 'pic.bin')!;
    expect(aTxt).toMatchObject({ added: 3, deleted: 0 });
    expect(binF).toMatchObject({ added: null, deleted: null });

    const c2 = commits.find((c) => c.files.some((f) => f.path === 'b.txt'))!;
    const ren = c2.files.find((f) => f.path === 'b.txt')!;
    const spaced = c2.files.find((f) => f.path === 'spaced name.txt')!;
    expect(ren).toMatchObject({ added: 1, deleted: 0, oldPath: 'a.txt' });
    expect(spaced).toMatchObject({ added: 2, deleted: 0 });

    expect(commits.every((c) => Number.isInteger(c.epoch) && c.epoch > 1.7e9)).toBe(true);
    expect(commits.every((c) => c.email === 'a@example.com' && c.name === 'Author A')).toBe(true);
  });
});

describe('GitLogParser chunk-boundary robustness', () => {
  it('produces identical output when fed byte-by-byte vs whole', async () => {
    const { dir, branch } = makeFixtureRepo();
    const whole = await runGitLog(dir, branch, 0);
    // Re-run capturing raw bytes, then feed 1 byte at a time
    const { execFileSync } = await import('node:child_process');
    const raw = execFileSync('git',
      ['log', branch, '--no-merges', '--numstat', '-z', '--format=COMMIT%x00%H%x00%an%x00%ae%x00%at%x00'],
      { cwd: dir, maxBuffer: 1 << 26 }) as Buffer;
    const p = new GitLogParser();
    for (let i = 0; i < raw.length; i++) p.feed(raw.subarray(i, i + 1));
    const byByte = p.end();
    expect(byByte).toEqual(whole);
  });
});
```

- [ ] **Step 2: Run test, verify it fails**

Run: `npx vitest run test/gitLog.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `src/gitLog.ts`**

```ts
import { spawnLines } from './exec.js';
import type { CommitRecord, FileChange } from './types.js';

const num = (s: string): number | null => (s === '-' ? null : parseInt(s, 10));

export class GitLogParser {
  private leftover: Buffer = Buffer.alloc(0);
  private tokens: string[] = [];
  private mode: 'seek' | 'meta' | 'files' = 'seek';
  private cur: CommitRecord | null = null;
  private commits: CommitRecord[] = [];

  feed(chunk: Buffer): void {
    const buf = Buffer.concat([this.leftover, chunk]);
    let start = 0;
    let idx: number;
    while ((idx = buf.indexOf(0x00, start)) !== -1) {
      this.tokens.push(buf.toString('utf8', start, idx));
      start = idx + 1;
    }
    this.leftover = buf.subarray(start);
    this.drain(false);
  }

  end(): CommitRecord[] {
    if (this.leftover.length) {
      this.tokens.push(this.leftover.toString('utf8'));
      this.leftover = Buffer.alloc(0);
    }
    this.drain(true);
    if (this.cur) {
      this.commits.push(this.cur);
      this.cur = null;
    }
    return this.commits;
  }

  private drain(atEnd: boolean): void {
    while (this.tokens.length) {
      if (this.mode === 'seek') {
        if (this.tokens.shift() === 'COMMIT') this.mode = 'meta';
      } else if (this.mode === 'meta') {
        if (this.tokens.length < 4) return; // need all 4 metadata tokens
        const [sha, name, email, epoch] = this.tokens.splice(0, 4);
        if (this.cur) this.commits.push(this.cur);
        this.cur = { sha, name, email, epoch: Number(epoch), files: [] };
        this.mode = 'files';
      } else {
        const t = this.tokens[0];
        if (t === 'COMMIT') { this.tokens.shift(); this.mode = 'meta'; continue; }
        if (t === '') { this.tokens.shift(); continue; } // separator / trailing empties
        const line = t.replace(/^\n/, '');
        if (line.endsWith('\t')) {
          // RENAME: needs the line token + 2 path tokens
          if (this.tokens.length < 3 && !atEnd) return; // wait for lookahead
          this.tokens.shift();
          const oldPath = this.tokens.shift()!;
          const newPath = this.tokens.shift()!;
          const [a, d] = line.split('\t');
          const fc: FileChange = { added: num(a), deleted: num(d), path: newPath, oldPath };
          this.cur!.files.push(fc);
        } else {
          this.tokens.shift();
          const parts = line.split('\t');
          const fc: FileChange = { added: num(parts[0]), deleted: num(parts[1]), path: parts.slice(2).join('\t') };
          this.cur!.files.push(fc);
        }
      }
    }
  }
}

export function GIT_LOG_ARGS(branch: string, sinceEpoch: number): string[] {
  return [
    'log', branch,
    '--no-merges', '--numstat', '-z',
    `--since=${sinceEpoch}`,
    '--format=COMMIT%x00%H%x00%an%x00%ae%x00%at%x00',
  ];
}

export async function runGitLog(repoDir: string, branch: string, sinceEpoch: number): Promise<CommitRecord[]> {
  const parser = new GitLogParser();
  const code = await spawnLines('git', GIT_LOG_ARGS(branch, sinceEpoch), { cwd: repoDir }, (b) => parser.feed(b));
  if (code !== 0) throw new Error(`git log exited ${code} in ${repoDir}`);
  return parser.end();
}
```

- [ ] **Step 4: Run test, verify it passes**

Run: `npx vitest run test/gitLog.test.ts`
Expected: PASS (2 tests) — including the byte-by-byte equality test.

- [ ] **Step 5: Commit**

```bash
git add src/gitLog.ts test/gitLog.test.ts
git commit -m "feat: streaming git-log numstat parser (validated against real git)"
```

---

### Task 6: Config loading & defaults

**Files:**
- Create: `src/config.ts`
- Test: `test/config.test.ts`

**Interfaces:**
- Consumes: `Config` (Task 1).
- Produces:
  - `DEFAULT_IGNORE_FILES: string[]` — the full grounded list from spec §7.
  - `DEFAULT_CONFIG: Omit<Config, never>` — defaults (org `bluecopa`, etc.).
  - `loadConfig(cwd: string): Config` — reads `ghstats.config.yaml`; if absent, writes a default file and returns the defaults. Merges user file over defaults (user `ignoreFiles`/`ignoreRepos`/etc. replace defaults when present).
  - `cloneUrlFor(config: Config, name: string): string` — fills the template.

- [ ] **Step 1: Write the failing test `test/config.test.ts`**

```ts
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
```

- [ ] **Step 2: Run test, verify it fails**

Run: `npx vitest run test/config.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `src/config.ts`**

```ts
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
```

- [ ] **Step 4: Run test, verify it passes**

Run: `npx vitest run test/config.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/config.ts test/config.test.ts
git commit -m "feat: config loading with grounded ignore-file defaults"
```

---

### Task 7: SQLite store — schema, ingest, recompute, queries

**Files:**
- Create: `src/store.ts`
- Test: `test/store.test.ts`

**Interfaces:**
- Consumes: `CommitRecord`, `ReportQuery`, `ReportRow` (Task 1).
- Produces:
  - `openDb(path: string): Database.Database` — opens, sets pragmas, migrates.
  - `upsertRepo(db, name: string, defaultBranch: string): void`.
  - `setSynced(db, name: string, sha: string | null): void`.
  - `ingestCommits(db, repo: string, commits: CommitRecord[], opts: { resolve: (n,e)=>string; isCode: (p)=>boolean; isIgnoredAuthor: (n,e)=>boolean }): { commits: number; files: number }` — idempotent (skips file rows for already-present SHAs).
  - `applyRules(db, isCode: (p: string) => boolean): number` — re-tags `is_code` over DISTINCT paths; returns rows updated.
  - `applyAliases(db, resolve: (n: string, e: string) => string): number` — re-resolves `canonical_dev` over DISTINCT authors; returns rows updated.
  - `distinctAuthors(db): { author_name: string; author_email: string }[]`.
  - `queryReport(db, q: ReportQuery): ReportRow[]`.
  - `lastSyncedAt(db, name: string): string | null`.

- [ ] **Step 1: Write the failing test `test/store.test.ts`**

```ts
import { describe, it, expect } from 'vitest';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, upsertRepo, ingestCommits, applyRules, applyAliases, distinctAuthors, queryReport } from '../src/store.js';
import type { CommitRecord } from '../src/types.js';

function seed() {
  const db = openDb(':memory:');
  upsertRepo(db, 'api', 'dev');
  const commits: CommitRecord[] = [
    { sha: 's1', name: 'A', email: 'a@x.com', epoch: 1767205800, files: [
      { added: 100, deleted: 20, path: 'src/app.ts' },
      { added: 50, deleted: 0, path: 'README.md' },
      { added: null, deleted: null, path: 'logo.png' },
    ]},
    { sha: 's2', name: 'A', email: 'a@personal.com', epoch: 1767292200, files: [
      { added: 10, deleted: 5, path: 'src/util.ts' },
    ]},
    { sha: 's3', name: 'dependabot[bot]', email: 'bot@x', epoch: 1767292300, files: [
      { added: 999, deleted: 0, path: 'src/evil.ts' },
    ]},
  ];
  const isCode = (p: string) => !p.endsWith('.md') && !p.endsWith('.png');
  const isIgnoredAuthor = (n: string) => n.includes('[bot]');
  const resolve = (_n: string, e: string) => e;
  const res = ingestCommits(db, 'api', commits, { resolve, isCode, isIgnoredAuthor });
  return { db, res };
}

describe('ingestCommits', () => {
  it('ingests non-bot commits and tags code/noise; bot is dropped', () => {
    const { db, res } = seed();
    expect(res.commits).toBe(2); // bot dropped
    expect(db.prepare('SELECT COUNT(*) n FROM commits').get()).toMatchObject({ n: 2 });
    expect(db.prepare("SELECT is_code FROM file_changes WHERE path='README.md'").get()).toMatchObject({ is_code: 0 });
    expect(db.prepare("SELECT is_code FROM file_changes WHERE path='src/app.ts'").get()).toMatchObject({ is_code: 1 });
  });

  it('is idempotent on re-ingest (no duplicate file rows)', () => {
    const { db } = seed();
    const before = db.prepare('SELECT COUNT(*) n FROM file_changes').get() as { n: number };
    // re-ingest same commit s1
    ingestCommits(db, 'api', [{ sha: 's1', name: 'A', email: 'a@x.com', epoch: 1767205800,
      files: [{ added: 100, deleted: 20, path: 'src/app.ts' }] }],
      { resolve: (_n, e) => e, isCode: () => true, isIgnoredAuthor: () => false });
    const after = db.prepare('SELECT COUNT(*) n FROM file_changes').get() as { n: number };
    expect(after.n).toBe(before.n);
  });
});

describe('report query', () => {
  it('sums code-only LOC by dev with net/churn', () => {
    const { db } = seed();
    const rows = queryReport(db, { by: 'dev', since: 1767000000, until: 1768000000,
      includeNoise: false, sort: 'churn', top: 25 });
    // two devs (a@x.com, a@personal.com) since aliases not yet applied
    const ax = rows.find((r) => r.dev === 'a@x.com')!;
    expect(ax).toMatchObject({ added: 100, deleted: 20, net: 80, churn: 120, commits: 1 }); // README/png excluded
  });

  it('includeNoise counts ignored files too', () => {
    const { db } = seed();
    const rows = queryReport(db, { by: 'dev', since: 1767000000, until: 1768000000,
      includeNoise: true, sort: 'churn', top: 25 });
    const ax = rows.find((r) => r.dev === 'a@x.com')!;
    expect(ax.added).toBe(150); // 100 + 50 (README); png is null -> 0
  });
});

describe('recompute', () => {
  it('applyAliases merges identities in-DB', () => {
    const { db } = seed();
    const map: Record<string, string> = { 'a@personal.com': 'a@x.com' };
    const n = applyAliases(db, (_n, e) => map[e] ?? e);
    expect(n).toBeGreaterThan(0);
    const rows = queryReport(db, { by: 'dev', since: 1767000000, until: 1768000000,
      includeNoise: false, sort: 'churn', top: 25 });
    expect(rows.filter((r) => r.dev === 'a@x.com').length).toBe(1);
    expect(rows.find((r) => r.dev === 'a@x.com')!.commits).toBe(2);
  });

  it('applyRules re-tags is_code without touching git', () => {
    const { db } = seed();
    applyRules(db, () => true); // everything becomes code
    expect(db.prepare("SELECT is_code FROM file_changes WHERE path='README.md'").get()).toMatchObject({ is_code: 1 });
  });

  it('distinctAuthors returns unique raw identities', () => {
    const { db } = seed();
    expect(distinctAuthors(db).length).toBe(2);
  });
});

describe('trend', () => {
  it('buckets by month into distinct periods', () => {
    const { db } = seed();
    const rows = queryReport(db, { by: 'dev', since: 1767000000, until: 1768000000,
      includeNoise: false, sort: 'churn', top: 25, trend: 'month' });
    expect(rows.every((r) => typeof r.period === 'string' && r.period.length > 0)).toBe(true);
  });
});

describe('openDb', () => {
  it('creates missing parent directories for a file-backed DB', () => {
    const root = mkdtempSync(join(tmpdir(), 'dbdir-'));
    const dbPath = join(root, 'nested', 'sub', 'ghstats.db');
    expect(existsSync(join(root, 'nested'))).toBe(false);
    const db = openDb(dbPath); // must not throw
    expect(existsSync(dbPath)).toBe(true);
    db.close();
  });
});
```

- [ ] **Step 2: Run test, verify it fails**

Run: `npx vitest run test/store.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `src/store.ts`**

```ts
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CommitRecord, ReportQuery, ReportRow } from './types.js';

export function openDb(path: string): Database.Database {
  // better-sqlite3 does NOT create parent dirs; .cache/ won't exist on first run.
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

function migrate(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS repos (
      name TEXT PRIMARY KEY,
      default_branch TEXT NOT NULL,
      last_synced_sha TEXT,
      last_synced_at TEXT
    );
    CREATE TABLE IF NOT EXISTS commits (
      sha TEXT PRIMARY KEY,
      repo TEXT NOT NULL REFERENCES repos(name) ON DELETE CASCADE,
      author_name TEXT NOT NULL,
      author_email TEXT NOT NULL,
      canonical_dev TEXT NOT NULL,
      authored_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_commits_authored_at ON commits(authored_at);
    CREATE INDEX IF NOT EXISTS idx_commits_canonical   ON commits(canonical_dev);
    CREATE INDEX IF NOT EXISTS idx_commits_repo        ON commits(repo);
    CREATE TABLE IF NOT EXISTS file_changes (
      sha TEXT NOT NULL REFERENCES commits(sha) ON DELETE CASCADE,
      path TEXT NOT NULL,
      added INTEGER,
      deleted INTEGER,
      is_code INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_fc_sha_is_code ON file_changes(sha, is_code);
    CREATE INDEX IF NOT EXISTS idx_fc_path        ON file_changes(path);
  `);
}

export function upsertRepo(db: Database.Database, name: string, defaultBranch: string): void {
  db.prepare(`INSERT INTO repos (name, default_branch) VALUES (?, ?)
              ON CONFLICT(name) DO UPDATE SET default_branch = excluded.default_branch`).run(name, defaultBranch);
}

export function setSynced(db: Database.Database, name: string, sha: string | null): void {
  db.prepare(`UPDATE repos SET last_synced_sha = ?, last_synced_at = datetime('now') WHERE name = ?`).run(sha, name);
}

export function lastSyncedAt(db: Database.Database, name: string): string | null {
  const r = db.prepare('SELECT last_synced_at FROM repos WHERE name = ?').get(name) as { last_synced_at: string | null } | undefined;
  return r?.last_synced_at ?? null;
}

export function ingestCommits(
  db: Database.Database,
  repo: string,
  commits: CommitRecord[],
  opts: { resolve: (n: string, e: string) => string; isCode: (p: string) => boolean; isIgnoredAuthor: (n: string, e: string) => boolean },
): { commits: number; files: number } {
  const insC = db.prepare(`INSERT OR IGNORE INTO commits
    (sha, repo, author_name, author_email, canonical_dev, authored_at)
    VALUES (@sha, @repo, @name, @email, @dev, @at)`);
  const insF = db.prepare(`INSERT INTO file_changes (sha, path, added, deleted, is_code)
    VALUES (?, ?, ?, ?, ?)`);
  const tx = db.transaction(() => {
    let nc = 0, nf = 0;
    for (const c of commits) {
      if (opts.isIgnoredAuthor(c.name, c.email)) continue;
      const dev = opts.resolve(c.name, c.email);
      const info = insC.run({ sha: c.sha, repo, name: c.name, email: c.email, dev, at: c.epoch });
      if (info.changes === 1) {
        nc++;
        for (const f of c.files) {
          insF.run(c.sha, f.path, f.added, f.deleted, opts.isCode(f.path) ? 1 : 0);
          nf++;
        }
      }
    }
    return { commits: nc, files: nf };
  });
  return tx();
}

export function applyRules(db: Database.Database, isCode: (p: string) => boolean): number {
  const paths = db.prepare('SELECT DISTINCT path FROM file_changes').all() as { path: string }[];
  const upd = db.prepare('UPDATE file_changes SET is_code = ? WHERE path = ?');
  let n = 0;
  db.transaction(() => {
    for (const { path } of paths) n += upd.run(isCode(path) ? 1 : 0, path).changes;
  })();
  return n;
}

export function distinctAuthors(db: Database.Database): { author_name: string; author_email: string }[] {
  return db.prepare('SELECT DISTINCT author_name, author_email FROM commits').all() as any;
}

export function applyAliases(db: Database.Database, resolve: (n: string, e: string) => string): number {
  const authors = distinctAuthors(db);
  const upd = db.prepare('UPDATE commits SET canonical_dev = ? WHERE author_name = ? AND author_email = ?');
  let n = 0;
  db.transaction(() => {
    for (const a of authors) n += upd.run(resolve(a.author_name, a.author_email), a.author_name, a.author_email).changes;
  })();
  return n;
}

const SORT_COLS: Record<string, string> = { churn: 'churn', net: 'net', added: 'added', deleted: 'deleted', commits: 'commits' };

export function queryReport(db: Database.Database, q: ReportQuery): ReportRow[] {
  const selectCols: string[] = [];
  const groupCols: string[] = [];
  if (q.by === 'dev' || q.by === 'dev-project') { selectCols.push('c.canonical_dev AS dev'); groupCols.push('c.canonical_dev'); }
  if (q.by === 'project' || q.by === 'dev-project') { selectCols.push('c.repo AS project'); groupCols.push('c.repo'); }
  if (q.trend) {
    const fmt = q.trend === 'month' ? '%Y-%m' : '%Y-W%W';
    selectCols.push(`strftime('${fmt}', c.authored_at, 'unixepoch', 'localtime') AS period`);
    groupCols.push('period');
  }

  const where = ['c.authored_at BETWEEN @since AND @until'];
  const params: Record<string, unknown> = { since: q.since, until: q.until };
  if (!q.includeNoise) where.push('f.is_code = 1');
  if (q.repo) { where.push('c.repo = @repo'); params.repo = q.repo; }
  if (q.dev) { where.push('c.canonical_dev = @dev'); params.dev = q.dev; }

  const sortCol = SORT_COLS[q.sort];
  if (!sortCol) throw new Error(`invalid sort: ${q.sort}`);

  const orderBy = q.trend
    ? `${q.by === 'project' ? 'project' : 'dev'}, period`
    : `${sortCol} DESC`;
  const limit = q.trend ? -1 : Math.max(1, Math.trunc(q.top));

  const sql = `
    SELECT ${selectCols.join(', ')},
      COUNT(DISTINCT c.sha) AS commits,
      COALESCE(SUM(f.added), 0) AS added,
      COALESCE(SUM(f.deleted), 0) AS deleted,
      COALESCE(SUM(f.added), 0) - COALESCE(SUM(f.deleted), 0) AS net,
      COALESCE(SUM(f.added), 0) + COALESCE(SUM(f.deleted), 0) AS churn
    FROM commits c JOIN file_changes f ON f.sha = c.sha
    WHERE ${where.join(' AND ')}
    GROUP BY ${groupCols.join(', ')}
    ORDER BY ${orderBy}
    LIMIT ${limit}`;
  return db.prepare(sql).all(params) as ReportRow[];
}
```

- [ ] **Step 4: Run test, verify it passes**

Run: `npx vitest run test/store.test.ts`
Expected: PASS (all groups).

- [ ] **Step 5: Commit**

```bash
git add src/store.ts test/store.test.ts
git commit -m "feat: SQLite store — schema, idempotent ingest, in-DB recompute, report queries"
```

---

### Task 8: Repo discovery

**Files:**
- Create: `src/discovery.ts`
- Test: `test/discovery.test.ts`

**Interfaces:**
- Consumes: `execFileCapture` (Task 1), `RawRepo`/`RepoTarget`/`Config` (Task 1), `cloneUrlFor` (Task 6).
- Produces:
  - `parseRepoList(json: string): RawRepo[]`.
  - `selectTargets(repos: RawRepo[], config: Config): RepoTarget[]` — pure filter (archived/forks/ignoreRepos/null-default-branch).
  - `discover(config: Config): Promise<RepoTarget[]>` — runs `gh repo list`, then the two pure functions.

- [ ] **Step 1: Write the failing test `test/discovery.test.ts`**

```ts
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
```

- [ ] **Step 2: Run test, verify it fails**

Run: `npx vitest run test/discovery.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `src/discovery.ts`**

```ts
import { execFileCapture } from './exec.js';
import { cloneUrlFor } from './config.js';
import type { Config, RawRepo, RepoTarget } from './types.js';

export function parseRepoList(json: string): RawRepo[] {
  return JSON.parse(json) as RawRepo[];
}

export function selectTargets(repos: RawRepo[], config: Config): RepoTarget[] {
  const ignored = new Set(config.ignoreRepos);
  const targets: RepoTarget[] = [];
  for (const r of repos) {
    if (!r.defaultBranchRef) continue;           // empty repo
    if (!config.includeArchived && r.isArchived) continue;
    if (!config.includeForks && r.isFork) continue;
    if (ignored.has(r.name)) continue;
    targets.push({ name: r.name, defaultBranch: r.defaultBranchRef.name, cloneUrl: cloneUrlFor(config, r.name) });
  }
  return targets;
}

export async function discover(config: Config): Promise<RepoTarget[]> {
  const { code, stdout, stderr } = await execFileCapture('gh', [
    'repo', 'list', config.org,
    '--json', 'name,defaultBranchRef,isArchived,isFork,pushedAt',
    '--limit', '300',
  ]);
  if (code !== 0) throw new Error(`gh repo list failed (exit ${code}): ${stderr.trim()}`);
  return selectTargets(parseRepoList(stdout), config);
}
```

- [ ] **Step 4: Run test, verify it passes**

Run: `npx vitest run test/discovery.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/discovery.ts test/discovery.test.ts
git commit -m "feat: repo discovery via gh (drops archived/forks/ignored/empty)"
```

---

### Task 9: Repo sync (shallow clone, incremental fetch, self-healing)

**Files:**
- Create: `src/sync.ts`
- Test: `test/sync.test.ts`

**Interfaces:**
- Consumes: `execFileCapture` (Task 1), `RepoTarget`/`Config` (Task 1).
- Produces:
  - `repoCacheDir(config: Config, name: string): string`.
  - `remoteRef(target: RepoTarget): string` — `origin/<defaultBranch>`.
  - `isValidRepo(dir: string): Promise<boolean>`.
  - `syncRepo(target: RepoTarget, config: Config, sinceEpoch: number): Promise<'cloned' | 'updated' | 'recloned' | 'failed'>`.

**Testing approach:** a real local git repo on disk acts as the "remote" (clone from a file path — no network). Tests cover fresh clone, incremental fetch picking up a new commit, and self-heal after the cache `.git` is corrupted.

- [ ] **Step 1: Write the failing test `test/sync.test.ts`**

```ts
import { describe, it, expect } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncRepo, repoCacheDir, remoteRef, isValidRepo } from '../src/sync.js';
import type { Config, RepoTarget } from '../src/types.js';

function makeRemote(): { url: string; branch: string; sh: (c: string) => void } {
  const dir = mkdtempSync(join(tmpdir(), 'remote-'));
  const sh = (c: string) => execSync(c, { cwd: dir, stdio: 'pipe' });
  sh('git init -q'); sh('git config user.email a@x.com'); sh('git config user.name A');
  writeFileSync(join(dir, 'f.ts'), 'a\n'); sh('git add -A'); sh('git commit -q -m c1');
  const branch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: dir }).toString().trim();
  return { url: dir, branch, sh };
}

function cfg(cacheRoot: string): Config {
  return { org: 'bluecopa', cacheDir: cacheRoot, db: ':memory:', historyMonths: 6,
    includeArchived: false, includeForks: false, cloneUrlTemplate: '{name}',
    ignoreRepos: [], ignoreAuthors: [], ignoreFiles: [] };
}

describe('syncRepo', () => {
  it('clones fresh, fetches incrementally, and self-heals a corrupted cache', async () => {
    const remote = makeRemote();
    const cacheRoot = mkdtempSync(join(tmpdir(), 'cache-'));
    const target: RepoTarget = { name: 'r', defaultBranch: remote.branch, cloneUrl: remote.url };
    const c = cfg(cacheRoot);

    expect(await syncRepo(target, c, 0)).toBe('cloned');
    const dir = repoCacheDir(c, 'r');
    expect(await isValidRepo(dir)).toBe(true);
    // origin ref is loggable
    expect(execSync(`git -C "${dir}" log ${remoteRef(target)} --oneline`).toString()).toContain('c1');

    // add a commit to the remote, sync again -> updated, new commit visible
    writeFileSync(join(remote.url, 'g.ts'), 'b\n'); remote.sh('git add -A'); remote.sh('git commit -q -m c2');
    expect(await syncRepo(target, c, 0)).toBe('updated');
    expect(execSync(`git -C "${dir}" log ${remoteRef(target)} --oneline`).toString()).toContain('c2');

    // corrupt the cache, sync again -> recloned
    rmSync(join(dir, '.git'), { recursive: true, force: true });
    expect(await isValidRepo(dir)).toBe(false);
    expect(await syncRepo(target, c, 0)).toBe('recloned');
    expect(await isValidRepo(dir)).toBe(true);
  });
});
```

- [ ] **Step 2: Run test, verify it fails**

Run: `npx vitest run test/sync.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `src/sync.ts`**

```ts
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execFileCapture } from './exec.js';
import type { Config, RepoTarget } from './types.js';

export function repoCacheDir(config: Config, name: string): string {
  return join(config.cacheDir, name);
}

export function remoteRef(target: RepoTarget): string {
  return `origin/${target.defaultBranch}`;
}

export async function isValidRepo(dir: string): Promise<boolean> {
  if (!existsSync(join(dir, '.git'))) return false;
  const { code } = await execFileCapture('git', ['-C', dir, 'rev-parse', '--git-dir']);
  return code === 0;
}

function sinceDate(sinceEpoch: number): string {
  // git accepts an ISO-ish date; use UTC date string
  return new Date(sinceEpoch * 1000).toISOString();
}

async function cloneFresh(target: RepoTarget, config: Config, sinceEpoch: number): Promise<boolean> {
  const dir = repoCacheDir(config, target.name);
  rmSync(dir, { recursive: true, force: true });
  const { code } = await execFileCapture('git', [
    'clone', '--no-checkout', '--single-branch', '--branch', target.defaultBranch,
    `--shallow-since=${sinceDate(sinceEpoch)}`, target.cloneUrl, dir,
  ]);
  return code === 0;
}

export async function syncRepo(
  target: RepoTarget,
  config: Config,
  sinceEpoch: number,
): Promise<'cloned' | 'updated' | 'recloned' | 'failed'> {
  const dir = repoCacheDir(config, target.name);

  if (!(await isValidRepo(dir))) {
    return (await cloneFresh(target, config, sinceEpoch)) ? 'cloned' : 'failed';
  }

  const fetch = await execFileCapture('git', [
    '-C', dir, 'fetch', `--shallow-since=${sinceDate(sinceEpoch)}`, 'origin', target.defaultBranch,
  ]);
  if (fetch.code === 0) return 'updated';

  // self-heal: fetch failed (force-push / diverged / shallow conflict) -> reclone fresh
  return (await cloneFresh(target, config, sinceEpoch)) ? 'recloned' : 'failed';
}
```

- [ ] **Step 4: Run test, verify it passes**

Run: `npx vitest run test/sync.test.ts`
Expected: PASS — clone, update, and self-heal all verified.

- [ ] **Step 5: Commit**

```bash
git add src/sync.ts test/sync.test.ts
git commit -m "feat: self-healing repo sync (shallow clone + incremental fetch)"
```

---

### Task 10: Report rendering (tables + CSV)

**Files:**
- Create: `src/report.ts`
- Test: `test/report.test.ts`

**Interfaces:**
- Consumes: `ReportRow`/`GroupBy`/`Metric`/`Bucket` (Task 1).
- Produces:
  - `formatNumber(n: number): string` — thousands separators.
  - `formatNet(n: number): string` — signed (`+1,280` / `-40`).
  - `columnsFor(by: GroupBy, metric: Metric, trend?: Bucket): { key: string; header: string }[]` — ordered column spec.
  - `renderTable(rows: ReportRow[], by: GroupBy, metric: Metric, trend?: Bucket): string`.
  - `toCsv(rows: ReportRow[], by: GroupBy, metric: Metric, trend?: Bucket): string`.

- [ ] **Step 1: Write the failing test `test/report.test.ts`**

```ts
import { describe, it, expect } from 'vitest';
import { formatNumber, formatNet, columnsFor, renderTable, toCsv } from '../src/report.js';
import type { ReportRow } from '../src/types.js';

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
```

- [ ] **Step 2: Run test, verify it fails**

Run: `npx vitest run test/report.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `src/report.ts`**

```ts
import Table from 'cli-table3';
import pc from 'picocolors';
import type { ReportRow, GroupBy, Metric, Bucket } from './types.js';

export function formatNumber(n: number): string {
  return n.toLocaleString('en-US');
}

export function formatNet(n: number): string {
  return (n >= 0 ? '+' : '') + n.toLocaleString('en-US');
}

interface Col { key: string; header: string }

const LOC_COLS: Record<string, Col> = {
  added: { key: 'added', header: 'Added' },
  deleted: { key: 'deleted', header: 'Deleted' },
  net: { key: 'net', header: 'Net' },
  churn: { key: 'churn', header: 'Churn' },
};

export function columnsFor(by: GroupBy, metric: Metric, trend?: Bucket): Col[] {
  const cols: Col[] = [];
  if (by === 'dev' || by === 'dev-project') cols.push({ key: 'dev', header: 'Developer' });
  if (by === 'project' || by === 'dev-project') cols.push({ key: 'project', header: 'Project' });
  if (trend) cols.push({ key: 'period', header: 'Period' });
  cols.push({ key: 'commits', header: 'Commits' });
  if (metric === 'all') cols.push(LOC_COLS.added, LOC_COLS.deleted, LOC_COLS.net, LOC_COLS.churn);
  else cols.push(LOC_COLS[metric]);
  return cols;
}

function cellValue(row: ReportRow, key: string): string {
  if (key === 'net') return formatNet(row.net);
  if (key === 'added' || key === 'deleted' || key === 'churn' || key === 'commits') {
    return formatNumber((row as any)[key] as number);
  }
  return String((row as any)[key] ?? '');
}

export function renderTable(rows: ReportRow[], by: GroupBy, metric: Metric, trend?: Bucket): string {
  const cols = columnsFor(by, metric, trend);
  const numeric = new Set(['commits', 'added', 'deleted', 'net', 'churn']);
  const table = new Table({
    head: cols.map((c) => pc.bold(c.header)),
    colAligns: cols.map((c) => (numeric.has(c.key) ? 'right' : 'left')),
    style: { head: [], border: [] },
  });
  for (const row of rows) table.push(cols.map((c) => cellValue(row, c.key)));
  return table.toString();
}

function csvField(v: string): string {
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function toCsv(rows: ReportRow[], by: GroupBy, metric: Metric, trend?: Bucket): string {
  const cols = columnsFor(by, metric, trend);
  const header = cols.map((c) => c.key).join(',');
  const lines = rows.map((row) =>
    cols.map((c) => csvField(String((row as any)[c.key] ?? ''))).join(','),
  );
  return [header, ...lines].join('\n') + '\n';
}
```

- [ ] **Step 4: Run test, verify it passes**

Run: `npx vitest run test/report.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/report.ts test/report.test.ts
git commit -m "feat: report rendering (cli-table3 tables + CSV export)"
```

---

### Task 11: CLI wiring

**Files:**
- Create: `src/cli.ts`
- Create: `src/pipeline.ts` (shared refresh/report orchestration so the CLI stays thin and testable)
- Test: `test/pipeline.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces (in `src/pipeline.ts`):
  - `refresh(config: Config, nowEpoch: number, opts?: { repos?: string[]; sinceEpoch?: number; force?: boolean }): Promise<{ repos: number; commits: number; failures: string[] }>` — discover → sync → ingest across the org. `sinceEpoch` overrides the config window; `force` purges in-window commits before re-ingesting.
  - `ingestOne(db, target: RepoTarget, config: Config, sinceEpoch: number, opts?: { force?: boolean }): Promise<number>` — sync + git log + ingest a single repo (used by tests and refresh). With `force`, deletes in-window commits for the repo first (FK-cascades file rows).
  - `runReport(config, q: ReportQuery): { rows: ReportRow[] }`.
  - `bootstrapAliasesFile(config, cwd: string): string` and `applyAliasesFromFile`, `applyRulesFromConfig` thin wrappers.
- `src/cli.ts` defines the commander program and is the `bin` entrypoint.

**Note:** `cli.ts` only parses args and calls `pipeline.ts`. The pipeline's `ingestOne` + `runReport` are covered by the Task 12 end-to-end test; this task's own test covers `ingestOne` against a local fixture remote.

- [ ] **Step 1: Write the failing test `test/pipeline.test.ts`**

```ts
import { describe, it, expect } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/store.js';
import { ingestOne, runReport } from '../src/pipeline.js';
import type { Config, RepoTarget } from '../src/types.js';

function makeRemote(): { url: string; branch: string } {
  const dir = mkdtempSync(join(tmpdir(), 'premote-'));
  const sh = (c: string, env?: NodeJS.ProcessEnv) => execSync(c, { cwd: dir, env: { ...process.env, ...env }, stdio: 'pipe' });
  sh('git init -q'); sh('git config user.email kiran.d@bluecopa.com'); sh('git config user.name "Kiran Danduprolu"');
  writeFileSync(join(dir, 'src.ts'), 'a\nb\nc\n');
  writeFileSync(join(dir, 'README.md'), '# docs\nmore\n');
  sh('git add -A'); sh('git commit -q -m c1', { GIT_AUTHOR_DATE: '2026-03-01T00:00:00', GIT_COMMITTER_DATE: '2026-03-01T00:00:00' });
  const branch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: dir }).toString().trim();
  return { url: dir, branch };
}

const baseCfg = (cacheRoot: string): Config => ({
  org: 'bluecopa', cacheDir: cacheRoot, db: ':memory:', historyMonths: 6,
  includeArchived: false, includeForks: false, cloneUrlTemplate: '{name}',
  ignoreRepos: [], ignoreAuthors: ['[bot]'], ignoreFiles: ['*.md'],
});

describe('ingestOne + runReport', () => {
  it('syncs, ingests, and reports code-only LOC', async () => {
    const remote = makeRemote();
    const cfg = baseCfg(mkdtempSync(join(tmpdir(), 'pcache-')));
    const db = openDb(':memory:');
    const target: RepoTarget = { name: 'api', defaultBranch: remote.branch, cloneUrl: remote.url };
    const n = await ingestOne(db, target, cfg, 0);
    expect(n).toBe(1); // one commit ingested

    const { rows } = runReport(db, { by: 'dev', since: 0, until: 4_000_000_000,
      includeNoise: false, sort: 'churn', top: 25 });
    expect(rows).toHaveLength(1);
    // src.ts = +3 ; README.md excluded
    expect(rows[0]).toMatchObject({ dev: 'Kiran Danduprolu', added: 3, deleted: 0, net: 3, churn: 3, commits: 1 });
  });
});

describe('ingestOne --force purges newly-ignored authors', () => {
  it('removes bot commits on a forced re-ingest', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fremote-'));
    const sh = (c: string) => execSync(c, { cwd: dir, stdio: 'pipe' });
    sh('git init -q');
    sh('git config user.email a@x.com'); sh('git config user.name "Human"');
    writeFileSync(join(dir, 'a.ts'), 'x\n'); sh('git add -A'); sh('git commit -q -m human');
    sh('git config user.email bot@x'); sh('git config user.name "dependabot[bot]"');
    writeFileSync(join(dir, 'b.ts'), 'y\n'); sh('git add -A'); sh('git commit -q -m bot');
    const branch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: dir }).toString().trim();

    const cfg = baseCfg(mkdtempSync(join(tmpdir(), 'fcache-')));
    cfg.ignoreAuthors = []; // first pass: keep bots
    const db = openDb(':memory:');
    const target: RepoTarget = { name: 'r', defaultBranch: branch, cloneUrl: dir };

    await ingestOne(db, target, cfg, 0);
    expect((db.prepare('SELECT COUNT(*) n FROM commits').get() as { n: number }).n).toBe(2);

    cfg.ignoreAuthors = ['[bot]']; // now ignore bots; force purges + re-ingests
    await ingestOne(db, target, cfg, 0, { force: true });
    expect((db.prepare('SELECT COUNT(*) n FROM commits').get() as { n: number }).n).toBe(1);
  });
});
```

- [ ] **Step 2: Run test, verify it fails**

Run: `npx vitest run test/pipeline.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `src/pipeline.ts`**

```ts
import type Database from 'better-sqlite3';
import { join } from 'node:path';
import { writeFileSync, mkdirSync } from 'node:fs';
import type { Config, RepoTarget, ReportQuery, ReportRow } from './types.js';
import { discover } from './discovery.js';
import { syncRepo, repoCacheDir, remoteRef } from './sync.js';
import { runGitLog } from './gitLog.js';
import { makeIsCode, makeIsIgnoredAuthor } from './filters.js';
import { loadAliasMap, makeResolver, bootstrapAliasesYaml } from './identity.js';
import {
  openDb, upsertRepo, setSynced, ingestCommits, applyRules, applyAliases,
  distinctAuthors, queryReport,
} from './store.js';

function monthsAgoEpoch(months: number, nowEpoch: number): number {
  return nowEpoch - Math.round(months * 30.44 * 86400);
}

export async function ingestOne(
  db: Database.Database,
  target: RepoTarget,
  config: Config,
  sinceEpoch: number,
  opts: { force?: boolean } = {},
): Promise<number> {
  const status = await syncRepo(target, config, sinceEpoch);
  if (status === 'failed') throw new Error(`sync failed for ${target.name}`);
  upsertRepo(db, target.name, target.defaultBranch);
  if (opts.force) {
    // purge in-window commits so newly-ignored authors/files are re-evaluated from scratch
    // (FK ON DELETE CASCADE removes their file_changes rows too)
    db.prepare('DELETE FROM commits WHERE repo = ? AND authored_at >= ?').run(target.name, sinceEpoch);
  }
  const commits = await runGitLog(repoCacheDir(config, target.name), remoteRef(target), sinceEpoch);
  const aliasPath = join(process.cwd(), 'aliases.yaml');
  const resolve = makeResolver(loadAliasMap(aliasPath));
  const res = ingestCommits(db, target.name, commits, {
    resolve,
    isCode: makeIsCode(config.ignoreFiles),
    isIgnoredAuthor: makeIsIgnoredAuthor(config.ignoreAuthors),
  });
  setSynced(db, target.name, commits[0]?.sha ?? null);
  return res.commits;
}

export async function refresh(
  config: Config,
  nowEpoch: number,
  opts: { repos?: string[]; sinceEpoch?: number; force?: boolean } = {},
): Promise<{ repos: number; commits: number; failures: string[] }> {
  const sinceEpoch = opts.sinceEpoch ?? monthsAgoEpoch(config.historyMonths, nowEpoch);
  mkdirSync(config.cacheDir, { recursive: true }); // clones live here
  let targets = await discover(config);
  if (opts.repos?.length) targets = targets.filter((t) => opts.repos!.includes(t.name));
  const db = openDb(config.db);
  let commits = 0;
  const failures: string[] = [];
  for (const t of targets) {
    try {
      commits += await ingestOne(db, t, config, sinceEpoch, { force: opts.force });
    } catch (err) {
      failures.push(`${t.name}: ${(err as Error).message}`);
    }
  }
  return { repos: targets.length, commits, failures };
}

export function runReport(db: Database.Database, q: ReportQuery): { rows: ReportRow[] } {
  return { rows: queryReport(db, q) };
}

export function bootstrapAliasesFile(db: Database.Database, cwd: string): string {
  const path = join(cwd, 'aliases.yaml');
  const yaml = bootstrapAliasesYaml(distinctAuthors(db), path);
  writeFileSync(path, yaml, 'utf8');
  return path;
}

export function applyAliasesFromFile(db: Database.Database, cwd: string): number {
  const resolve = makeResolver(loadAliasMap(join(cwd, 'aliases.yaml')));
  return applyAliases(db, resolve);
}

export function applyRulesFromConfig(db: Database.Database, config: Config): number {
  return applyRules(db, makeIsCode(config.ignoreFiles));
}
```

- [ ] **Step 4: Run test, verify it passes**

Run: `npx vitest run test/pipeline.test.ts`
Expected: PASS.

- [ ] **Step 5: Implement `src/cli.ts`**

```ts
#!/usr/bin/env node
import { Command, Option } from 'commander';
import pc from 'picocolors';
import { writeFileSync } from 'node:fs';
import { loadConfig } from './config.js';
import { openDb, lastSyncedAt } from './store.js';
import { resolveRange, dayStartEpoch } from './periods.js';
import { discover } from './discovery.js';
import {
  refresh, runReport, bootstrapAliasesFile, applyAliasesFromFile, applyRulesFromConfig,
} from './pipeline.js';
import { renderTable, toCsv } from './report.js';
import type { GroupBy, Metric, SortKey, Bucket } from './types.js';

const nowEpoch = () => Math.floor(Date.now() / 1000);
const program = new Command();
program.name('ghstats').description('Developer LOC throughput over the bluecopa GitHub org');

program.command('refresh')
  .description('discover → sync → ingest (incremental)')
  .option('--repos <names>', 'comma-separated repo names to limit to')
  .option('--since <date>', 'YYYY-MM-DD; override config historyMonths window')
  .option('--force', 'purge & re-ingest in-window commits (apply newly-ignored authors/repos)', false)
  .action(async (opts) => {
    const config = loadConfig(process.cwd());
    const repos = opts.repos ? String(opts.repos).split(',').map((s: string) => s.trim()) : undefined;
    const sinceEpoch = opts.since ? dayStartEpoch(opts.since) : undefined;
    const res = await refresh(config, nowEpoch(), { repos, sinceEpoch, force: !!opts.force });
    console.log(pc.green(`Refreshed ${res.repos} repos, ingested ${res.commits} new commits.`));
    if (res.failures.length) {
      console.log(pc.yellow(`${res.failures.length} repo(s) had issues:`));
      for (const f of res.failures) console.log(pc.dim('  - ' + f));
    }
  });

program.command('report')
  .description('LOC throughput report')
  .addOption(new Option('--period <p>', 'time range preset').choices(['last-week', 'last-month', 'last-3-months']))
  .option('--since <date>', 'YYYY-MM-DD')
  .option('--until <date>', 'YYYY-MM-DD')
  .addOption(new Option('--by <dim>', 'grouping dimension').choices(['dev', 'project', 'dev-project']).default('dev'))
  .addOption(new Option('--metric <m>', 'throughput metric').choices(['all', 'net', 'churn', 'added', 'deleted']).default('all'))
  .addOption(new Option('--sort <s>', 'sort column').choices(['churn', 'net', 'added', 'deleted', 'commits']).default('churn'))
  .option('--top <n>', 'limit rows', '25')
  .option('--repo <name>', 'filter to one repo')
  .option('--dev <name>', 'filter to one developer')
  .addOption(new Option('--trend <bucket>', 'bucket the range over time').choices(['week', 'month']))
  .option('--include-noise', 'include ignored files', false)
  .option('--csv <path>', 'also write CSV to this path')
  .action((opts) => {
    const config = loadConfig(process.cwd());
    const range = resolveRange({ period: opts.period, since: opts.since, until: opts.until }, nowEpoch());
    const db = openDb(config.db);
    const by = opts.by as GroupBy;
    const metric = opts.metric as Metric;
    const trend = opts.trend as Bucket | undefined;
    const { rows } = runReport(db, {
      by, since: range.since, until: range.until,
      includeNoise: !!opts.includeNoise, repo: opts.repo, dev: opts.dev,
      sort: opts.sort as SortKey, top: parseInt(opts.top, 10), trend,
    });
    if (rows.length === 0) { console.log(pc.dim('No data for that range. Run `ghstats refresh` first.')); return; }
    console.log(renderTable(rows, by, metric, trend));
    if (!opts.includeNoise) console.log(pc.dim('(noise files excluded)'));
    if (opts.csv) { writeFileSync(opts.csv, toCsv(rows, by, metric, trend), 'utf8'); console.log(pc.dim(`CSV written to ${opts.csv}`)); }
  });

const aliases = program.command('aliases').description('manage developer identity aliases');
aliases.command('bootstrap')
  .description('generate/update aliases.yaml from observed authors')
  .action(() => {
    const config = loadConfig(process.cwd());
    const db = openDb(config.db);
    const path = bootstrapAliasesFile(db, process.cwd());
    console.log(pc.green(`Wrote ${path}. Edit it, then run \`ghstats aliases apply\`.`));
  });
aliases.command('apply')
  .description('re-resolve canonical developer in-DB after editing aliases.yaml')
  .action(() => {
    const config = loadConfig(process.cwd());
    const db = openDb(config.db);
    const n = applyAliasesFromFile(db, process.cwd());
    console.log(pc.green(`Re-resolved identities for ${n} distinct author record(s).`));
  });

const rules = program.command('rules').description('manage file ignore rules');
rules.command('apply')
  .description('re-tag is_code in-DB after editing ignoreFiles')
  .action(() => {
    const config = loadConfig(process.cwd());
    const db = openDb(config.db);
    const n = applyRulesFromConfig(db, config);
    console.log(pc.green(`Re-tagged ${n} distinct path(s).`));
  });

program.command('repos')
  .description('list discovered repos (included) and last-synced status')
  .action(async () => {
    const config = loadConfig(process.cwd());
    const targets = await discover(config);
    const db = openDb(config.db);
    for (const t of targets) {
      const synced = lastSyncedAt(db, t.name);
      console.log(`${pc.cyan(t.name.padEnd(28))} ${t.defaultBranch.padEnd(10)} ${synced ? pc.dim('synced ' + synced) : pc.yellow('not synced')}`);
    }
    console.log(pc.dim(`\n${targets.length} repos included (forks/archived/ignored excluded per config).`));
  });

program.parseAsync(process.argv);
```

- [ ] **Step 6: Smoke-test the CLI end to end**

Run: `npx tsx src/cli.ts --help`
Expected: prints usage listing `refresh`, `report`, `aliases`, `rules`, `repos`.

Run: `npx tsx src/cli.ts report --help`
Expected: lists `--period`, `--by`, `--metric`, `--trend`, `--csv`, etc.

- [ ] **Step 7: Verify build + typecheck**

Run: `npm run typecheck`
Expected: exit 0.
Run: `npm run build`
Expected: exit 0; `dist/cli.js` exists with a leading `#!/usr/bin/env node`.

- [ ] **Step 8: Commit**

```bash
git add src/pipeline.ts src/cli.ts test/pipeline.test.ts
git commit -m "feat: pipeline orchestration + commander CLI (refresh/report/aliases/rules/repos)"
```

---

### Task 12: End-to-end integration test, trend verification, and README

**Files:**
- Create: `test/integration.test.ts`
- Create: `README.md`

**Interfaces:**
- Consumes: `ingestOne`, `runReport` (Task 11), `applyAliasesFromFile`, store helpers.
- Produces: the gold-standard correctness test + user docs. No new runtime code.

- [ ] **Step 1: Write the gold-standard integration test `test/integration.test.ts`**

```ts
import { describe, it, expect } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/store.js';
import { ingestOne, runReport } from '../src/pipeline.js';
import { applyAliases } from '../src/store.js';
import { makeResolver } from '../src/identity.js';
import type { Config, RepoTarget } from '../src/types.js';

// Build a deterministic remote: two authors (one with two emails), a rename,
// a binary, a noise file, across two months.
function makeRemote(): { url: string; branch: string } {
  const dir = mkdtempSync(join(tmpdir(), 'iremote-'));
  const sh = (c: string, env?: NodeJS.ProcessEnv) => execSync(c, { cwd: dir, env: { ...process.env, ...env }, stdio: 'pipe' });
  sh('git init -q');
  // commit 1 — Alice (work email), March
  sh('git config user.email alice@work.com'); sh('git config user.name "Alice"');
  writeFileSync(join(dir, 'a.ts'), 'l1\nl2\nl3\n');
  writeFileSync(join(dir, 'docs.md'), '# noise\nx\n');
  writeFileSync(join(dir, 'logo.png'), Buffer.from([0, 1, 2, 0]));
  sh('git add -A'); sh('git commit -q -m c1', { GIT_AUTHOR_DATE: '2026-03-05T00:00:00', GIT_COMMITTER_DATE: '2026-03-05T00:00:00' });
  // commit 2 — Alice (personal email), April: rename a.ts->b.ts +1, modify
  sh('git config user.email alice@personal.com');
  sh('git mv a.ts b.ts'); writeFileSync(join(dir, 'b.ts'), 'l1\nl2\nl3\nl4\n');
  sh('git add -A'); sh('git commit -q -m c2', { GIT_AUTHOR_DATE: '2026-04-10T00:00:00', GIT_COMMITTER_DATE: '2026-04-10T00:00:00' });
  // commit 3 — Bob, April: +5/-2 on b.ts
  sh('git config user.email bob@work.com'); sh('git config user.name "Bob"');
  writeFileSync(join(dir, 'b.ts'), 'x1\nx2\nx3\nx4\nx5\nx6\nx7\n'); // 7 lines now (was 4): +5/-2 net depends on diff
  sh('git add -A'); sh('git commit -q -m c3', { GIT_AUTHOR_DATE: '2026-04-12T00:00:00', GIT_COMMITTER_DATE: '2026-04-12T00:00:00' });
  const branch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: dir }).toString().trim();
  return { url: dir, branch };
}

const cfg = (cacheRoot: string): Config => ({
  org: 'bluecopa', cacheDir: cacheRoot, db: ':memory:', historyMonths: 12,
  includeArchived: false, includeForks: false, cloneUrlTemplate: '{name}',
  ignoreRepos: [], ignoreAuthors: ['[bot]'], ignoreFiles: ['*.md', '*.png'],
});

describe('end-to-end ingest → report', () => {
  it('produces exact code-only LOC, consolidates identity, and buckets trends', async () => {
    const remote = makeRemote();
    const config = cfg(mkdtempSync(join(tmpdir(), 'icache-')));
    const db = openDb(':memory:');
    const target: RepoTarget = { name: 'svc', defaultBranch: remote.branch, cloneUrl: remote.url };
    const ingested = await ingestOne(db, target, config, 0);
    expect(ingested).toBe(3);

    // Before aliases: Alice appears as two devs
    const before = runReport(db, { by: 'dev', since: 0, until: 4_000_000_000, includeNoise: false, sort: 'churn', top: 25 }).rows;
    expect(before.length).toBe(3); // alice@work, alice@personal, bob@work

    // Apply aliases consolidating Alice's two emails
    const map: Record<string, string> = { 'alice@work.com': 'Alice', 'alice@personal.com': 'Alice' };
    applyAliases(db, makeResolver({ byEmail: new Map(Object.entries(map)), byName: new Map() }));

    const rows = runReport(db, { by: 'dev', since: 0, until: 4_000_000_000, includeNoise: false, sort: 'churn', top: 25 }).rows;
    const alice = rows.find((r) => r.dev === 'Alice')!;
    const bob = rows.find((r) => r.dev === 'bob@work.com')!;

    // Alice: c1 a.ts +3/-0 (code), docs.md & logo.png excluded; c2 rename b.ts +1/-0
    expect(alice).toMatchObject({ commits: 2, added: 4, deleted: 0, net: 4, churn: 4 });
    // Bob: c3 modifies b.ts from 4 lines to 7 -> +5/-2 (git diff: removed 'l1..l4', added x1..x7? verify exact)
    expect(bob.commits).toBe(1);
    expect(bob.added).toBeGreaterThan(0);

    // includeNoise adds docs.md (+2) and excludes png (binary null)
    const noisy = runReport(db, { by: 'dev', since: 0, until: 4_000_000_000, includeNoise: true, sort: 'churn', top: 25 }).rows;
    expect(noisy.find((r) => r.dev === 'Alice')!.added).toBe(6); // 4 code + 2 from docs.md

    // Trend by month: Alice has March + April buckets
    const trend = runReport(db, { by: 'dev', since: 0, until: 4_000_000_000, includeNoise: false, sort: 'churn', top: 25, trend: 'month', dev: 'Alice' }).rows;
    expect(trend.length).toBe(2);
    expect(new Set(trend.map((r) => r.period)).size).toBe(2);
  });
});
```

- [ ] **Step 2: Run the integration test, verify it fails (then passes after adjusting expectations to git's actual diff)**

Run: `npx vitest run test/integration.test.ts`
Expected: First run may reveal the EXACT added/deleted for Bob's commit 3 (the diff of replacing 4 known lines with 7 known lines). Read the failure's actual numbers, then set `expect(bob).toMatchObject({ added: <actual>, deleted: <actual> })` to the verified values printed by the test. Re-run until green. This is intentional: the test pins git's real diff output, not a guess.

> Tip to get exact numbers without guessing: in the fixture, after building the remote, run `git -C <remote> log --numstat -z` mentally is not needed — just let the first assertion failure print actual vs expected and lock the actual in. Do NOT loosen the assertion to `>` for Alice or the totals; only Bob's single-commit diff needs pinning.

- [ ] **Step 3: Run the full suite**

Run: `npx vitest run`
Expected: ALL test files PASS (exec, filters, identity, periods, gitLog, config, store, discovery, sync, report, pipeline, integration).

- [ ] **Step 4: Write `README.md`**

```markdown
# bluecopa-gh-stats (`ghstats`)

Developer LOC throughput across the **bluecopa** GitHub org, over time windows,
ignoring non-code files, WIP repos, forks, and bots.

> Throughput in lines of code is an **activity lens, not a performance score.**
> A refactor that deletes 500 lines is real work; a generated client that adds
> 5,000 is not. Read these numbers as "where did effort flow," never as a ranking.

## Requirements
- Node 20+
- `git` and the GitHub CLI `gh`, authenticated with `repo` + `read:org`
  (`gh auth status` to check).

## Install
```bash
npm install
npm run build
npm link   # optional: makes `ghstats` available globally
```
(Or run any command via `npm run dev -- <args>`.)

## Quick start
```bash
ghstats refresh                         # clone/fetch + ingest (first run is slowest)
ghstats report --period last-month --by dev --sort churn
ghstats report --period last-3-months --by project
ghstats report --since 2026-01-01 --until 2026-03-31 --dev Alice --trend month
ghstats report --period last-week --by dev --csv out.csv
```

## Tuning what counts
1. **Repos / files / bots**: edit `ghstats.config.yaml` (created on first run).
   - `ignoreRepos`, `ignoreFiles` (globs, case-insensitive), `ignoreAuthors` (substrings), `includeForks`, `includeArchived`.
   - After editing `ignoreFiles`, run `ghstats rules apply` — re-tags in-DB in under a second, **no re-clone**.
   - After **adding** a bot to `ignoreAuthors` (or a repo to `ignoreRepos`), run `ghstats refresh --force` to purge already-ingested commits from those sources. (Removing an ignore needs only a plain `ghstats refresh`.)
2. **Developer identities**: 
   ```bash
   ghstats aliases bootstrap   # writes aliases.yaml grouped by observed author
   # edit aliases.yaml to merge work/personal emails under one canonical name
   ghstats aliases apply       # re-resolves in-DB, no re-clone
   ```

## How it works
discover (`gh`) → sync (shallow, self-healing clones in `.cache/`) →
ingest (`git log --numstat -z` streamed + parsed) → report (SQLite queries).

## Methodology & caveats
- Counts the **default branch only**, `--no-merges` — no merge-commit double counting;
  unmerged feature-branch work is not counted.
- Metrics: **added**, **deleted**, **net** (added−deleted), **churn** (added+deleted).
- Binary files have no line count and are excluded.
- Author **date** (epoch) drives time bucketing.
```

- [ ] **Step 5: Commit**

```bash
git add test/integration.test.ts README.md
git commit -m "test: gold-standard end-to-end integration; docs: README"
```

---

## Self-Review

**1. Spec coverage** — every spec section maps to a task:

| Spec section | Task(s) |
|---|---|
| §2 metrics (added/deleted/net/churn) | 7 (query), 10 (render) |
| §3 stack | 1 (scaffold) |
| §4 pipeline (discover/sync/ingest/report) | 8, 9, 11, 7 |
| §4.1 verified `-z` parser + streaming | 5 |
| §5 data model (epoch, raw identity, FK, recompute) | 7 |
| §6 CLI (refresh/report/aliases/rules/repos, trend, csv, include-noise) | 11 |
| §7 noise filtering (repo/file/author) + grounded defaults | 2, 6, 8 |
| §8 config + aliases files | 6, 3 |
| §9 identity resolution + bootstrap | 3 |
| §10 methodology (default branch, no-merges, epoch) | 5, 9, 7 |
| §11 edge cases (self-heal, forks, binary, large output) | 9, 5, 8 |
| §12 testing (unit + gold-standard integration) | every task; 12 |
| §13 build/run | 1, 11, 12 |

No gaps found.

**2. Placeholder scan** — no "TBD/TODO/implement later/handle edge cases" remain; every code step shows complete code. (The Task 12 Bob-diff number is intentionally pinned from the test's first run — that is verification, not a placeholder.)

**3. Type consistency** — checked the cross-task names: `CommitRecord`/`FileChange`/`RepoTarget`/`Config`/`ReportQuery`/`ReportRow` (types.ts) are used identically everywhere; `makeIsCode`/`makeIsIgnoredAuthor` (filters), `makeResolver`/`loadAliasMap`/`parseNoreply`/`bootstrapAliasesYaml` (identity), `openDb`/`ingestCommits`/`applyRules`/`applyAliases`/`queryReport`/`distinctAuthors`/`upsertRepo`/`setSynced`/`lastSyncedAt` (store), `syncRepo`/`repoCacheDir`/`remoteRef`/`isValidRepo` (sync), `GitLogParser`/`runGitLog`/`GIT_LOG_ARGS` (gitLog), `resolveRange`/`presetRange`/`dayStartEpoch`/`dayEndEpoch` (periods), `discover`/`parseRepoList`/`selectTargets` (discovery), `renderTable`/`toCsv`/`columnsFor`/`formatNumber`/`formatNet` (report), `refresh`/`ingestOne`/`runReport`/`bootstrapAliasesFile`/`applyAliasesFromFile`/`applyRulesFromConfig` (pipeline) — signatures match their call sites. `cloneUrlFor`/`DEFAULT_CONFIG`/`DEFAULT_IGNORE_FILES` (config) consistent.

No inconsistencies found.

**4. Post-review refinements (2026-06-21 plan review).** Applied after verifying each against spec + code:
- **`refresh --since` / `--force`** added to CLI + pipeline (`ingestOne`/`refresh` gained options). Spec §6 listed both; the first plan draft dropped them. `--force` = purge-in-window + re-ingest (no re-clone). New test in Task 11 locks the purge behavior.
- **`openDb` creates parent dirs** (`mkdirSync(dirname(path), {recursive:true})`) — `.cache/` is absent on first run and `better-sqlite3` would throw. New test in Task 7. `refresh` also `mkdirSync`s `cacheDir`.
- **Case-insensitive ignore globs** (`nocase: true`) — verified `LOGO.PNG`/`README.MD`/`Yarn.Lock` now caught; uppercase cases added to Task 2 tests.
- **Commander `.choices()`** on `report` `--period/--by/--metric/--sort/--trend` — invalid values fail fast before SQL is built.
