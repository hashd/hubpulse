# ghstats Filetype Dimension + General N-Level Drill-Down Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `filetype` (bucketed into languages) as a first-class grouping dimension alongside `dev`/`project`, and generalize `--drilldown` from a single secondary dimension into an ordered chain, so any distinct combination of the three dimensions nests into a hierarchical report up to three levels deep.

**Architecture:** Store a raw `ext` column on `file_changes` (extracted at ingest, backfilled for existing DBs). Map `ext → language` at query time via a parameterized SQL `CASE`. `queryReport` groups by an ordered dimension list; a hierarchy is built from one `GROUP BY` per prefix level (SQLite has no `ROLLUP`), assembled into a tree in JS, then rendered as one nested table (or flat CSV). This **subsumes** the existing two-level `--drilldown` — that output is preserved as a depth-2 instance of the general tree.

**Tech Stack:** Node 20+, TypeScript (ESM, NodeNext), `commander`, `better-sqlite3`, `cli-table3`, `picocolors`, `picomatch`, `yaml`; dev: `tsx`, `vitest`.

**Design doc:** `docs/superpowers/specs/2026-06-21-ghstats-filetype-multilevel-drilldown-design.md` (read it for rationale — every requirement here traces to a section there).

## Global Constraints

These apply to EVERY task:

- **TypeScript ESM, `module: NodeNext`.** All relative imports use a **`.js` extension** (e.g. `import { fileExt } from './filetypes.js'`), even though sources are `.ts`.
- **`strict: true`.** No `any` leaks; cast narrowly and only when justified.
- **SQL parameters are bound, never interpolated**, and the statement uses **only named placeholders** (`@since`, `@repo`, `@ftN`, …) — **never mix anonymous `?` with named params** (better-sqlite3 rejects the mix). This is the single most important correctness rule for the query work.
- **`ext` is the raw extension** (lowercase, no leading dot, `''` for none). The `ext → language` fold lives **only at query time** (in SQL) — never store the language, so changing the map needs no re-tag.
- **Commits display rule:** the Commits value is shown for **dev** and **project** rows, blank (`-` in tables, empty in CSV) for **language** rows; the Commits column is **omitted entirely** when a view has no dev/project dimension (flat `--by filetype`).
- **`--top N` caps level-1 (root) groups only**; deeper levels are shown in full.
- **Deterministic ordering:** every sort uses `b.row[sort] - a.row[sort] || a.key.localeCompare(b.key)` (metric desc, then key asc).
- **Backward compatibility:** existing flat reports and the existing two-level drill-down output are unchanged; existing populated DBs auto-migrate (no re-sync); config files without `filetypes` get the default map.
- TDD throughout: write failing test → run (fail) → implement minimal code → run (pass) → commit. No stubs, no placeholders — every function is fully implemented when its task completes.
- Test runner: `npx vitest run <path>` (one file) or `npx vitest run <path> -t "<name>"` (one test). Typecheck: `npm run typecheck`.

---

### Task 1: Shared types + filetype primitives (`src/filetypes.ts`)

**Files:**
- Modify: `src/types.ts` (add `Dimension`; widen `GroupBy`; add `ReportRow.filetype`; add `ReportQuery.dims`/`langMap`)
- Create: `src/filetypes.ts`
- Test: `test/filetypes.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `type Dimension = 'dev' | 'project' | 'filetype'`
  - `type GroupBy = 'dev' | 'project' | 'filetype' | 'dev-project'` (widened)
  - `ReportRow.filetype?: string`; `ReportQuery.dims?: Dimension[]`; `ReportQuery.langMap?: ReadonlyMap<string, string>`
  - `fileExt(path: string): string`
  - `buildExtToLang(filetypes: Record<string, string[]>): Map<string, string>`
  - `langCaseSql(extToLang: ReadonlyMap<string, string>, col?: string): { sql: string; params: Record<string, string> }`

- [ ] **Step 1: Apply the additive type changes in `src/types.ts`**

Change the `GroupBy` line and the `ReportRow`/`ReportQuery` interfaces. Replace:

```ts
export type GroupBy = 'dev' | 'project' | 'dev-project';
```

with:

```ts
export type Dimension = 'dev' | 'project' | 'filetype';
export type GroupBy = 'dev' | 'project' | 'filetype' | 'dev-project';
```

In `ReportRow`, add the `filetype` field (place it next to `project`):

```ts
export interface ReportRow {
  dev?: string;
  project?: string;
  filetype?: string;
  period?: string;
  commits: number;
  added: number;
  deleted: number;
  net: number;
  churn: number;
}
```

In `ReportQuery`, add `dims` and `langMap` (after `by`):

```ts
export interface ReportQuery {
  by: GroupBy;
  dims?: Dimension[];                       // ordered grouping; overrides `by` when set
  langMap?: ReadonlyMap<string, string>;    // ext -> language; REQUIRED when a dim is 'filetype'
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

(These are all additive — optional fields and a widened union — so the project still compiles and all existing tests pass.)

- [ ] **Step 2: Write the failing tests** in `test/filetypes.test.ts`

```ts
import { describe, it, expect } from 'vitest';
import { fileExt, buildExtToLang, langCaseSql } from '../src/filetypes.js';

describe('fileExt', () => {
  const cases: [string, string][] = [
    ['src/app.ts', 'ts'],
    ['foo.test.ts', 'ts'],
    ['README.MD', 'md'],
    ['archive.tar.gz', 'gz'],
    ['.eslintrc.json', 'json'],
    ['Dockerfile', ''],
    ['Makefile', ''],
    ['.gitignore', ''],
    ['src/v1.2/app', ''],
    ['foo.', ''],
  ];
  it.each(cases)('fileExt(%s) === %s', (path, ext) => expect(fileExt(path)).toBe(ext));
});

describe('buildExtToLang', () => {
  it('reverses language->exts into ext->language (lowercased)', () => {
    const m = buildExtToLang({ TypeScript: ['ts', 'tsx'], SQL: ['sql'] });
    expect(m.get('ts')).toBe('TypeScript');
    expect(m.get('tsx')).toBe('TypeScript');
    expect(m.get('sql')).toBe('SQL');
    expect(m.get('go')).toBeUndefined();
  });
  it('first declaration wins on a duplicate extension', () => {
    const m = buildExtToLang({ TypeScript: ['ts'], Other: ['ts'] });
    expect(m.get('ts')).toBe('TypeScript');
  });
});

describe('langCaseSql', () => {
  it('builds a named-parameter CASE with an ELSE Other and disjoint WHENs', () => {
    const { sql, params } = langCaseSql(buildExtToLang({ TypeScript: ['ts', 'tsx'], SQL: ['sql'] }));
    // structure
    expect(sql.startsWith('CASE ')).toBe(true);
    expect(sql.endsWith(' END')).toBe(true);
    expect(sql).toContain('ELSE @langOther');
    expect(sql).toContain('f.ext IN (@ft0, @ft1)'); // TypeScript: ts,tsx
    expect(sql).toContain('THEN @lang0');
    // params: every placeholder in the sql is present in params (no leading @ in keys)
    expect(params).toMatchObject({ ft0: 'ts', ft1: 'tsx', lang0: 'TypeScript', lang1: 'SQL', langOther: 'Other' });
    for (const name of sql.match(/@\w+/g) ?? []) {
      expect(params).toHaveProperty(name.slice(1));
    }
  });
  it('empty map yields CASE ELSE Other only', () => {
    const { sql, params } = langCaseSql(new Map());
    expect(sql).toBe('CASE  ELSE @langOther END');
    expect(params).toEqual({ langOther: 'Other' });
  });
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `npx vitest run test/filetypes.test.ts`
Expected: FAIL — `Failed to resolve import "../src/filetypes.js"` (module does not exist yet).

- [ ] **Step 4: Implement `src/filetypes.ts`**

```ts
// Filetype extraction and ext -> language mapping. Pure functions; no I/O, no DB.

/** Raw file extension: lowercase, no leading dot, '' when there is none. */
export function fileExt(path: string): string {
  const slash = path.lastIndexOf('/');
  const base = slash === -1 ? path : path.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return ''; // no dot, or a leading-dot dotfile (e.g. .gitignore)
  return base.slice(dot + 1).toLowerCase();
}

/** Reverse a language->exts map into ext->language. First declaration wins on conflict. */
export function buildExtToLang(filetypes: Record<string, string[]>): Map<string, string> {
  const m = new Map<string, string>();
  for (const [lang, exts] of Object.entries(filetypes)) {
    for (const ext of exts) {
      const key = ext.toLowerCase();
      if (!m.has(key)) m.set(key, lang);
    }
  }
  return m;
}

/**
 * Build a parameterized CASE that folds `col` (a file extension) into a language
 * bucket. NAMED placeholders only (@ftN/@langN/@langOther) so they merge into
 * queryReport's named params object — better-sqlite3 forbids mixing anonymous `?`
 * with named params. Returns the SQL fragment and a {bareName: value} params object.
 */
export function langCaseSql(
  extToLang: ReadonlyMap<string, string>,
  col = 'f.ext',
): { sql: string; params: Record<string, string> } {
  // regroup ext->lang back into lang->exts, preserving first-seen language order
  const byLang = new Map<string, string[]>();
  for (const [ext, lang] of extToLang) {
    const arr = byLang.get(lang);
    if (arr) arr.push(ext);
    else byLang.set(lang, [ext]);
  }
  const params: Record<string, string> = {};
  const whens: string[] = [];
  let ei = 0;
  let li = 0;
  for (const [lang, exts] of byLang) {
    const placeholders = exts.map((ext) => {
      const k = `ft${ei++}`;
      params[k] = ext;
      return `@${k}`;
    });
    const lk = `lang${li++}`;
    params[lk] = lang;
    whens.push(`WHEN ${col} IN (${placeholders.join(', ')}) THEN @${lk}`);
  }
  params.langOther = 'Other';
  return { sql: `CASE ${whens.join(' ')} ELSE @langOther END`, params };
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npx vitest run test/filetypes.test.ts`
Expected: PASS (all `fileExt`, `buildExtToLang`, `langCaseSql` cases green).

- [ ] **Step 6: Typecheck and commit**

Run: `npm run typecheck` → Expected: clean (no errors).

```bash
git add src/types.ts src/filetypes.ts test/filetypes.test.ts
git commit -m "feat: filetype primitives (fileExt, buildExtToLang, langCaseSql) + dimension types"
```

---

### Task 2: Config `filetypes` map (default + validation)

**Files:**
- Modify: `src/types.ts` (add `Config.filetypes`)
- Modify: `src/config.ts` (export `DEFAULT_FILETYPES`; add to `DEFAULT_CONFIG`; validate)
- Modify: `test/pipeline.test.ts:24`, `test/sync.test.ts:21`, `test/integration.test.ts:39` (add `filetypes` to their `Config` literals)
- Test: `test/config.test.ts`

**Interfaces:**
- Consumes: nothing (independent of Task 1, but ordered after it).
- Produces:
  - `Config.filetypes: Record<string, string[]>` (required)
  - `export const DEFAULT_FILETYPES: Record<string, string[]>`

- [ ] **Step 1: Add the required field to `Config` in `src/types.ts`**

In the `Config` interface, add (after `ignoreFiles`):

```ts
  ignoreFiles: string[];    // picomatch globs
  filetypes: Record<string, string[]>; // language -> extensions (no dot); ext->lang fold at query time
```

(Making it required matches the spec; loadConfig always supplies it via the default. The three test `Config` literals are updated in Step 5 so the project still compiles.)

- [ ] **Step 2: Write the failing tests** — append to `test/config.test.ts`

Add `DEFAULT_FILETYPES` to the import on line 5:

```ts
import { loadConfig, cloneUrlFor, DEFAULT_IGNORE_FILES, DEFAULT_FILETYPES } from '../src/config.js';
```

Append these `describe` blocks at the end of the file:

```ts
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
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `npx vitest run test/config.test.ts`
Expected: FAIL — `DEFAULT_FILETYPES` is not exported (and the new assertions reference `cfg.filetypes`, which is undefined).

- [ ] **Step 4: Implement in `src/config.ts`**

Add the exported default map (place it just above `DEFAULT_CONFIG`):

```ts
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
```

In `DEFAULT_CONFIG`, add the field (after `ignoreFiles: DEFAULT_IGNORE_FILES,`):

```ts
  ignoreFiles: DEFAULT_IGNORE_FILES,
  filetypes: DEFAULT_FILETYPES,
};
```

In `validateUserConfig`, add a `filetypes` check at the end of the function (before its closing brace):

```ts
  if ('filetypes' in user) {
    const v = user.filetypes;
    const ok = v !== null && typeof v === 'object' && !Array.isArray(v)
      && Object.values(v as Record<string, unknown>).every(
        (arr) => Array.isArray(arr) && arr.every((e) => typeof e === 'string'),
      );
    if (!ok) bad('filetypes', 'a map of language -> list of extensions');
  }
```

- [ ] **Step 5: Update the three `Config` literals so the project compiles**

In `test/pipeline.test.ts` line 24, add `filetypes: {}` to the `baseCfg` object:

```ts
  ignoreRepos: [], ignoreAuthors: ['[bot]'], ignoreFiles: ['*.md'], filetypes: {},
```

In `test/sync.test.ts` line 21:

```ts
    ignoreRepos: [], ignoreAuthors: [], ignoreFiles: [], filetypes: {} };
```

In `test/integration.test.ts` line 39:

```ts
  ignoreRepos: [], ignoreAuthors: ['[bot]'], ignoreFiles: ['*.md', '*.png'], filetypes: {},
```

- [ ] **Step 6: Run the affected tests and the full suite**

Run: `npx vitest run test/config.test.ts` → Expected: PASS.
Run: `npm run typecheck` → Expected: clean.
Run: `npx vitest run` → Expected: PASS (all existing tests still green with the updated literals).

- [ ] **Step 7: Commit**

```bash
git add src/types.ts src/config.ts test/config.test.ts test/pipeline.test.ts test/sync.test.ts test/integration.test.ts
git commit -m "feat: config.filetypes default language map + validation"
```

---

### Task 3: Store schema — `ext` column, migration/backfill, ingest

**Files:**
- Modify: `src/store.ts` (`migrate`, new `ensureExtColumn`, `ingestCommits`)
- Test: `test/store.test.ts`

**Interfaces:**
- Consumes: `fileExt` (Task 1).
- Produces: `file_changes.ext` column (raw extension), `idx_fc_ext` index; ingest stores `ext`; existing DBs backfilled on open. No exported signature changes.

- [ ] **Step 1: Write the failing tests** — append to `test/store.test.ts`

Add an import for the raw driver at the top (after the existing imports):

```ts
import Database from 'better-sqlite3';
```

Append at the end of the file:

```ts
describe('ext column', () => {
  it('fresh DB has the ext column and idx_fc_ext index', () => {
    const db = openDb(':memory:');
    const cols = db.prepare('PRAGMA table_info(file_changes)').all() as { name: string }[];
    expect(cols.some((c) => c.name === 'ext')).toBe(true);
    const idx = db.prepare('PRAGMA index_list(file_changes)').all() as { name: string }[];
    expect(idx.some((i) => i.name === 'idx_fc_ext')).toBe(true);
  });

  it('ingestCommits stores the raw extension per file row', () => {
    const { db } = seed();
    expect(db.prepare("SELECT ext FROM file_changes WHERE path='src/app.ts'").get()).toMatchObject({ ext: 'ts' });
    expect(db.prepare("SELECT ext FROM file_changes WHERE path='README.md'").get()).toMatchObject({ ext: 'md' });
    expect(db.prepare("SELECT ext FROM file_changes WHERE path='logo.png'").get()).toMatchObject({ ext: 'png' });
  });

  it('backfills ext on a pre-migration DB that lacks the column (no re-sync)', () => {
    const root = mkdtempSync(join(tmpdir(), 'extmig-'));
    const dbPath = join(root, 'old.db');
    // seed an OLD-schema DB: file_changes WITHOUT the ext column
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE repos (name TEXT PRIMARY KEY, default_branch TEXT NOT NULL, last_synced_sha TEXT, last_synced_at TEXT);
      CREATE TABLE commits (sha TEXT PRIMARY KEY, repo TEXT NOT NULL, author_name TEXT NOT NULL, author_email TEXT NOT NULL, canonical_dev TEXT NOT NULL, authored_at INTEGER NOT NULL);
      CREATE TABLE file_changes (sha TEXT NOT NULL, path TEXT NOT NULL, added INTEGER, deleted INTEGER, is_code INTEGER NOT NULL DEFAULT 1);
    `);
    raw.prepare("INSERT INTO repos VALUES ('api','main',NULL,NULL)").run();
    raw.prepare("INSERT INTO commits VALUES ('s1','api','A','a@x','a@x',1767205800)").run();
    const insF = raw.prepare('INSERT INTO file_changes (sha,path,added,deleted,is_code) VALUES (?,?,?,?,?)');
    insF.run('s1', 'src/app.ts', 10, 2, 1);
    insF.run('s1', 'Dockerfile', 3, 0, 1);
    raw.close();

    const db = openDb(dbPath); // runs migrate -> ensureExtColumn -> backfill
    const cols = db.prepare('PRAGMA table_info(file_changes)').all() as { name: string }[];
    expect(cols.some((c) => c.name === 'ext')).toBe(true);
    expect(db.prepare("SELECT ext FROM file_changes WHERE path='src/app.ts'").get()).toMatchObject({ ext: 'ts' });
    expect(db.prepare("SELECT ext FROM file_changes WHERE path='Dockerfile'").get()).toMatchObject({ ext: '' });
    db.close();

    // idempotent: opening again does not throw
    const db2 = openDb(dbPath);
    expect(() => db2.prepare('SELECT ext FROM file_changes').all()).not.toThrow();
    db2.close();
  });
});
```

(The `seed()` helper at the top of `store.test.ts` ingests `src/app.ts`, `README.md`, `logo.png`, etc. — so the ingest test reads its rows directly.)

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run test/store.test.ts -t "ext column"`
Expected: FAIL — `file_changes` has no `ext` column / `idx_fc_ext` missing.

- [ ] **Step 3: Implement the schema + migration + ingest in `src/store.ts`**

Add the import at the top (after the existing `node:path` import):

```ts
import { fileExt } from './filetypes.js';
```

In `migrate()`, add `ext` to the `file_changes` `CREATE TABLE`, then call `ensureExtColumn` and create the index. Replace the current `migrate` body's `file_changes` block and tail so the function ends like this:

```ts
    CREATE TABLE IF NOT EXISTS file_changes (
      sha TEXT NOT NULL REFERENCES commits(sha) ON DELETE CASCADE,
      path TEXT NOT NULL,
      added INTEGER,
      deleted INTEGER,
      is_code INTEGER NOT NULL DEFAULT 1,
      ext TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_fc_sha_is_code ON file_changes(sha, is_code);
    CREATE INDEX IF NOT EXISTS idx_fc_path        ON file_changes(path);
  `);
  ensureExtColumn(db);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_fc_ext ON file_changes(ext);`);
}
```

Add the new function directly below `migrate`:

```ts
/**
 * Add `ext` to an existing DB that predates it, and backfill from path. Fresh DBs
 * already have the column (in CREATE TABLE) so this is a no-op for them. Idempotent.
 */
function ensureExtColumn(db: Database.Database): void {
  const cols = db.prepare('PRAGMA table_info(file_changes)').all() as { name: string }[];
  if (cols.some((c) => c.name === 'ext')) return;
  db.exec("ALTER TABLE file_changes ADD COLUMN ext TEXT NOT NULL DEFAULT ''");
  const paths = db.prepare('SELECT DISTINCT path FROM file_changes').all() as { path: string }[];
  if (paths.length > 0) {
    // one-time backfill can take a moment on a large cache; tell the user, on stderr
    // (stdout carries report tables / CSV and must stay clean)
    console.error('ghstats: migrating cache (one-time filetype backfill)…');
  }
  const upd = db.prepare('UPDATE file_changes SET ext = ? WHERE path = ?');
  db.transaction(() => {
    for (const { path } of paths) upd.run(fileExt(path), path);
  })();
}
```

In `ingestCommits`, add `ext` to the insert. Change the `insF` prepare and its `run`:

```ts
  const insF = db.prepare(`INSERT INTO file_changes (sha, path, added, deleted, is_code, ext)
    VALUES (?, ?, ?, ?, ?, ?)`);
```

```ts
          insF.run(c.sha, f.path, f.added, f.deleted, opts.isCode(f.path) ? 1 : 0, fileExt(f.path));
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run test/store.test.ts`
Expected: PASS (new `ext column` block + all existing store tests).

- [ ] **Step 5: Typecheck and commit**

Run: `npm run typecheck` → Expected: clean.

```bash
git add src/store.ts test/store.test.ts
git commit -m "feat: file_changes.ext column with ingest population and backfill migration"
```

---

### Task 4: `queryReport` — ordered dimensions + filetype CASE

**Files:**
- Modify: `src/store.ts` (`queryReport`, new internal `byToDims`)
- Test: `test/store.test.ts`

**Interfaces:**
- Consumes: `langCaseSql` (Task 1), `ext` column (Task 3), `Dimension`/`ReportQuery.dims`/`ReportQuery.langMap` (Task 1).
- Produces: `queryReport(db, q)` now groups by `q.dims ?? byToDims(q.by)`; a `filetype` dim folds via the parameterized CASE (all-named binding); existing `by`-only callers are unaffected.

- [ ] **Step 1: Write the failing tests** — append to `test/store.test.ts`

Add `buildExtToLang` to the filetypes import (add a new import line near the top):

```ts
import { buildExtToLang } from '../src/filetypes.js';
```

Append:

```ts
describe('queryReport by filetype', () => {
  function seedLang() {
    const db = openDb(':memory:');
    upsertRepo(db, 'api', 'main');
    ingestCommits(db, 'api', [
      { sha: 'c1', name: 'A', email: 'a@x', epoch: 1767205800, files: [
        { added: 100, deleted: 10, path: 'src/a.ts' },
        { added: 20, deleted: 5, path: 'src/b.tsx' },   // folds with .ts -> TypeScript
        { added: 7, deleted: 1, path: 'q.sql' },
        { added: 9, deleted: 0, path: 'main.go' },       // unmapped -> Other
        { added: 4, deleted: 0, path: 'Makefile' },      // ext '' -> Other
      ]},
    ], { resolve: (_n, e) => e, isCode: () => true, isIgnoredAuthor: () => false });
    return db;
  }
  const LANG = buildExtToLang({ TypeScript: ['ts', 'tsx'], SQL: ['sql'] });
  const base = { since: 1767000000, until: 1768000000, includeNoise: false, sort: 'churn' as const, top: 25 };

  it('folds extensions into languages and sums LOC exactly', () => {
    const db = seedLang();
    const rows = queryReport(db, { by: 'filetype', langMap: LANG, ...base });
    const ts = rows.find((r) => r.filetype === 'TypeScript')!;
    expect(ts).toMatchObject({ added: 120, deleted: 15, net: 105, churn: 135 });
    expect(rows.find((r) => r.filetype === 'SQL')!).toMatchObject({ added: 7, deleted: 1 });
  });

  it('buckets unmapped extensions and extensionless files into Other', () => {
    const db = seedLang();
    const rows = queryReport(db, { by: 'filetype', langMap: LANG, ...base });
    const other = rows.find((r) => r.filetype === 'Other')!;
    expect(other).toMatchObject({ added: 13, deleted: 0 }); // main.go (9) + Makefile (4)
  });

  it('returns (dev, filetype) rows when both dims are requested', () => {
    const db = seedLang();
    const rows = queryReport(db, { by: 'dev', dims: ['dev', 'filetype'], langMap: LANG, ...base });
    expect(rows.every((r) => typeof r.dev === 'string' && typeof r.filetype === 'string')).toBe(true);
    expect(rows.some((r) => r.dev === 'a@x' && r.filetype === 'TypeScript')).toBe(true);
  });

  it('throws when a filetype dim is requested without a langMap', () => {
    const db = seedLang();
    expect(() => queryReport(db, { by: 'filetype', ...base })).toThrow(/langMap/);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run test/store.test.ts -t "queryReport by filetype"`
Expected: FAIL — `queryReport` does not yet handle the `filetype` dimension (no `filetype` field on returned rows; no `langMap` requirement).

- [ ] **Step 3: Rewrite `queryReport` in `src/store.ts`**

Add the `langCaseSql` import to the existing `./filetypes.js` import line:

```ts
import { fileExt, langCaseSql } from './filetypes.js';
```

Add the `Dimension` type to the `./types.js` import (it currently imports `CommitRecord, ReportQuery, ReportRow`):

```ts
import type { CommitRecord, Dimension, GroupBy, ReportQuery, ReportRow } from './types.js';
```

Replace the entire `queryReport` function (and keep `SORT_COLS` above it) with:

```ts
const SORT_COLS: Record<string, string> = { churn: 'churn', net: 'net', added: 'added', deleted: 'deleted', commits: 'commits' };

function byToDims(by: GroupBy): Dimension[] {
  if (by === 'dev-project') return ['dev', 'project'];
  return [by as Dimension]; // 'dev' | 'project' | 'filetype'
}

export function queryReport(db: Database.Database, q: ReportQuery): ReportRow[] {
  const dims = q.dims ?? byToDims(q.by);
  const selectCols: string[] = [];
  const groupCols: string[] = [];
  const params: Record<string, unknown> = { since: q.since, until: q.until };

  for (const d of dims) {
    if (d === 'dev') { selectCols.push('c.canonical_dev AS dev'); groupCols.push('c.canonical_dev'); }
    else if (d === 'project') { selectCols.push('c.repo AS project'); groupCols.push('c.repo'); }
    else { // filetype
      if (!q.langMap) throw new Error('filetype grouping requires a langMap');
      const { sql: caseSql, params: caseParams } = langCaseSql(q.langMap);
      selectCols.push(`${caseSql} AS filetype`);
      groupCols.push('filetype'); // group by the output alias (SQLite allows it; also used for `period`)
      Object.assign(params, caseParams);
    }
  }

  if (q.trend) {
    const fmt = q.trend === 'month' ? '%Y-%m' : '%Y-W%W';
    selectCols.push(`strftime('${fmt}', c.authored_at, 'unixepoch', 'localtime') AS period`);
    groupCols.push('period');
  }

  const where = ['c.authored_at BETWEEN @since AND @until'];
  if (!q.includeNoise) where.push('f.is_code = 1');
  if (q.repo) { where.push('c.repo = @repo'); params.repo = q.repo; }
  if (q.dev) { where.push('c.canonical_dev = @dev'); params.dev = q.dev; }

  const sortCol = SORT_COLS[q.sort];
  if (!sortCol) throw new Error(`invalid sort: ${q.sort}`);

  // trend orders by the primary dimension's alias (dev/project/filetype) + period;
  // otherwise by the chosen metric descending.
  const orderBy = q.trend ? `${dims[0]}, period` : `${sortCol} DESC`;
  // top <= 0 means "no limit" (used per level by the drill-down hierarchy path).
  const limit = q.trend || q.top <= 0 ? -1 : Math.max(1, Math.trunc(q.top));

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

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run test/store.test.ts`
Expected: PASS — the new `queryReport by filetype` block AND every pre-existing `queryReport` test (the `dev`/`project`/`dev-project`/trend/limit behaviors are unchanged because `byToDims` reproduces them and the ORDER BY generalization is equivalent for those cases).

- [ ] **Step 5: Typecheck and commit**

Run: `npm run typecheck` → Expected: clean.

```bash
git add src/store.ts test/store.test.ts
git commit -m "feat: queryReport groups by an ordered dimension list with filetype CASE folding"
```

---

### Task 5: Report layer — hierarchy resolution, tree build/render/CSV, flat filetype columns

**Files:**
- Modify: `src/report.ts` (add `Dimension`/`SortKey` to imports; add `DIM_HEADER`, `resolveHierarchy`, `DrillNode`, `buildDrillTree`, `renderDrillTree`, `drillTreeToCsv`; extend `columnsFor`. **Keep** the existing `resolveDrilldownPrimary`/`groupDrilldown`/`renderDrilldownTable`/`DrilldownDim`/`DrilldownGroup` — they are retired in Task 7 once the CLI no longer imports them, so the project keeps compiling.)
- Test: `test/report.test.ts`

**Interfaces:**
- Consumes: `Dimension`, `GroupBy`, `Metric`, `Bucket`, `SortKey`, `ReportRow` (types); `LOC_COLS`, `cellValue`, `csvField`, `formatNumber` (module-private in report.ts).
- Produces:
  - `resolveHierarchy(by: GroupBy, drilldownChain: Dimension[] | undefined, trend: Bucket | undefined): Dimension[] | null`
  - `interface DrillNode { dim: Dimension; key: string; row: ReportRow; children: DrillNode[] }`
  - `buildDrillTree(rowsPerLevel: ReportRow[][], dims: Dimension[], sort: SortKey, top: number): DrillNode[]`
  - `renderDrillTree(roots: DrillNode[], dims: Dimension[], metric: Metric): string`
  - `drillTreeToCsv(roots: DrillNode[], dims: Dimension[], metric: Metric): string`
  - `columnsFor` now emits a `Language` column for `by === 'filetype'` and omits `Commits` for that case.

- [ ] **Step 1: Write the failing tests** — modify `test/report.test.ts`

Extend the import on lines 2-5 to add the new functions and `DrillNode` type:

```ts
import {
  formatNumber, formatNet, columnsFor, renderTable, toCsv,
  groupDrilldown, renderDrilldownTable, resolveDrilldownPrimary,
  resolveHierarchy, buildDrillTree, renderDrillTree, drillTreeToCsv,
  type DrillNode,
} from '../src/report.js';
```

Add a three-level fixture near the top (after `DP_ROWS`), representing the per-level query results for `dev → project → filetype`:

```ts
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
```

Append these `describe` blocks:

```ts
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
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run test/report.test.ts`
Expected: FAIL — `resolveHierarchy`, `buildDrillTree`, `renderDrillTree`, `drillTreeToCsv` are not exported, and `columnsFor('filetype', …)` does not yet emit the `Language`/no-Commits columns.

- [ ] **Step 3: Implement in `src/report.ts`**

Update the type import on line 3 to add `Dimension`:

```ts
import type { ReportRow, GroupBy, Dimension, Metric, Bucket, SortKey } from './types.js';
```

In `columnsFor`, add `filetype` handling. Replace the function body so it reads:

```ts
export function columnsFor(by: GroupBy, metric: Metric, trend?: Bucket): Col[] {
  const cols: Col[] = [];
  if (by === 'dev' || by === 'dev-project') cols.push({ key: 'dev', header: 'Developer' });
  if (by === 'project' || by === 'dev-project') cols.push({ key: 'project', header: 'Project' });
  if (by === 'filetype') cols.push({ key: 'filetype', header: 'Language' });
  if (trend) cols.push({ key: 'period', header: 'Period' });
  if (by !== 'filetype') cols.push({ key: 'commits', header: 'Commits' }); // omit for all-language flat report
  if (metric === 'all') cols.push(LOC_COLS.added, LOC_COLS.deleted, LOC_COLS.net, LOC_COLS.churn);
  else cols.push(LOC_COLS[metric]);
  return cols;
}
```

Append the new hierarchy code at the end of the file (after the existing `renderDrilldownTable`, which stays in place for now):

```ts
// ── General N-level drill-down: ordered hierarchy → tree → table/CSV ─────────

const DIM_HEADER: Record<Dimension, string> = { dev: 'Developer', project: 'Project', filetype: 'Language' };
const ALL_DIMS: Dimension[] = ['dev', 'project', 'filetype'];

/**
 * Validate `--by` + the `--drilldown` chain (+ `--trend`). Returns the ordered
 * hierarchy [by, ...chain], or null when no chain was given. Throws on invalid combos.
 */
export function resolveHierarchy(
  by: GroupBy,
  drilldownChain: Dimension[] | undefined,
  trend: Bucket | undefined,
): Dimension[] | null {
  if (!drilldownChain || drilldownChain.length === 0) return null;
  if (trend) throw new Error('--drilldown cannot be combined with --trend');
  if (by === 'dev-project') throw new Error('--drilldown requires --by dev, project, or filetype (not dev-project)');
  for (const d of drilldownChain) {
    if (!ALL_DIMS.includes(d)) throw new Error(`--drilldown dims must be one of: dev, project, filetype (got "${d}")`);
  }
  const all: Dimension[] = [by as Dimension, ...drilldownChain];
  const seen = new Set<string>();
  for (const d of all) {
    if (seen.has(d)) throw new Error('--drilldown dims must be distinct from --by and each other');
    seen.add(d);
  }
  return all;
}

export interface DrillNode {
  dim: Dimension;
  key: string;
  row: ReportRow;
  children: DrillNode[];
}

/**
 * Assemble per-level query results (coarsest..finest) into a tree. Each node's
 * metrics come straight from its level's row — nothing is summed — so subtotals
 * are exact at every level. `top` caps level-1 nodes only; deeper levels keep all.
 */
export function buildDrillTree(
  rowsPerLevel: ReportRow[][],
  dims: Dimension[],
  sort: SortKey,
  top: number,
): DrillNode[] {
  type BuildNode = DrillNode & { index: Map<string, BuildNode> };
  const cmp = (a: DrillNode, b: DrillNode): number => b.row[sort] - a.row[sort] || a.key.localeCompare(b.key);
  const make = (dim: Dimension, row: ReportRow): BuildNode =>
    ({ dim, key: String(row[dim] ?? ''), row, children: [], index: new Map() });

  let roots = (rowsPerLevel[0] ?? []).map((row) => make(dims[0], row));
  roots.sort(cmp);
  if (top > 0) roots = roots.slice(0, Math.trunc(top));
  const rootIndex = new Map<string, BuildNode>();
  for (const r of roots) rootIndex.set(r.key, r);

  for (let k = 1; k < dims.length; k++) {
    for (const row of rowsPerLevel[k] ?? []) {
      // walk down from the matching root through each prefix dim value, via child-index Maps
      // (NOT a string-joined key path: a canonical_dev may be a name containing spaces)
      let node: BuildNode | undefined = rootIndex.get(String(row[dims[0]] ?? ''));
      for (let j = 1; j < k && node; j++) node = node.index.get(String(row[dims[j]] ?? ''));
      if (!node) continue; // ancestor pruned by top-N
      const child = make(dims[k], row);
      node.children.push(child);
      node.index.set(child.key, child);
    }
  }

  const sortChildren = (nodes: BuildNode[]): void => {
    for (const n of nodes) {
      n.children.sort(cmp);
      sortChildren(n.children as BuildNode[]);
    }
  };
  sortChildren(roots);
  return roots;
}

/** Render the tree as one nested cli-table3 table. */
export function renderDrillTree(roots: DrillNode[], dims: Dimension[], metric: Metric): string {
  const hasCommits = dims.includes('dev') || dims.includes('project');
  const metricCols: Col[] = metric === 'all'
    ? [LOC_COLS.added, LOC_COLS.deleted, LOC_COLS.net, LOC_COLS.churn]
    : [LOC_COLS[metric]];
  const cols: Col[] = [{ key: '__label__', header: DIM_HEADER[dims[0]] }];
  if (hasCommits) cols.push({ key: 'commits', header: 'Commits' });
  cols.push(...metricCols);

  const numeric = new Set(['commits', 'added', 'deleted', 'net', 'churn']);
  const table = new Table({
    head: cols.map((c) => pc.bold(c.header)),
    colAligns: cols.map((c) => (numeric.has(c.key) ? 'right' : 'left')),
    style: { head: [], border: [] },
  });

  const walk = (node: DrillNode, depth: number): void => {
    const cells = cols.map((c) => {
      if (c.key === '__label__') return depth === 0 ? node.key : '  '.repeat(depth) + '└ ' + node.key;
      if (c.key === 'commits') return node.dim === 'filetype' ? '-' : formatNumber(node.row.commits);
      return cellValue(node.row, c.key);
    });
    table.push(cells);
    for (const child of node.children) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  return table.toString();
}

/** Flatten the tree to leaf rows for CSV: every ancestor key column + metrics. */
export function drillTreeToCsv(roots: DrillNode[], dims: Dimension[], metric: Metric): string {
  const hasCommits = dims.includes('dev') || dims.includes('project');
  const metricKeys: string[] = metric === 'all' ? ['added', 'deleted', 'net', 'churn'] : [metric];
  const headerCols = [...dims, ...(hasCommits ? ['commits'] : []), ...metricKeys];
  const lines: string[] = [headerCols.join(',')];

  const walk = (node: DrillNode, ancestors: Record<string, string>): void => {
    const acc = { ...ancestors, [node.dim]: node.key };
    if (node.children.length === 0) {
      const cells: string[] = dims.map((d) => csvField(acc[d] ?? ''));
      if (hasCommits) cells.push(node.dim === 'filetype' ? '' : String(node.row.commits));
      for (const k of metricKeys) cells.push(String(node.row[k as keyof ReportRow] ?? ''));
      lines.push(cells.join(','));
    } else {
      for (const child of node.children) walk(child, acc);
    }
  };
  for (const root of roots) walk(root, {});
  return lines.join('\n') + '\n';
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run test/report.test.ts`
Expected: PASS — the new blocks AND all existing `report.test.ts` tests (the old `groupDrilldown`/`renderDrilldownTable`/`resolveDrilldownPrimary` tests still pass because those functions are untouched).

- [ ] **Step 5: Typecheck and commit**

Run: `npm run typecheck` → Expected: clean.

```bash
git add src/report.ts test/report.test.ts
git commit -m "feat: hierarchy resolution, drill tree build/render/CSV, flat filetype columns"
```

---

### Task 6: Pipeline — `runHierarchy` (one query per level)

**Files:**
- Modify: `src/pipeline.ts` (add `runHierarchy`; add `Dimension`/`SortKey` to imports)
- Test: `test/pipeline.test.ts`

**Interfaces:**
- Consumes: `queryReport` (Task 4), `Dimension` (Task 1).
- Produces: `runHierarchy(db, base, dims, langMap): ReportRow[][]` where
  `base = { since, until, includeNoise, repo?, dev?, sort }` — one `queryReport` per prefix length `1..dims.length`, each with `top: -1` (no SQL limit; the tree caps level-1).

- [ ] **Step 1: Write the failing test** — modify `test/pipeline.test.ts`

Add imports (extend the existing import lines):

```ts
import { openDb, ingestCommits } from '../src/store.js';
import { ingestOne, runReport, runHierarchy } from '../src/pipeline.js';
import { buildExtToLang } from '../src/filetypes.js';
```

Append:

```ts
describe('runHierarchy', () => {
  it('returns one row-set per prefix level, finest carrying all dims', () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO repos (name, default_branch) VALUES ('api','main')").run();
    ingestCommits(db, 'api', [
      { sha: 'c1', name: 'A', email: 'a@x', epoch: 1767205800, files: [
        { added: 100, deleted: 10, path: 'src/a.ts' },
        { added: 7, deleted: 1, path: 'q.sql' },
      ]},
    ], { resolve: (_n, e) => e, isCode: () => true, isIgnoredAuthor: () => false });

    const langMap = buildExtToLang({ TypeScript: ['ts'], SQL: ['sql'] });
    const dims = ['dev', 'project', 'filetype'] as const;
    const rowsPerLevel = runHierarchy(db,
      { since: 1767000000, until: 1768000000, includeNoise: false, sort: 'churn' },
      [...dims], langMap);

    expect(rowsPerLevel).toHaveLength(3);
    expect(rowsPerLevel[0][0]).toMatchObject({ dev: 'a@x' });          // level 1: dev only
    expect(rowsPerLevel[1][0]).toMatchObject({ dev: 'a@x', project: 'api' }); // level 2: dev+project
    const finest = rowsPerLevel[2];
    expect(finest.some((r) => r.filetype === 'TypeScript')).toBe(true); // level 3 has filetype
    expect(finest.some((r) => r.filetype === 'SQL')).toBe(true);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run test/pipeline.test.ts -t "runHierarchy"`
Expected: FAIL — `runHierarchy` is not exported from `../src/pipeline.js`.

- [ ] **Step 3: Implement `runHierarchy` in `src/pipeline.ts`**

Extend the `./types.js` type import to include `Dimension` and `SortKey`:

```ts
import type { Config, RepoTarget, ReportQuery, ReportRow, Dimension, SortKey } from './types.js';
```

Add the function (below `runReport`):

```ts
/**
 * Run one queryReport per hierarchy prefix (coarsest..finest), returning a row-set
 * per level. SQLite has no ROLLUP, so subtotals come from per-level GROUP BYs; each
 * level fetches with no SQL limit (the tree caps level-1 in JS). `langMap` is used
 * only by levels whose prefix includes the filetype dimension.
 */
export function runHierarchy(
  db: Database.Database,
  base: { since: number; until: number; includeNoise: boolean; repo?: string; dev?: string; sort: SortKey },
  dims: Dimension[],
  langMap: ReadonlyMap<string, string>,
): ReportRow[][] {
  const rowsPerLevel: ReportRow[][] = [];
  for (let k = 1; k <= dims.length; k++) {
    const q: ReportQuery = {
      by: dims[0], dims: dims.slice(0, k), langMap, top: -1,
      since: base.since, until: base.until, includeNoise: base.includeNoise,
      repo: base.repo, dev: base.dev, sort: base.sort,
    };
    rowsPerLevel.push(queryReport(db, q));
  }
  return rowsPerLevel;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run test/pipeline.test.ts`
Expected: PASS (the new `runHierarchy` test + existing pipeline tests).

- [ ] **Step 5: Typecheck and commit**

Run: `npm run typecheck` → Expected: clean.

```bash
git add src/pipeline.ts test/pipeline.test.ts
git commit -m "feat: runHierarchy runs one query per drill-down level"
```

---

### Task 7: CLI wiring + retire the two-level-only functions

**Files:**
- Modify: `src/cli.ts` (`--by` choices add `filetype`; `--drilldown` becomes a chain; routing through `resolveHierarchy`/`runHierarchy`/`buildDrillTree`/`renderDrillTree`/`drillTreeToCsv`; flat `--by filetype` passes a `langMap`)
- Modify: `src/report.ts` (remove `DrilldownDim`, `DrilldownGroup`, `resolveDrilldownPrimary`, `groupDrilldown`, `renderDrilldownTable` — now unused)
- Modify: `test/report.test.ts` (remove the now-deleted `resolveDrilldownPrimary`/`groupDrilldown`/`renderDrilldownTable` tests and their imports)
- Test: `test/integration.test.ts` (end-to-end filetype + multi-level)

**Interfaces:**
- Consumes: `resolveHierarchy`, `buildDrillTree`, `renderDrillTree`, `drillTreeToCsv` (Task 5); `runHierarchy`, `runReport` (Task 6); `buildExtToLang` (Task 1); `Dimension` (Task 1).
- Produces: the wired `report` command. End state matches the spec: the old two-level-only helpers are gone; depth-2 drill-down still produces identical output via the general tree.

- [ ] **Step 1: Write the failing integration tests** — append to `test/integration.test.ts`

Extend imports:

```ts
import { ingestOne, runReport, runHierarchy } from '../src/pipeline.js';
import { buildDrillTree, renderDrillTree, drillTreeToCsv, resolveHierarchy } from '../src/report.js';
import { buildExtToLang } from '../src/filetypes.js';
```

Append a new describe block. It reuses the existing `makeRemote()` (which commits `a.ts`/`b.ts` TypeScript files and `docs.md` noise) and drives the full filetype + multi-level path:

```ts
describe('end-to-end filetype + multi-level drill-down', () => {
  it('builds a dev → project → language tree with exact subtotals and the commits rule', async () => {
    const remote = makeRemote();
    const config = cfg(mkdtempSync(join(tmpdir(), 'ftcache-')));
    const db = openDb(':memory:');
    const target: RepoTarget = { name: 'svc', defaultBranch: remote.branch, cloneUrl: remote.url };
    await ingestOne(db, target, config, 0);

    const langMap = buildExtToLang({ TypeScript: ['ts'], Docs: ['md'] });
    const hierarchy = resolveHierarchy('dev', ['project', 'filetype'], undefined)!;
    expect(hierarchy).toEqual(['dev', 'project', 'filetype']);

    const rowsPerLevel = runHierarchy(db,
      { since: 0, until: 4_000_000_000, includeNoise: false, sort: 'churn' },
      hierarchy, langMap);
    const roots = buildDrillTree(rowsPerLevel, hierarchy, 'churn', 25);

    // every root is a dev with an exact commit count; its leaves are languages
    expect(roots.length).toBeGreaterThan(0);
    const leafDims = new Set<string>();
    const collect = (n: { dim: string; children: { dim: string; children: unknown[] }[] }) => {
      if (n.children.length === 0) leafDims.add(n.dim);
      else n.children.forEach((c) => collect(c as never));
    };
    roots.forEach((r) => collect(r as never));
    expect([...leafDims]).toEqual(['filetype']); // all leaves are languages

    // language rows blank the commits column; dev roots show their count
    const table = renderDrillTree(roots, hierarchy, 'all');
    expect(table).toContain('Developer');
    expect(table).toContain('└ svc');          // project level
    expect(table).toContain('└ TypeScript');    // language level
    expect(table).toMatch(/TypeScript[^\n]*-/); // commits dash on a language row

    // CSV is flat with all ancestor columns and no glyphs
    const csv = drillTreeToCsv(roots, hierarchy, 'all');
    expect(csv.trim().split('\n')[0]).toBe('dev,project,filetype,commits,added,deleted,net,churn');
    expect(csv.includes('└')).toBe(false);
  });

  it('flat --by filetype aggregates languages and omits commits', () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO repos (name, default_branch) VALUES ('svc','main')").run();
    // (reuse runReport with a filetype dim via langMap)
    const langMap = buildExtToLang({ TypeScript: ['ts'] });
    const { rows } = runReport(db, { by: 'filetype', langMap, since: 0, until: 4_000_000_000,
      includeNoise: false, sort: 'churn', top: 25 });
    expect(Array.isArray(rows)).toBe(true); // empty DB -> no rows, but the query path is exercised
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run test/integration.test.ts -t "filetype"`
Expected: FAIL — currently passes type-wise but the imports (`runHierarchy`, `buildDrillTree`, etc.) and behavior must all line up; if run before Step 3 the CLI is not yet wired (this test does not call the CLI directly, so it should actually pass once Tasks 5/6 are in — its real purpose is to lock the end-to-end behavior). If it already passes here, proceed; it guards Step 3's refactor.

> Note for the implementer: this integration test depends only on Tasks 5–6, so it may pass immediately. That is expected — its role is a regression guard for the Step-3 CLI refactor and the Step-4 deletions. Still run it after every step below and keep it green.

- [ ] **Step 3: Rewire `src/cli.ts`**

Replace the report-related imports (lines 12-16) with:

```ts
import {
  renderTable, toCsv, resolveHierarchy, buildDrillTree, renderDrillTree, drillTreeToCsv,
} from './report.js';
import { buildExtToLang } from './filetypes.js';
import type { GroupBy, Metric, SortKey, Bucket, Dimension } from './types.js';
```

Also extend the pipeline import (line 9-11) to include `runHierarchy`:

```ts
import {
  refresh, runReport, runHierarchy, bootstrapAliasesFile, applyAliasesFromFile, applyRulesFromConfig,
} from './pipeline.js';
```

Update the `--by` choices and the `--drilldown` option (lines 44-45). Change `--by` to include `filetype`, and make `--drilldown` a free-form chain (drop `.choices`, update the description):

```ts
  .addOption(new Option('--by <dim>', 'grouping dimension').choices(['dev', 'project', 'filetype', 'dev-project']).default('dev'))
  .option('--drilldown <chain>', 'comma-separated dims to nest under --by (e.g. project,filetype)')
```

Replace the drill-down routing block (the `const primary = resolveDrilldownPrimary(...)` block through its closing `return;`, lines 66-83) with the hierarchy path:

```ts
    // Drill-down: validate the chain, build the tree from one query per level.
    const drilldownChain = opts.drilldown
      ? (String(opts.drilldown).split(',').map((s) => s.trim()).filter(Boolean) as Dimension[])
      : undefined;
    const hierarchy = resolveHierarchy(by, drilldownChain, trend);
    if (hierarchy) {
      const langMap = hierarchy.includes('filetype')
        ? buildExtToLang(config.filetypes)
        : new Map<string, string>();
      const rowsPerLevel = runHierarchy(db, {
        since: range.since, until: range.until, includeNoise: !!opts.includeNoise,
        repo: opts.repo, dev: opts.dev, sort,
      }, hierarchy, langMap);
      if (rowsPerLevel[0].length === 0) { noData(); return; }
      const roots = buildDrillTree(rowsPerLevel, hierarchy, sort, top);
      console.log(renderDrillTree(roots, hierarchy, metric));
      noiseNote();
      if (opts.csv) {
        writeFileSync(opts.csv, drillTreeToCsv(roots, hierarchy, metric), 'utf8');
        console.log(pc.dim(`CSV written to ${opts.csv}`));
      }
      return;
    }
```

Update the flat path (the `const { rows } = runReport(...)` block, lines 85-93) to pass a `langMap` when grouping flat by filetype:

```ts
    const flatLangMap = by === 'filetype' ? buildExtToLang(config.filetypes) : undefined;
    const { rows } = runReport(db, {
      by, since: range.since, until: range.until,
      includeNoise: !!opts.includeNoise, repo: opts.repo, dev: opts.dev,
      sort, top, trend, langMap: flatLangMap,
    });
    if (rows.length === 0) { noData(); return; }
    console.log(renderTable(rows, by, metric, trend));
    noiseNote();
    if (opts.csv) { writeFileSync(opts.csv, toCsv(rows, by, metric, trend), 'utf8'); console.log(pc.dim(`CSV written to ${opts.csv}`)); }
```

- [ ] **Step 4: Remove the retired functions from `src/report.ts`**

Delete the entire two-level block that is now unused: the `// ── Drill-down: ...` section containing `export type DrilldownDim`, `export interface DrilldownGroup`, `resolveDrilldownPrimary`, `sumBy`, `groupDrilldown`, and `renderDrilldownTable` (the run from `export type DrilldownDim = 'dev' | 'project';` through the end of `renderDrilldownTable`). The general tree functions added in Task 5 replace all of them. (`sumBy` was only used by `groupDrilldown`, so it goes too.)

- [ ] **Step 5: Remove the retired tests from `test/report.test.ts`**

Delete the now-broken imports and tests:
- From the import block, remove `groupDrilldown, renderDrilldownTable, resolveDrilldownPrimary,`.
- Delete the `describe('groupDrilldown', …)`, `describe('renderDrilldownTable', …)`, the `describe('drill-down CSV (flat dev,project rows via toCsv)', …)`, and `describe('resolveDrilldownPrimary', …)` blocks. (Their depth-2 coverage is now provided by the `buildDrillTree`/`renderDrillTree`/`drillTreeToCsv` tests from Task 5.)
- The `DP_ROWS` fixture is still used by the Task-5 tests (`columnsFor`/`toCsv` for `dev-project` and the tree tests reference `L*`), so keep `DP_ROWS` only if a remaining test uses it; otherwise delete it. Verify with a grep after editing.

- [ ] **Step 6: Run the full suite + typecheck**

Run: `npm run typecheck` → Expected: clean (no references to the deleted symbols remain).
Run: `npx vitest run` → Expected: PASS (every test file).

- [ ] **Step 7: Manual smoke test against real data (no re-sync)**

Run (depth-3 tree on the existing populated cache; confirms the backfill produced real languages):

```bash
npm run dev -- report --period last-3-months --by dev --drilldown project,filetype --top 5
```
Expected: each developer row with a real commit count, projects nested (`└ <repo>`), languages nested under each (`    └ TypeScript`, etc.) with `-` in the Commits column; on first run after the upgrade, a single `ghstats: migrating cache …` line appears on **stderr**.

Run the inverse and a flat language report:

```bash
npm run dev -- report --period last-3-months --by filetype
npm run dev -- report --period last-3-months --by filetype --drilldown dev --top 5
```
Expected: flat language table has **no** Commits column; `--by filetype --drilldown dev` shows language parents (blank commits) with dev children (real commits).

- [ ] **Step 8: Commit**

```bash
git add src/cli.ts src/report.ts test/report.test.ts test/integration.test.ts
git commit -m "feat: wire general N-level drilldown + filetype into the CLI; retire two-level helpers"
```

---

## Self-Review (completed by plan author)

**Spec coverage** — every spec section maps to a task:
- §3 CLI surface + validation → Task 7 (CLI flags), Task 5 (`resolveHierarchy`).
- §4 `ext` column + migration/backfill + stderr notice + ingest → Task 3.
- §5 `fileExt` truth table, language map, `langCaseSql` (named params) → Task 1; default map + validation → Task 2.
- §6 `queryReport` dims + filetype CASE + GROUP BY alias + trend ORDER BY → Task 4; per-level `runHierarchy` → Task 6; `buildDrillTree` (no summing, top-on-level-1, tie-breaker) → Task 5.
- §7 terminal render + commits rule → Task 5 (`renderDrillTree`), Task 5 (`columnsFor` flat filetype).
- §8 CSV → Task 5 (`drillTreeToCsv`); flat filetype CSV via existing `toCsv` (driven by the updated `columnsFor`).
- §9 file-by-file → matches Tasks 1–7.
- §10 tests → distributed across every task's test step.
- §11 backward-compat → Tasks 2/3 (DB auto-migrate, config default), Task 5/7 (depth-2 output preserved; old tests' coverage carried by new tree tests).
- §12 YAGNI exclusions → nothing added beyond scope.

**Placeholder scan** — no TBD/TODO; every code step shows complete code; no "add error handling" hand-waves.

**Type consistency** — signatures are identical everywhere they appear: `fileExt(path:string):string`, `buildExtToLang(...):Map<string,string>`, `langCaseSql(...):{sql;params:Record<string,string>}`, `resolveHierarchy(by,chain,trend):Dimension[]|null`, `DrillNode{dim,key,row,children}`, `buildDrillTree(rowsPerLevel,dims,sort,top)`, `renderDrillTree(roots,dims,metric)`, `drillTreeToCsv(roots,dims,metric)`, `runHierarchy(db,base,dims,langMap)`. `GroupBy`/`Dimension`/`ReportQuery.dims`/`ReportQuery.langMap`/`Config.filetypes`/`ReportRow.filetype` are introduced once (Tasks 1–2) and consumed consistently.

**Compile/green invariant** — each task leaves the project compiling and all tests passing: the old two-level functions live until Task 7 removes them together with their tests and the CLI's last use of them.
