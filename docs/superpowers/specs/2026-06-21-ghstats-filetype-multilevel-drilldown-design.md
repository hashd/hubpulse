# ghstats — filetype dimension + general N-level drill-down design

**Goal:** Add **filetype** (bucketed into languages) as a first-class grouping
dimension alongside `dev` and `project`, and generalize `--drilldown` from a
single secondary dimension into an **ordered chain**, so any distinct
combination of the three dimensions can be nested into a hierarchical report up
to three levels deep.

**Status:** Approved (brainstorm 2026-06-21).

**Relationship to prior work:** This **subsumes** the existing two-level
`--drilldown` design (`2026-06-21-ghstats-drilldown-design.md`). The single
`--drilldown <dim>` becomes a length-1 chain, and the existing flat single-/dual
dimension reports are unchanged. The current two-level drill-down output is
preserved **byte-for-byte** as a depth-2 instance of the general tree.

---

## 1. Motivation

`--by dev --drilldown project` answers "where did this developer's lines go."
It cannot answer "**what kind** of code was it" — authored TypeScript vs.
generated JSON vs. SQL migrations. On real org data the LOC totals are dominated
by generated/vendored bulk (e.g. a repo showing 175,495 added / 36 deleted is
clearly not hand-written), so a language breakdown is the signal that separates
authored code from machine output.

Two capabilities deliver this:

1. **filetype as a dimension** — group/aggregate by language bucket.
2. **multi-level drill-down** — nest dimensions, e.g. each dev → their projects →
   the languages within each project, as one tree with subtotals.

---

## 2. Concepts & terminology

- **Dimension** — one of `dev | project | filetype`. Internal type:
  `type Dimension = 'dev' | 'project' | 'filetype'`.
- **Hierarchy** — an ordered, duplicate-free list of dimensions,
  `[by, ...drilldownChain]`, length 1–3. Length 1 → a flat report; length ≥ 2 →
  a nested tree.
- **filetype / language** — a file's extension is mapped to a **language bucket**
  (TypeScript, Python, SQL, Config, …). The dimension is named `filetype` on the
  CLI; its values are language names; its column header is **"Language"**.

### The commit-partitioning asymmetry (the central correctness fact)

`dev` and `project` are **commit-level** attributes: a commit row has exactly one
`canonical_dev` and one `repo`. `filetype` is a **file-level** attribute: a single
commit fans out to many `file_changes` rows of differing extensions.

Consequence:

- **LOC metrics (added/deleted/net/churn) partition perfectly by any dimension,
  including filetype** — every changed line belongs to exactly one file, hence one
  language. Sums are exact and non-overlapping at every level.
- **Commit counts do NOT partition by filetype** — one commit touching `.ts` and
  `.sql` is counted under *both* languages. `COUNT(DISTINCT sha)` per language is
  individually true but **does not sum** to the dev's real commit total.

This drives the **Commits display rule** (§7) and the decision to compute every
node's metrics from its own query rather than summing children (§6).

---

## 3. CLI surface

On the `report` command:

```
--by <dim>            choices: dev | project | filetype | dev-project   (default: dev)
--drilldown <chain>   ordered, comma-separated dims nested under --by
                      e.g.  project          (depth 2)
                            project,filetype  (depth 3)
```

- `--by` gains `filetype`. `--by filetype` is a flat report of language buckets.
- `--drilldown` accepts a **comma-separated ordered list**. The hierarchy is
  `[by, ...chain]`. `--drilldown project` (length-1) reproduces today's behavior.

### Example invocations

```
report --by dev --drilldown project,filetype     # dev → project → language
report --by dev --drilldown filetype              # dev → language
report --by project --drilldown filetype          # project → language
report --by filetype --drilldown dev,project      # language → dev → project
report --by filetype                              # flat: top languages org-wide
```

### Validation (`resolveHierarchy`) — fail fast, clear message, no silent fallback

Given `by`, the parsed `chain` (after `split(',').map(trim).filter(Boolean)`),
and `trend`:

1. **Empty chain** → return `null` (caller takes the flat path; this includes
   flat `--by filetype`).
2. **`--trend` present** → throw `--drilldown cannot be combined with --trend`.
   (A tree plus a time axis is two secondary axes.) Note: flat `--by filetype
   --trend` **is** allowed — only *drill-down chains* conflict with trend.
3. **`by === 'dev-project'`** → throw
   `--drilldown requires --by dev, project, or filetype (not dev-project)`.
4. **Unknown dim in chain** → throw
   `--drilldown dims must be one of: dev, project, filetype (got "<x>")`.
   (Commander `.choices()` cannot validate a comma-list, so this is checked here.)
5. **Duplicate dimension** across `[by, ...chain]` → throw
   `--drilldown dims must be distinct from --by and each other`.
6. Otherwise return the hierarchy `[by, ...chain]: Dimension[]`.

Depth ≤ 3 is implied by distinctness over three dimensions. `--by` keeps its
Commander `.choices(['dev','project','filetype','dev-project'])`.

---

## 4. Data model & migration

### Schema change

Add one column to `file_changes`:

```sql
ext TEXT NOT NULL DEFAULT ''        -- raw extension, lowercased, no leading dot ('' = none)
CREATE INDEX IF NOT EXISTS idx_fc_ext ON file_changes(ext);
```

`ext` is the **raw extension**, not the language. The ext→language mapping is
applied at query time (§5), so changing the language map never requires a
re-tag. `ext` is a pure, stable function of `path` (it never changes for a given
path), so — unlike `is_code`, which depends on configurable ignore rules — it
needs no recompute command.

### Migration (`migrate()` in `store.ts`) — handles fresh AND already-populated DBs

The user already has a populated `.cache/ghstats.db`. Migration must backfill
`ext` for existing rows so the feature works **without a re-sync**.

```
migrate(db):
  db.exec(`CREATE TABLE IF NOT EXISTS … file_changes (
             sha, path, added, deleted, is_code,
             ext TEXT NOT NULL DEFAULT '')`)   # fresh DBs get the column here
  # also the existing idx_fc_sha_is_code, idx_fc_path
  ensureExtColumn(db)                           # old DBs: add column + backfill
  db.exec(`CREATE INDEX IF NOT EXISTS idx_fc_ext ON file_changes(ext)`)  # safe now
```

```
ensureExtColumn(db):
  const cols = db.prepare("PRAGMA table_info(file_changes)").all()
  if cols has no column named 'ext':                       # pre-migration DB
    db.exec("ALTER TABLE file_changes ADD COLUMN ext TEXT NOT NULL DEFAULT ''")
    const paths = db.prepare("SELECT DISTINCT path FROM file_changes").all()
    if paths.length > 0:
      console.error("ghstats: migrating cache (one-time filetype backfill)…")  # stderr
    const upd = db.prepare("UPDATE file_changes SET ext = ? WHERE path = ?")
    db.transaction(() => for {path} of paths: upd.run(fileExt(path), path))()
```

Idempotence: once the column exists (fresh-created or migrated), the
`ensureExtColumn` branch never runs again. `CREATE … IF NOT EXISTS` makes the
rest safe to re-run on every `openDb`. The index is created **after**
`ensureExtColumn`, so it is valid in both the fresh and migrated paths.

**Migration notice (design-review action item):** the backfill iterates every
distinct path and, on a large existing DB (100k+ paths), runs for a noticeable
moment on the first post-upgrade `openDb`. To avoid the CLI appearing hung, emit
a one-time notice **to stderr** — and only when there are rows to backfill
(`paths.length > 0`), so a fresh DB and the unit tests (which use fresh/`:memory:`
DBs where the column is created by `CREATE TABLE`) stay silent. stderr is chosen
deliberately: report tables and `--csv` go to **stdout**, which must never be
polluted by diagnostics.

### Ingest

`ingestCommits` computes `ext = fileExt(f.path)` and stores it on each
`file_changes` insert (alongside the existing `is_code` tagging). The insert
statement gains the `ext` column and bound value.

---

## 5. Filetype extraction & language mapping

New module `src/filetypes.ts` (one cohesive purpose: everything filetype).

### `fileExt(path: string): string`

Rule:
1. `base` = substring after the last `/` (whole string if no `/`).
2. Find the index of the last `.` in `base` whose index is **> 0** (a leading dot
   is not an extension separator, so dotfiles like `.gitignore` yield `''`).
3. If none, return `''`.
4. Otherwise return `base.slice(thatIndex + 1).toLowerCase()`.

Truth table (locks the edge cases):

| path | ext |
|---|---|
| `src/app.ts` | `ts` |
| `foo.test.ts` | `ts` |
| `README.MD` | `md` |
| `archive.tar.gz` | `gz` |
| `.eslintrc.json` | `json` |
| `Dockerfile` | `''` |
| `Makefile` | `''` |
| `.gitignore` | `''` |
| `src/v1.2/app` | `''` |
| `foo.` | `''` |

### Default language map (in `config.ts` `DEFAULT_CONFIG`)

`filetypes: Record<string, string[]>` — language → extensions (no dot, lowercase):

```yaml
filetypes:
  TypeScript:  [ts, tsx, mts, cts]
  JavaScript:  [js, jsx, mjs, cjs]
  Python:      [py, pyi]
  SQL:         [sql]
  Go:          [go]
  Rust:        [rs]
  Java:        [java, kt]
  Shell:       [sh, bash, zsh]
  Config:      [json, yaml, yml, toml, ini, env, conf, properties]
  Web:         [html, htm, css, scss, sass, less, vue, svelte]
  Proto/IDL:   [proto, graphql, gql]
  Docs:        [md, mdx, rst, txt]
```

- A user `ghstats.config.yaml` may override/extend by providing its own
  `filetypes` key (replaces the default map wholesale — same merge semantics as
  other config keys via `{ ...DEFAULT_CONFIG, ...user }`).
- Any extension **not** in the map, and the empty extension `''`, fall into a
  fixed `Other` bucket. (`Other` is not configurable — YAGNI.)
- **Config validation:** if `filetypes` is present it must be a plain object
  whose every value is an array of strings; otherwise throw
  `ghstats.config.yaml: "filetypes" must be a map of language -> list of extensions`.

### `buildExtToLang(filetypes): Map<string,string>`

Reverse the map to `ext → language`. On a duplicate extension across languages,
**first declaration (config order) wins** (deterministic).

### `langCaseSql(extToLang, col = 'f.ext'): { sql: string; params: Record<string,string> }`

Builds a **parameterized** `CASE` that folds ext → language, grouping exts by
language (regrouped from `extToLang`, in first-seen language order so output is
deterministic):

```sql
CASE
  WHEN f.ext IN (@ft0, @ft1, @ft2, @ft3) THEN @lang0   -- TypeScript: ts,tsx,mts,cts
  WHEN f.ext IN (@ft4, @ft5, @ft6, @ft7) THEN @lang1   -- JavaScript
  ...
  ELSE @langOther                                       -- 'Other'
END
```

`params = { ft0:'ts', ft1:'tsx', …, lang0:'TypeScript', lang1:'JavaScript', …,
langOther:'Other' }`. Both the extension list and the language names are **bound
parameters** — zero SQL-injection surface even though the fragment is assembled
dynamically (the same whitelist-and-bind discipline `queryReport` already uses).

**Named (`@ftN`) placeholders, not anonymous `?`** — this is deliberate.
`queryReport` already binds its range/filter params **by name** (`@since`,
`@until`, `@repo`, `@dev`) via a single params object, and `better-sqlite3`
**refuses to execute a statement that mixes anonymous and named parameters**.
Using named placeholders here lets the `CASE` params merge into that one object
(§6) with no binding conflict. (This resolves the design review's binding-safety
action item; the review proposed converting everything to positional — uniform
**named** binding achieves the same correctness with a smaller change, preserving
the existing convention.)

The fold runs in SQL so `COUNT(DISTINCT sha)` and the LOC sums are computed
**exactly at the language level**, never as a lossy sum of per-extension counts.

---

## 6. Query layer

### `queryReport` generalization

Today `queryReport` keys off `q.by: GroupBy`. Generalize to an **ordered
dimension list**:

- Effective dims: `dims = q.dims ?? byToDims(q.by)` where
  `byToDims: dev→['dev'], project→['project'], filetype→['filetype'],
  dev-project→['dev','project']`.
- SELECT / GROUP BY are built per dim:
  - `dev`      → `c.canonical_dev AS dev`, group by `c.canonical_dev`
  - `project`  → `c.repo AS project`, group by `c.repo`
  - `filetype` → `<langCaseSql.sql> AS filetype`, **group by the `filetype`
    alias** (not the CASE expression). SQLite permits an output alias in
    `GROUP BY` — the codebase already relies on this for the trend `period`
    alias — so the `CASE` (and its bound params) appears **exactly once**, never
    duplicated into the `GROUP BY`.
- **Parameter binding:** the `langCaseSql` named params merge into the single
  params object that `queryReport` passes to `.all(params)`. All placeholders in
  the statement stay **named** (`@since`, `@until`, `@repo`, `@dev`, `@ftN`,
  `@langN`) — never mixing in an anonymous `?`, which `better-sqlite3` would
  reject. Param-name collision is avoided by the `ft`/`lang` prefixes.
- `commits = COUNT(DISTINCT c.sha)` and the four LOC aggregates are selected as
  today, for **every** grouping (commits is computed even for filetype groupings;
  whether it is *displayed* is a render decision — §7).
- When `dims` contains `filetype`, the caller must supply `q.langMap`
  (`ReadonlyMap<string,string>` from `buildExtToLang`); absent it, throw
  (programmer error).
- `q.dims`/`q.langMap` are new optional fields on `ReportQuery`; existing call
  sites that set only `by` are unaffected.
- LIMIT / WHERE (range, `includeNoise`, `repo`, `dev`, sort whitelist) are
  unchanged; `top <= 0` still means "no SQL limit" (used per level in the tree
  path). The trend `ORDER BY` is **generalized**: today it hardcodes
  `${by === 'project' ? 'project' : 'dev'}, period`, which would reference a
  non-existent `dev` column under `--by filetype --trend`. It becomes
  `${dims[0]}, period` (the primary dimension's alias — `dev` / `project` /
  `filetype` — which always matches a selected column). The non-trend `ORDER BY`
  (`<sortCol> DESC`) is unchanged.

### Building the tree — one `GROUP BY` per level

SQLite has **no `ROLLUP` / `GROUPING SETS`**, so subtotals at every level come
from **one query per hierarchy prefix** (≤ 3 queries):

```
runHierarchy(db, baseQuery, dims, langMap):   # pipeline.ts
  for k in 1..dims.length:
    rowsPerLevel[k] = queryReport(db, { ...baseQuery, dims: dims.slice(0, k),
                                        langMap, top: -1 })   # no SQL limit
  return rowsPerLevel       # array of row-sets, coarsest..finest
```

Each node's metrics come **directly from its level's query** — nothing is summed
in JS. This makes every subtotal exact by construction (and sidesteps the
commit-summation trap: a node's commit count is always its own
`COUNT(DISTINCT sha)`).

```
buildDrillTree(rowsPerLevel, dims, sort, top):   # report.ts (pure, no DB)
  cmp = (a, b) => b.row[sort] - a.row[sort] || a.key.localeCompare(b.key)   # tie-break
  roots = rowsPerLevel[0] wrapped as nodes, then sorted by cmp, then sliced to top (top>0)
  wrap each as DrillNode { dim: dims[0], key: row[dims[0]], row, children: [], index: Map }
  rootIndex = Map(root.key -> root)
  for k in 1..dims.length-1:
    for each row r in rowsPerLevel[k]:
      # Walk down from the matching root through each prefix dim value, using each
      # node's child-index Map. NOT a string-joined key path: a canonical_dev can
      # be a name containing spaces, so any single-char join separator is unsafe.
      node = rootIndex.get(r[dims[0]])
      for j in 1..k-1:  node = node?.index.get(r[dims[j]])
      if node is undefined:  DROP r          # ancestor pruned by top-N (orphan)
      else:
        child = DrillNode { dim: dims[k], key: r[dims[k]], row: r, children: [], index: Map }
        node.children.push(child); node.index.set(child.key, child)
  sort every node's children by cmp (after all attachments)
  return roots   # DrillNode[]
```

**Deterministic ordering:** every sort (roots and each node's children) uses the
comparator `b.row[sort] - a.row[sort] || a.key.localeCompare(b.key)` — the metric
descending, then the node key ascending as a tie-breaker. Without the tie-breaker,
equal-metric nodes (e.g. two languages with identical churn) would fall back to
SQL row order, which carries no secondary `ORDER BY` and is therefore engine-
dependent — flaky in tests and unstable in the CLI. (Design-review action item.)

`DrillNode { dim: Dimension; key: string; row: ReportRow; children: DrillNode[] }`
(plus an internal `index` child-key→node Map used only during the build — a
separator-free, exact parent lookup — never rendered).

`top` caps **level-1 (root) nodes only**; deeper levels are shown in full
(consistent with today's "children are never truncated"). Languages are bounded
(~12 buckets) and the only real fan-out is mid-level projects, which the user
narrows with `--repo`/`--dev`. Per-level caps are out of scope (YAGNI).

`ReportRow` gains an optional `filetype?: string` field. Sorting always uses the
row's sort-key value, including for language nodes (their computed-but-unshown
commit count is used when `--sort commits`).

---

## 7. Rendering (terminal)

One `cli-table3` table. Columns:

- **Label column** — header = the **primary** dim's header (`Developer` /
  `Project` / `Language`). All nesting lives in this single column via indentation
  (matching today's drill-down).
- **Commits column** — included **iff the hierarchy contains `dev` or
  `project`**. Omitted entirely for an all-`filetype` view (flat `--by filetype`).
- **Metric columns** — `--metric all` → Added, Deleted, Net, Churn; else the
  single metric column.

DFS over the tree; for a node at `depth`:

- Label cell: `depth === 0 ? key : '  '.repeat(depth) + '└ ' + key`
  (depth 1 → `  └ `, depth 2 → `    └ ` — extends the existing style).
- **Commits cell — the display rule:** node's `dim` is `dev`/`project` →
  `formatNumber(commits)`; node's `dim` is `filetype` → `-` (right-aligned).
- Metric cells: `formatNet` for net, `formatNumber` otherwise (unchanged).

Example (`report --by dev --drilldown project,filetype --metric all`):

```
Developer              Commits    Added  Deleted      Net    Churn
satya@bluecopa.com         771  366,335  204,944 +161,391  571,279
  └ bluedb                 272   74,280    4,396  +69,884   78,676
    └ TypeScript             -   60,100    3,200  +56,900   63,300
    └ SQL                    -   14,180    1,196  +12,984   15,376
  └ samyx                  243   78,584   56,642  +21,942  135,226
    └ TypeScript             -   70,000   50,000  +20,000  120,000
    └ Config                 -    8,584    6,642   +1,942   15,226
ravi@bluecopa.com          176  304,153   66,529 +237,624  370,682
  └ fx-runtime               5  175,495       36 +175,459  175,531
    └ TypeScript             -  175,495       36 +175,459  175,531
```

Flat `--by filetype` (no Commits column):

```
Language     Added  Deleted      Net    Churn
TypeScript 210,400  150,200  +60,200  360,600
Config      90,100   40,500  +49,600  130,600
SQL         45,835   12,244  +33,591   58,079
Other       20,000    2,000  +18,000   22,000
```

---

## 8. CSV (`--csv`)

Machine-friendly, **flat**:

- **Tree (drill-down) CSV:** one row per **leaf** node, carrying **every ancestor
  dimension value** in its own column. Columns = the hierarchy dims in order
  (e.g. `dev,project,filetype`) + metric columns. The Commits column is included
  on the same rule as the table (present iff hierarchy has dev/project); it is
  **blank** for language-leaf rows. **No** tree glyphs and **no** interior/subtotal
  rows — terminal affordances only. Hierarchical order preserved.
- **Flat-report CSV:** unchanged for existing dims; `--by filetype` emits a
  `filetype` column and **no** commits column.

Field quoting (`"`, `,`, newline) is the existing `csvField` behavior.

---

## 9. Components / file-by-file changes

- **`src/types.ts`** — add `type Dimension = 'dev'|'project'|'filetype'`; extend
  `GroupBy` to include `'filetype'`; add `filetype?: string` to `ReportRow`; add
  optional `dims?: Dimension[]` and `langMap?: ReadonlyMap<string,string>` to
  `ReportQuery`; add `filetypes: Record<string,string[]>` to `Config`.
- **`src/config.ts`** — add the default `filetypes` map to `DEFAULT_CONFIG`;
  validate the `filetypes` key (map of string→string[]).
- **`src/filetypes.ts`** (new) — `fileExt`, `buildExtToLang`, `langCaseSql`.
- **`src/store.ts`** — `migrate()` adds `ext` column + `ensureExtColumn` backfill +
  `idx_fc_ext`; `ingestCommits` stores `ext`; `queryReport` generalized to a dims
  list with the filetype `CASE`.
- **`src/pipeline.ts`** — `runHierarchy(db, baseQuery, dims, langMap)` runs the
  per-level queries; `runReport` unchanged for the flat path (forwards `dims`/
  `langMap` when set).
- **`src/report.ts`** — replace `groupDrilldown`/`renderDrilldownTable` with the
  general `buildDrillTree` / `renderDrillTree` / `drillTreeToCsv`; generalize
  `resolveDrilldownPrimary` → `resolveHierarchy` (returns `Dimension[] | null`);
  extend `columnsFor`/`renderTable`/`toCsv` to handle the `filetype` dim
  (header "Language", commits-omit rule).
- **`src/cli.ts`** — `--by` choices add `filetype`; `--drilldown` becomes a
  comma-chain (parsed + validated via `resolveHierarchy`); routing: non-null
  hierarchy → `runHierarchy` + `buildDrillTree` + `renderDrillTree` (+ CSV); else
  the flat path. Build the `langMap` once (when the hierarchy/flat dim involves
  filetype) and pass it down.

---

## 10. Testing (TDD, comprehensive)

- **`fileExt`** — every row of the §5 truth table.
- **config** — default `filetypes` present; user override replaces it; validation
  rejects a non-object and an array-of-non-strings.
- **filetypes** — `buildExtToLang` reverse + first-wins on duplicate ext;
  `langCaseSql` named-param shape (`@ftN`/`@langN` keys, `ELSE @langOther`),
  deterministic language order.
- **store / migrate** — fresh DB has `ext` + `idx_fc_ext`; a DB seeded **without**
  the `ext` column gets `ALTER` + backfill populating `ext` correctly from paths;
  running `openDb` twice is idempotent (no error, no double work).
- **store / ingest** — `ext` stored per file row.
- **store / queryReport** — `dims:['filetype']` aggregates by language exactly
  (`.ts` + `.tsx` fold into one `TypeScript` row with summed LOC); the query
  **executes without a parameter-mixing error** (all-named binding — the
  regression guard for the review's binding-safety item); `dims:['dev','filetype']`
  returns dev+filetype rows; unmapped/`''` → `Other`; missing `langMap` with a
  filetype dim throws.
- **report / buildDrillTree** — depth-2 regression (dev→project: subtotals exact,
  ordering, top caps level-1 not children); depth-3 (dev→project→filetype:
  structure, filetype leaves, per-level ordering, top caps roots only, orphan
  drop under a pruned root); inverse orders (`filetype→dev→project`);
  **tie-break determinism** — two nodes with an equal sort metric are ordered
  ascending by key (roots and children).
- **report / renderDrillTree** — indentation per depth with `└ `; Commits filled
  for dev/project nodes, `-` for filetype nodes; metric-column selection.
- **report / flat** — `columnsFor('filetype', …)` header "Language" and **no**
  Commits column; `renderTable` for flat filetype.
- **report / CSV** — depth-3 leaf rows carry all ancestor keys, no glyphs, commits
  blank on filetype leaves; depth-2 regression (`dev,project`).
- **resolveHierarchy** — valid combos return `[by,...chain]`; `null` on empty
  chain; throws on duplicate dim, `--by dev-project`, `--trend`, and unknown chain
  dim.
- **cli** — `--by filetype` flat; `--by dev --drilldown project,filetype` tree;
  `--by filetype --drilldown dev,project`; validation errors print cleanly via the
  top-level `.catch`.
- **Manual verification** — run a depth-3 report against the existing populated
  `.cache/ghstats.db` to confirm the backfill produced correct languages with no
  re-sync.

---

## 11. Backward compatibility

- All existing flat reports (`--by dev|project|dev-project`, with/without
  `--trend`/`--csv`) are unchanged.
- The existing two-level `--drilldown <dim>` is a depth-2 tree and produces
  **byte-identical** output; its tests are migrated to the `buildDrillTree` /
  `renderDrillTree` API (same assertions, new function names).
- Existing populated DBs auto-migrate: `ext` is backfilled on first `openDb`; **no
  re-sync required**.
- Config files lacking `filetypes` transparently receive the default map.

---

## 12. Out of scope (YAGNI)

- Per-level row caps (only `--top` on the root level).
- Nesting beyond three levels (only three dimensions exist).
- A configurable `Other` bucket name; mapping extensionless files (`Dockerfile`)
  by basename.
- Combining `--drilldown` chains with `--trend`.
- Changing the flat `--by dev-project` behavior, adding metrics, or renaming
  existing flags.
- A dedicated `ext`-recompute command (`ext` is immutable per path; the language
  map is applied at query time, so no re-tag is ever needed).
