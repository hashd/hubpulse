# bluecopa-gh-stats — Design Spec

**Date:** 2026-06-21
**Status:** Approved (design), pending spec review
**CLI name:** `ghstats`

## 1. Purpose

A personal developer-analysis CLI over the `bluecopa` GitHub org (~8 public + ~110 private repos, ~80 active collaborators). It reports **developer throughput in lines of code** across projects over time windows (last week / last month / last 3 months / custom ranges, plus a per-bucket trend view).

The intended use is **personal curiosity / engineering insight**, not individual performance evaluation. This framing matters: LOC is treated as one activity lens, not a fair score. The tool stores raw facts and lets the reader pick the lens.

### Non-goals
- Not a performance-review or ranking-of-people tool.
- Not a real-time dashboard or hosted service (local CLI only).
- No PR/review/issue analytics in v1 (commits + diffs only).

## 2. Key decisions (locked)

| Decision | Choice |
|---|---|
| Metric | Track **all three**: store raw `added`/`deleted` per developer-project-period; derive **net** = added − deleted and **churn** = added + deleted at query time. |
| Data source | **Clone/fetch repos locally**, analyze with `git`. Shallow-clone (`--shallow-since`) default branch; incremental `fetch` on re-runs. |
| Identity | **Auto-detect + manual alias file.** Resolve `(name,email) → canonicalDev`: explicit `aliases.yaml` → GitHub noreply username → raw email. |
| Output | **CLI tables + CSV export.** |
| Branch scope | **Default branch only**, `--no-merges` (avoids double-counting; unmerged feature work is intentionally invisible). |
| Trend mode | **In v1** — `--trend week|month` buckets a range into periods. |
| Stack | **Node 20+ / TypeScript.** |

## 3. Stack

- **Runtime/lang:** Node.js 20+, TypeScript.
- **CLI:** `commander`.
- **Storage:** `better-sqlite3` (synchronous — ideal for a one-shot CLI: no async ceremony, trivial transactions).
- **Tables/output:** `cli-table3` + `picocolors`. CSV via a small stdlib-based helper.
- **Glob matching:** `picomatch` (ignore-file rules).
- **Config/aliases:** `yaml` (human-editable, comments allowed).
- **External processes:** shell out to `git` (via `child_process.execFile`/`spawn`, no shell string interpolation) and the already-authenticated `gh` CLI for repo discovery (reuses existing `repo` + `read:org` scopes).
- **Dev:** `tsx` (run TS directly), `vitest` (tests), `tsc` (typecheck/build).

## 4. Architecture — four-stage pipeline

```
discover ──▶ sync ──▶ ingest ──▶ report
 (gh API)   (git clone) (git log)  (SQLite query)
```

1. **discover** — `gh repo list bluecopa --json name,defaultBranchRef,isArchived,isFork,pushedAt --limit 300`. Drop archived (configurable), **forks** (configurable — `includeForks: false` by default, so forks of upstream OSS don't pollute stats; Review §3.1 — adopted), and `ignoreRepos`. Yields target repos + default branch.
2. **sync** — for each target, shallow-clone the **default branch** into `cacheDir` with `--shallow-since=<earliest window>` `--single-branch`. On re-runs, `git fetch --shallow-since`. **Self-healing (Review §1.3 — adopted):** before fetch, verify the cache dir has a valid `.git`; if missing/corrupt, delete and fresh-clone. If `fetch` exits non-zero (e.g. force-push / diverged history), delete the cache dir and re-clone fresh. Per-repo failures (auth, missing branch, empty repo) are logged and skipped — one bad repo never aborts the run.
3. **ingest** — per repo, **stream** `git log <branch> --no-merges --numstat -z --format=...` (see §4.1), parse into commit + file-change records, resolve author identity, tag each file `is_code`, and **upsert** rows into SQLite (idempotent by commit SHA). Update `repos.last_synced_*`.
4. **report** — pure SQLite queries: filter by date range + `is_code`, group by dimension, render table + optional CSV.

### Module layout (each module = one job, independently testable)
```
src/
  cli.ts         # commander program + command wiring
  config.ts      # load/validate config + defaults; types
  discovery.ts   # gh repo list → RepoTarget[]
  sync.ts        # clone/fetch into cacheDir (idempotent)
  gitLog.ts      # spawn + parse `git log --numstat -z` → records (PURE parser exported)
  identity.ts    # alias map load + resolve(); bootstrap generator
  filters.ts     # isCode(path) via picomatch; isIgnoredAuthor()
  store.ts       # better-sqlite3 schema, ingest(), query functions
  report.ts      # aggregation + cli-table3 render + CSV export
  periods.ts     # period preset → {since, until}; trend bucketing
  types.ts       # shared types
test/
  *.test.ts + fixtures/
```
Clones + DB live in a gitignored `.cache/`.

### 4.1 Git-log parsing (verified byte format)

Ingest uses a single command per repo, **streamed** (not buffered):

```
git log <default-branch> --no-merges --numstat -z \
  --format="COMMIT%x00%H%x00%an%x00%ae%x00%at%x00"
```

- **`spawn`, not `execFile`/`exec`** — stdout is consumed as a stream and fed to a stateful NUL-token parser. Buffering the whole output would hit Node's `maxBuffer` (1 MB default) on active repos and fail. (Review Risk 1.2 — confirmed.)
- **Raw `%an`/`%ae`** (lowercase), deliberately **not** `%aN`/`%aE`. The capital forms apply git's mailmap and pre-consolidate identities; we store the *raw* author so `aliases apply` can re-resolve deterministically (see §9, §5). 
- **`%at`** = author date as Unix epoch seconds (integer). Avoids the timezone-offset ambiguity of `%aI` (`+05:30`) in range/`BETWEEN` filters and trend bucketing.

**Verified token stream** (split on NUL `\0`). Empirically confirmed against real git, including renames, binaries, and spaced paths:

```
COMMIT, <sha>, <author_name>, <author_email>, <epoch>, ""(separator),
  <numstat-token>, [<oldpath>, <newpath>], <numstat-token>, ..., COMMIT, ...
```

Parser state machine (the rename trap, Review Risk 1.1 — verified):
1. On token `COMMIT`: the next **4** tokens are `sha, name, email, epoch`; then **skip one empty separator token**.
2. The first numstat token of each commit has a **leading `\n`** — `trimStart()` before parsing numbers.
3. For each numstat token, read `added\tdeleted\t…`:
   - **Binary** → `added`/`deleted` are `-` → store as `NULL` (excluded from LOC).
   - **Token ends with `\t`** (i.e. `added\tdeleted\t` with nothing after) → **rename**: the *next two* tokens are `oldpath` then `newpath`; count once against `newpath`; advance index by 2.
   - **Otherwise** → normal change: `added\tdeleted\tpath` (path may contain spaces — `-z` makes this safe).

This format + state machine is the single highest-risk module and is covered by dedicated unit tests (§12) using a fixture repo that already reproduces all four cases.

## 5. Data model (SQLite)

`PRAGMA foreign_keys = ON` (off by default in better-sqlite3) so the CASCADEs below hold.

```sql
CREATE TABLE repos (
  name TEXT PRIMARY KEY,
  default_branch TEXT NOT NULL,
  last_synced_sha TEXT,
  last_synced_at TEXT                       -- ISO8601 (housekeeping only)
);

CREATE TABLE commits (
  sha TEXT PRIMARY KEY,
  repo TEXT NOT NULL REFERENCES repos(name) ON DELETE CASCADE,
  author_name TEXT NOT NULL,                -- RAW (%an), never mailmap-resolved
  author_email TEXT NOT NULL,               -- RAW (%ae)
  canonical_dev TEXT NOT NULL,              -- derived; re-computable via `aliases apply`
  authored_at INTEGER NOT NULL              -- Unix epoch seconds (%at)
);
CREATE INDEX idx_commits_authored_at  ON commits(authored_at);
CREATE INDEX idx_commits_canonical    ON commits(canonical_dev);
CREATE INDEX idx_commits_repo         ON commits(repo);

CREATE TABLE file_changes (
  sha TEXT NOT NULL REFERENCES commits(sha) ON DELETE CASCADE,
  path TEXT NOT NULL,
  added INTEGER,                            -- NULL for binary (numstat '-')
  deleted INTEGER,
  is_code INTEGER NOT NULL DEFAULT 1        -- derived; re-computable via `rules apply`
);
CREATE INDEX idx_fc_sha_is_code ON file_changes(sha, is_code);
CREATE INDEX idx_fc_path        ON file_changes(path);
```

**Reports** = `SUM(added)`, `SUM(deleted)`, `COUNT(DISTINCT sha)` grouped by dimension, filtered by `authored_at BETWEEN ? AND ?` (epoch) and (unless `--include-noise`) `is_code = 1`. `net`/`churn` derived in the query.

**Decoupled derived columns (Review §2 — adopted).** `is_code` is a pure function of `path`; `canonical_dev` is a pure function of `(author_name, author_email)`. Because the DB stores `path` and the *raw* author identity, both are recomputed by SQL `UPDATE` over the **distinct** values — no git re-read, no re-clone:

```ts
// rules apply  — after editing ignoreFiles
const paths = db.prepare('SELECT DISTINCT path FROM file_changes').all();
const upd = db.prepare('UPDATE file_changes SET is_code = ? WHERE path = ?');
db.transaction(rows => { for (const r of rows) upd.run(isCode(r.path) ? 1 : 0, r.path); })(paths);

// aliases apply — after editing aliases.yaml
const authors = db.prepare('SELECT DISTINCT author_name, author_email FROM commits').all();
const upd2 = db.prepare('UPDATE commits SET canonical_dev = ? WHERE author_name = ? AND author_email = ?');
db.transaction(rows => { for (const r of rows) upd2.run(resolve(r.author_name, r.author_email), r.author_name, r.author_email); })(authors);
```

Both run in well under a second on the full dataset, so tuning filters/aliases is interactive.

## 6. CLI surface

```
ghstats refresh [--since <date>] [--repos a,b] [--force]
    # discover → sync → ingest, incremental. --since overrides config historyMonths.
    # --force purges in-window commits then re-ingests (applies newly-ignored authors/repos;
    #   for ignoreFiles/alias edits prefer `rules apply` / `aliases apply` below — no purge needed).

ghstats report
    --period last-week | last-month | last-3-months      # OR --since <date> --until <date>
    --by     dev | project | dev-project                 # default: dev
    --metric all | net | churn | added | deleted          # default: all (4 columns)
    --sort   churn | net | added | commits  --top <n>      # default: churn, 25
    --repo <name>  --dev <name>                            # filters
    --trend  week | month                                  # bucket range into periods over time
    --include-noise                                        # ignore the file filter for this run
    --csv <path>                                           # also write CSV

ghstats aliases bootstrap     # scan commits → generate/update aliases.yaml from observed authors
ghstats aliases apply         # re-resolve canonical_dev in-DB after editing aliases.yaml (sub-second, no git)
ghstats rules apply           # re-tag is_code in-DB after editing ignoreFiles (sub-second, no git)
ghstats repos                 # list discovered repos: included / ignored (+ reason), last synced
```

### Example output
`ghstats report --period last-month --by dev --sort churn`
```
Developer          Commits   Added   Deleted     Net    Churn
Alice                   42    3,120     1,840  +1,280    4,960
Bob                     31    2,005       420  +1,585    2,425
...                                          (noise files excluded)
```

`--trend` uses a **tall/tidy layout** — one row per (group × period) — so it never overflows the terminal regardless of range length (Review §3.2 — adopted):
```
Developer    Period     Commits   Added   Deleted     Net   Churn
Alice        2026-05         25    2,400      800  +1,600   3,200
Alice        2026-06         12      950      120    +830   1,070
Bob          2026-05         14    1,100      200    +900   1,300
```

## 7. Noise filtering (the "ignore non-code" requirement)

Three independent, config-driven layers:

- **Repo-level** — `ignoreRepos: [local-dev-infra, bluecopa-seed]` (WIP repos) + skip archived by default.
- **File-level** — `ignoreFiles` globs matched with `picomatch`; binary files (numstat `-`) always excluded (no line count). `--include-noise` disables this layer per-run.
- **Author-level** — `ignoreAuthors` drops bots by default (`*[bot]`, `dependabot`, `renovate`, `github-actions`).

### Default `ignoreFiles` (grounded in analysis of `~/bluecopa/dev/repos`)
The repos are polyglot: TS/Svelte frontends, Python + Kotlin/Gradle services, SQL, Rust, Terraform infra, with heavy Parquet/CSV data and Markdown docs.

```yaml
ignoreFiles:
  # Docs & prose
  - "*.md"
  - "*.mdx"
  - "*.mdc"
  - "*.rst"
  - "*.txt"
  - "*.mmd"
  - "*.pdf"
  # Lockfiles & dependency pins (churn here = version bumps, not authored code)
  - "*.lock"
  - "package-lock.json"
  - "pnpm-lock.yaml"
  - "yarn.lock"
  - "uv.lock"
  - "poetry.lock"
  - "Cargo.lock"
  - "go.sum"
  - "Pipfile.lock"
  - "requirements*.txt"
  # Data files
  - "*.parquet"
  - "*.csv"
  - "*.jsonl"
  - "*.arrow"
  - "*.bin"
  # Generated / compiled / minified
  - "*.min.js"
  - "*.min.css"
  - "*.map"
  - "*.class"
  - "*.pb.go"
  - "*_pb2.py"
  - "*.generated.*"
  - "dist/**"
  - "build/**"
  - "out/**"
  - "target/**"
  - ".next/**"
  - ".svelte-kit/**"
  # Snapshots & fixtures
  - "**/__snapshots__/**"
  - "*.snap"
  # Binary assets
  - "*.svg"
  - "*.png"
  - "*.jpg"
  - "*.jpeg"
  - "*.gif"
  - "*.ico"
  - "*.woff"
  - "*.woff2"
  - "*.ttf"
  - "*.eot"
  # Meta / trivial
  - ".gitkeep"
  - ".gitignore"
  - ".dockerignore"
  - ".gitattributes"
  - ".DS_Store"
  # Vendored (defensive — usually gitignored already)
  - "vendor/**"
  - "node_modules/**"
  - ".venv/**"
  - "__pycache__/**"
```

**Kept as code by default** (deliberate judgment calls — user will tune live): `*.json`, `*.yaml`, `*.yml`, `*.tf`, `*.sql`, `*.sh`, `*.gradle`, `*.toml`, `*.html`, `*.css`, `*.xml`, `*.properties`, `*.conf`. Rationale: `.json`/`.yaml` are both config-as-code and data depending on path; a blanket ignore is wrong either way, so keep them and let the user blocklist specific generated paths after seeing the numbers.

## 8. Configuration

`ghstats.config.yaml` in the working directory:
```yaml
org: bluecopa
cacheDir: .cache/repos
db: .cache/ghstats.db
historyMonths: 6            # how far back `refresh` fetches
includeArchived: false
includeForks: false         # forks of upstream OSS excluded by default
defaultBranchOnly: true
ignoreRepos:
  - local-dev-infra
  - bluecopa-seed
ignoreAuthors:
  - "*[bot]"
  - dependabot
  - renovate
  - github-actions
ignoreFiles:
  # full default list from §7 is written into this file on first run;
  # user edits it here thereafter
  - "*.md"
  # ... (see §7 for the complete grounded default set)
```

On first run, `config.ts` writes a `ghstats.config.yaml` pre-populated with the complete §7 default `ignoreFiles` set so the user has a concrete starting point to edit.

`aliases.yaml` (bootstrapped, then hand-tuned):
```yaml
# canonical developer -> emails/names that map to them
Kiran Danduprolu:
  - kiran.d@bluecopa.com
Alice:
  - 12345+alice@users.noreply.github.com   # auto-detected from noreply
  - alice@personal.example                  # hand-added straggler
```

## 9. Identity resolution

`identity.ts` resolves each commit's `(author_name, author_email)` to a `canonicalDev` in precedence order:
1. **Explicit** `aliases.yaml` match (by email, else by name).
2. **GitHub noreply** parse: `12345+alice@users.noreply.github.com` → `alice` (and bare `alice@users.noreply.github.com` → `alice`).
3. **Fallback**: raw email.

`ghstats aliases bootstrap` scans all observed authors, applies steps 2–3, and writes/merges `aliases.yaml` grouped by canonical dev — so the user only hand-merges ambiguous stragglers (work vs personal email).

## 10. Methodology notes / caveats (documented in README)

- **Default branch only + `--no-merges`**: counts authored work that reached the mainline, no merge-commit double-counting. Unmerged feature-branch work is invisible — acceptable for an insight lens.
- **Renames** parsed and counted once against the new path; `-z` NUL-delimited paths handle spaces/unicode (see §4.1 for the verified rename byte format).
- **Squash vs rebase merges**: LOC totals are correct either way; squash just collapses commit *counts* into one author's commit.
- **Force-pushes / history rewrites**: the self-healing re-clone (§4 sync) makes the DB reflect current history.
- **Author date as epoch (`%at`)** used for time bucketing, not committer date — survives rebases better, and epoch sidesteps timezone-offset ambiguity in range/bucket math. Trend buckets are cut in a configurable display timezone (default: local).

## 11. Error handling & edge cases

- Empty repo / missing default branch / clone or auth failure → log a per-repo warning, continue.
- **Corrupted / partial cache** (e.g. a cancelled clone) → detected by the `.git` validity check in sync; deleted and re-cloned (Review §1.3).
- **Force-pushed / diverged remote** → `fetch` fails non-fast-forward → cache deleted and re-cloned fresh.
- Repo with zero in-window commits → omitted from sync/report naturally.
- **Large `git log` output** → streamed via `spawn`, so no `maxBuffer` ceiling (Review §1.2).
- `--shallow-since` bounds clone size on large monorepos; if a repo has no commits since the window, the shallow clone yields nothing → handled as "no data."
- Binary files (numstat `-` for added/deleted) → excluded from LOC entirely.
- Discovery pagination handled via `gh --limit 300` (org has ~118 repos).

## 12. Testing (TDD with vitest)

- **Unit:**
  - `gitLog` streaming NUL parser (the highest-risk module): `COMMIT` sentinel + 4 metadata tokens + empty separator, leading-`\n` strip, normal change, **rename** (token-ends-in-tab → consume 2 path tokens), **binary** (`-`/`-` → NULL), spaced paths, multi-file commits, chunk boundaries split mid-token (stream reassembly).
  - `filters.isCode`: each default glob class, `--include-noise` behavior.
  - `identity`: noreply parse variants, alias precedence (email > name), fallback.
  - `periods`: preset → epoch-range math; trend bucketing boundaries (week/month) in display TZ.
  - `rules apply` / `aliases apply`: editing config re-derives `is_code` / `canonical_dev` over distinct values without touching git.
  - net/churn derivation.
- **Integration (gold standard):** build a deterministic temp git repo in-fixture — commit known files (code + ignored), a **rename**, a **binary**, by known authors at known dates with known ± line counts — run `ingest → report`, assert **exact** numbers, including noise exclusion and identity consolidation. (The throwaway repo used to verify the `-z` format during design becomes the seed for this fixture.)

## 13. Build / run

- `package.json` `bin: { ghstats: dist/cli.js }`; scripts: `dev` (`tsx src/cli.ts`), `build` (`tsc`), `test` (`vitest`), `typecheck`.
- `.gitignore`: `.cache/`, `node_modules/`, `dist/`.
- First-run UX: `ghstats refresh` (clones + ingests), then `ghstats report ...`.
