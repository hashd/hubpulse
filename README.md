# bluecopa-gh-stats (`ghstats`)

Developer LOC throughput across the **bluecopa** GitHub org, over time windows,
ignoring non-code files, WIP repos, forks, and bots.

> Throughput in lines of code is an **activity lens, not a performance score.**
> A refactor that deletes 500 lines is real work; a generated client that adds
> 5,000 is not. Read these numbers as "where did effort flow," never as a ranking.

📖 **New here? Read the [full User Guide](docs/USER_GUIDE.md)** — a guided tour with every
flag explained, worked examples, and recipes. This README is the quick reference.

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
ghstats report --period last-3-months --by filetype                          # per-language breakdown
ghstats report --period last-3-months --by dev --drilldown project,filetype  # dev → project → language
ghstats report --since 2026-01-01 --until 2026-03-31 --dev Alice --trend month
ghstats report --period last-week --by dev --csv out.csv
```

**Drill-down** (`--drilldown <chain>`) nests a comma-separated **chain** of dimensions
under `--by`, building a hierarchical tree up to three levels deep — e.g.
`--by dev --drilldown project,filetype` → developer → project → language. Each level
shows exact subtotals; language rows blank the Commits column; `--top` caps the top
level only (nested levels are shown in full); ties break alphabetically. Mix and match
any of `dev`, `project`, `filetype` (each once). Cannot be combined with `--trend`; the
CSV export flattens to leaf rows carrying every ancestor column. See the
[User Guide](docs/USER_GUIDE.md#53-drill-down-nested-breakdowns) for the full picture.

## Tuning what counts
1. **Repos / files / bots**: edit `ghstats.config.yaml` (created on first run).
   - `ignoreRepos`, `ignoreFiles` (globs, case-insensitive), `ignoreAuthors` (substrings), `includeForks`, `includeArchived`.
   - After editing `ignoreFiles`, run `ghstats rules apply` — re-tags in-DB in under a second, **no re-clone**.
   - After **adding** a bot to `ignoreAuthors` (or a repo to `ignoreRepos`), run `ghstats refresh --force` to purge already-ingested commits from those sources. (Removing an ignore needs only a plain `ghstats refresh`.)
   - `filetypes` maps languages → extensions for `--by filetype`. The ext→language fold happens at **report time**, so editing the map needs **no re-sync** — the next report just uses it.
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
- Code-only views use an **INNER JOIN** between commits and their code file_changes, so a
  commit that touches **only** noise files (e.g. just `*.md`) contributes **0 commits** to
  code-only totals — it reappears only under `--include-noise`.
- The ingest time window filters on git's **committer date** (`git log --since`), while
  reporting buckets and filters on **author date**. In normal histories committer date ≥
  author date, so the ingest window is a **safe superset** — no in-window commit is dropped.
