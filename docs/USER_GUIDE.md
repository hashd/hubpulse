# hubpulse — User Guide

`hubpulse` measures **developer lines-of-code throughput** across **your GitHub org**:
how much code was added, deleted, and churned, over a time window,
grouped by developer, project, or language — with non-code noise, bots, forks,
and WIP repos filtered out.

> [!IMPORTANT]
> **Throughput is an activity lens, not a performance score.**
> A refactor that deletes 500 lines is real work; a generated client that adds
> 5,000 lines is not. Read these numbers as *"where did effort flow"* — never as
> a ranking of people. The tool deliberately strips lockfiles, generated code,
> and vendored directories for exactly this reason, but it cannot know intent.

---

## Contents

- [1. Install & prerequisites](#1-install--prerequisites)
- [2. Quick start](#2-quick-start)
- [3. How it works (mental model)](#3-how-it-works-mental-model)
- [4. Command reference](#4-command-reference)
  - [`refresh` — pull in new data](#refresh--pull-in-new-data)
  - [`report` — the main event](#report--the-main-event)
  - [`repos` — list what's tracked](#repos--list-whats-tracked)
  - [`aliases` — merge developer identities](#aliases--merge-developer-identities)
  - [`rules` — re-apply file filters](#rules--re-apply-file-filters)
- [5. The `report` command in depth](#5-the-report-command-in-depth)
  - [5.1 Choosing a time window](#51-choosing-a-time-window)
  - [5.2 Grouping with `--by`](#52-grouping-with---by)
  - [5.3 Drill-down: nested breakdowns](#53-drill-down-nested-breakdowns)
  - [5.4 Metrics & sorting](#54-metrics--sorting)
  - [5.5 Filtering to one repo or developer](#55-filtering-to-one-repo-or-developer)
  - [5.6 Trends over time](#56-trends-over-time)
  - [5.7 CSV export](#57-csv-export)
- [6. Configuration reference](#6-configuration-reference)
- [7. Language buckets (filetypes)](#7-language-buckets-filetypes)
- [8. Recipes](#8-recipes)
- [9. Methodology & caveats](#9-methodology--caveats)
- [10. Troubleshooting](#10-troubleshooting)
- [11. Command & flag cheat sheet](#11-command--flag-cheat-sheet)

---

## 1. Install & prerequisites

**You need:**

- **Node 20+**
- **`git`** on your `PATH`
- The **GitHub CLI `gh`**, authenticated with `repo` + `read:org` scopes.
  Check with `gh auth status`; fix with `gh auth login`.

**Install:**

```bash
npm install
npm run build
npm link        # optional — puts `hubpulse` on your PATH globally
```

Every command below is written as `hubpulse <command>`. If you skipped `npm link`,
run the equivalent with `npm run dev -- <command>` (dev mode, no build needed):

```bash
hubpulse report --period last-month --by dev
# identical to:
npm run dev -- report --period last-month --by dev
```

---

## 2. Quick start

```bash
# 1. Pull in data — clones/fetches every included repo, then ingests commits.
#    The first run is the slow one (full shallow clone of the org).
hubpulse refresh

# 2. Who wrote how much last month?
hubpulse report --period last-month --by dev

# 3. Which projects saw the most churn over the last quarter?
hubpulse report --period last-3-months --by project

# 4. Which languages is the org writing?
hubpulse report --period last-3-months --by filetype

# 5. Per-developer, broken down by project, then by language (3 levels deep):
hubpulse report --period last-3-months --by dev --drilldown project,filetype --top 10

# 6. One developer's monthly trend, exported to CSV:
hubpulse report --since 2026-01-01 --until 2026-03-31 --dev "Asha Rao" --trend month --csv asha.csv
```

That's the whole tool: **`refresh` to load data, `report` to slice it.** The rest
of this guide is the detail behind those two verbs.

---

## 3. How it works (mental model)

`hubpulse` is a four-stage pipeline writing into a local SQLite cache. You never
touch most of it — but knowing the shape explains every command and every flag.

```
 discover  ──▶   sync     ──▶   ingest        ──▶   report
 (gh API)       (git clone/      (git log          (SQLite
                 fetch, shallow,   --numstat -z       queries +
                 self-healing)     streamed)          tables/CSV)
 which repos?   .cache/repos/    .cache/hubpulse.db   your terminal
```

1. **Discover** — asks `gh` for the org's repos, dropping forks, archived repos,
   and anything in `ignoreRepos`.
2. **Sync** — shallow-clones each repo into `.cache/repos/` (or fetches updates if
   already cloned). Self-healing: a corrupted cache is re-cloned automatically.
3. **Ingest** — streams `git log --numstat` from each repo's **default branch**,
   parsing per-commit, per-file line counts into the database. Each file's raw
   extension is recorded here too.
4. **Report** — runs SQL aggregations over the cache and renders a table (and
   optionally CSV). **Reporting never touches the network** — it's instant and
   you can re-slice the same data as many ways as you like.

**The four metrics**, computed per group:

| Metric | Meaning |
|--------|---------|
| **added** | lines added |
| **deleted** | lines deleted |
| **net** | `added − deleted` (shown with a sign, e.g. `+9,300`) |
| **churn** | `added + deleted` — total lines touched; the default sort |

**The three dimensions** you can group by: **dev** (developer), **project**
(repo), **filetype** (language bucket — see [§7](#7-language-buckets-filetypes)).

**Noise filtering** — by default, non-code files (lockfiles, generated code,
docs, binaries, vendored dirs) are excluded from the counts. Every report prints
`(noise files excluded)` to remind you. Add `--include-noise` to count everything.

---

## 4. Command reference

### `refresh` — pull in new data

Runs discover → sync → ingest. Incremental by default: only new commits since the
last sync are fetched and counted.

```bash
hubpulse refresh
hubpulse refresh --repos api,web-app           # limit to specific repos
hubpulse refresh --since 2026-01-01            # override the history window
hubpulse refresh --force                       # re-ingest in-window commits
```

| Flag | Description |
|------|-------------|
| `--org <name>` | GitHub org or user to analyze. Overrides `org` in `hubpulse.config.yaml` for this run. |
| `--repos <names>` | Comma-separated repo names to limit the run to (default: all included repos). |
| `--since <date>` | `YYYY-MM-DD`. Overrides the config's `historyMonths` window — pull history back to this date. |
| `--force` | Purge and re-ingest commits in the window. Use this **after adding** a bot to `ignoreAuthors` or a repo to `ignoreRepos`, so already-counted commits from those sources are removed. |

> [!NOTE]
> **When do I need `--force`?** Removing an ignore (un-hiding something) just needs
> a plain `hubpulse refresh`. *Adding* an ignore needs `--force`, because the
> offending commits are already in the database and must be purged.

### `report` — the main event

Renders a LOC-throughput report. Requires a time window (`--period` **or**
`--since`); everything else has a sensible default. Covered in depth in
[§5](#5-the-report-command-in-depth); here's the full flag list:

| Flag | Values | Default | Description |
|------|--------|---------|-------------|
| `--period <p>` | `last-week`, `last-month`, `last-3-months` | — | Time-range preset. |
| `--since <date>` | `YYYY-MM-DD` | — | Explicit range start (inclusive). |
| `--until <date>` | `YYYY-MM-DD` | now | Explicit range end (inclusive). Needs `--since`. |
| `--by <dim>` | `dev`, `project`, `filetype`, `dev-project` | `dev` | Primary grouping dimension. |
| `--drilldown <chain>` | comma-separated dims | — | Nest further dimensions under `--by` (e.g. `project,filetype`). |
| `--metric <m>` | `all`, `net`, `churn`, `added`, `deleted` | `all` | Which metric column(s) to show. |
| `--sort <s>` | `churn`, `net`, `added`, `deleted`, `commits` | `churn` | Column to sort by (descending). |
| `--top <n>` | integer | `25` | Limit the number of top-level rows. |
| `--repo <name>` | repo name | — | Restrict to a single repo. |
| `--dev <name>` | developer name/email | — | Restrict to a single developer. |
| `--trend <bucket>` | `week`, `month` | — | Break the range into time buckets. |
| `--include-noise` | flag | off | Count ignored (non-code) files too. |
| `--csv <path>` | file path | — | Also write the report as CSV to this path. |

### `repos` — list what's tracked

Shows every repo that *would* be included (after the fork/archived/ignore
filters), with its default branch and last-synced timestamp.

```bash
hubpulse repos
hubpulse repos --org acme        # override org for this listing
```

| Flag | Description |
|------|-------------|
| `--org <name>` | GitHub org or user to analyze. Overrides `org` in `hubpulse.config.yaml` for this run. |

```
api                          main       synced 2026-06-21T22:50
web-app                      main       synced 2026-06-21T22:50
data-pipeline                master     not synced

3 repos included (forks/archived/ignored excluded per config).
```

Use it to confirm your `ignoreRepos`/`includeForks`/`includeArchived` settings
select the repos you expect, and to see what still needs a `refresh`.

### Choosing your org

`hubpulse` resolves the target org/user in this order of precedence:

1. **`--org <name>` flag** — highest priority; overrides everything for that single run.
2. **`org:` key in `hubpulse.config.yaml`** — the persisted default for this project directory.
3. **`gh`-detected candidates** — on first run, if no config exists, `hubpulse` asks the GitHub CLI for the orgs and user accounts authenticated with `gh auth status` and prompts you to pick one. The choice is saved to `hubpulse.config.yaml`.

The org can be a **GitHub organization** (e.g. `acme`) or a **personal account** (e.g. `your-github-username`). All org-discovery, repo listing, and cloning use the resolved org name.

### `aliases` — merge developer identities

One person often commits under several name/email combinations (work laptop,
personal machine, web UI). Aliases collapse them to one canonical developer so
their numbers aren't split.

```bash
hubpulse aliases bootstrap   # writes aliases.yaml, grouped by observed author
#  → edit aliases.yaml: put all of a person's emails under one canonical name
hubpulse aliases apply       # re-resolves identities in the DB — no re-clone
```

`bootstrap` inspects the commits already ingested and writes a starter
`aliases.yaml`. You edit it to merge identities, then `apply` re-tags the database
in place (sub-second; no network, no re-clone).

### `rules` — re-apply file filters

After you edit the `ignoreFiles` globs in your config, re-tag which stored files
count as code — without re-cloning anything:

```bash
hubpulse rules apply
```

This re-evaluates every stored file path against the current `ignoreFiles` list
and flips its `is_code` flag accordingly. Runs in under a second.

> [!TIP]
> **The golden rule of "no re-clone":** Identity changes → `aliases apply`.
> File-filter changes → `rules apply`. Only changes to *which commits exist*
> (new commits, newly-ignored authors/repos) need a `refresh`.

---

## 5. The `report` command in depth

### 5.1 Choosing a time window

Every report needs a window. You have two ways to set one, and **`--period`
always wins if both are given**:

```bash
# Presets — relative to today:
hubpulse report --period last-week
hubpulse report --period last-month
hubpulse report --period last-3-months

# Explicit range — YYYY-MM-DD, both bounds inclusive:
hubpulse report --since 2026-01-01 --until 2026-03-31
hubpulse report --since 2026-01-01                  # --until defaults to "now"
```

- `--until` on its own does nothing — it must accompany `--since`.
- Omitting both is an error (`must supply --period or --since`).
- Commits are bucketed by **author date**, so the window is about *when work was
  authored*, not when it merged.

### 5.2 Grouping with `--by`

`--by` chooses the primary dimension. Each produces a flat table:

```bash
hubpulse report --period last-month --by dev          # per developer (default)
hubpulse report --period last-month --by project      # per repo
hubpulse report --period last-month --by filetype     # per language bucket
hubpulse report --period last-month --by dev-project  # per (developer, repo) pair
```

A `--by filetype` report looks like this (real shape — note there is **no
Commits column** for a language view, because a commit spans many languages):

```
┌────────────┬─────────┬─────────┬──────────┬─────────┐
│ Language   │   Added │ Deleted │      Net │   Churn │
├────────────┼─────────┼─────────┼──────────┼─────────┤
│ TypeScript │ 628,569 │ 255,252 │ +373,317 │ 883,821 │
├────────────┼─────────┼─────────┼──────────┼─────────┤
│ Python     │ 364,816 │ 103,258 │ +261,558 │ 468,074 │
├────────────┼─────────┼─────────┼──────────┼─────────┤
│ Config     │ 171,531 │ 111,029 │  +60,502 │ 282,560 │
└────────────┴─────────┴─────────┴──────────┴─────────┘
(noise files excluded)
```

A **dev** or **project** report adds a leading `Commits` column.

### 5.3 Drill-down: nested breakdowns

`--drilldown` takes a **comma-separated chain of dimensions** to nest *underneath*
`--by`, producing a hierarchical tree up to **three levels deep**. The chain is
ordered: `--by dev --drilldown project,filetype` means *developer → project →
language*.

```bash
# Per developer, then their projects, then the languages within each project:
hubpulse report --period last-3-months --by dev --drilldown project,filetype

# Per project, then who contributed to it:
hubpulse report --period last-3-months --by project --drilldown dev

# Per language, then which developers wrote it:
hubpulse report --period last-3-months --by filetype --drilldown dev
```

The output nests with `└` and indents each level. Example shape
(names are placeholders):

```
┌──────────────────┬─────────┬────────┬─────────┬─────────┬────────┐
│ Developer        │ Commits │  Added │ Deleted │     Net │  Churn │
├──────────────────┼─────────┼────────┼─────────┼─────────┼────────┤
│ asha             │      48 │ 12,400 │   3,100 │  +9,300 │ 15,500 │
│   └ payments-api │      30 │  8,200 │   2,000 │  +6,200 │ 10,200 │
│     └ TypeScript │       - │  6,000 │   1,500 │  +4,500 │  7,500 │
│     └ SQL        │       - │  2,200 │     500 │  +1,700 │  2,700 │
│   └ web-app      │      18 │  4,200 │   1,100 │  +3,100 │  5,300 │
│     └ TypeScript │       - │  4,200 │   1,100 │  +3,100 │  5,300 │
└──────────────────┴─────────┴────────┴─────────┴─────────┴────────┘
```

Key behaviors:

- **Subtotals are exact at every level** — a parent row's numbers are computed
  directly from the data, not by summing visible children, so they're correct
  even when `--top` hides some children elsewhere.
- **The Commits rule:** developer and project rows show their commit count;
  **language rows show `-`** (a commit isn't "a TypeScript commit"). If a view has
  *no* dev or project dimension at all, the Commits column is dropped entirely.
- **`--top N` caps only the top level** (the `--by` groups). Every nested level is
  shown in full — so `--top 5` gives you the 5 busiest developers with *all* their
  projects and languages, not a truncated tree.
- **Ordering** within every level follows `--sort` (descending), with ties broken
  alphabetically for stable, repeatable output.

**Constraints** (the tool will tell you if you break one):

- `--drilldown` cannot be combined with `--trend`.
- `--by dev-project` cannot be drilled down (use a `dev`/`project`/`filetype` chain
  instead).
- Each dimension may appear once across `--by` + the chain — no duplicates.

### 5.4 Metrics & sorting

`--metric` controls **which columns are shown**; `--sort` controls **the order**.
They're independent:

```bash
hubpulse report --period last-month --by dev --metric net      # show only Net
hubpulse report --period last-month --by dev --sort added      # order by lines added
hubpulse report --period last-month --by dev --metric net --sort added
```

- `--metric all` (default) shows added / deleted / net / churn together.
- Any other `--metric` value shows just that one column.
- The table is always sorted by `--sort` (default `churn`), **even if that column
  isn't displayed** — so `--metric net` can list rows in churn order. Set `--sort`
  to match your metric if you want them to agree.

### 5.5 Filtering to one repo or developer

Narrow any report to a single subject. Filters compose with every other flag:

```bash
hubpulse report --period last-3-months --repo payments-api --by dev   # who worked on this repo
hubpulse report --period last-3-months --dev "Asha Rao" --by project  # what this person worked on
```

- `--repo` matches a repo name exactly.
- `--dev` matches the **canonical** developer name/email (after alias resolution —
  see [`aliases`](#aliases--merge-developer-identities)).

### 5.6 Trends over time

`--trend` slices the window into buckets, adding a `Period` column:

```bash
hubpulse report --since 2026-01-01 --until 2026-06-30 --by dev --trend month
hubpulse report --period last-3-months --by project --trend week
```

- `week` buckets are labelled `YYYY-Www`; `month` buckets `YYYY-MM`.
- Trend rows are ordered by group then period (not by metric), so each group's
  timeline reads left-to-right in order.
- `--trend` cannot be combined with `--drilldown`.

### 5.7 CSV export

Add `--csv <path>` to *also* write the report to a file (the table still prints):

```bash
hubpulse report --period last-3-months --by dev --csv devs.csv
hubpulse report --period last-3-months --by dev --drilldown project,filetype --csv tree.csv
```

- Flat reports export the obvious columns.
- A **drill-down CSV is flattened to leaf rows**, each carrying every ancestor's
  key as its own column (e.g. `dev,project,filetype,commits,added,deleted,net,churn`)
  and no tree glyphs — ready for a spreadsheet or pivot table. As in the table,
  the `commits` cell is blank on language rows.

---

## 6. Configuration reference

On its first run, `hubpulse` writes a fully-populated **`hubpulse.config.yaml`** in
the current directory (and `aliases.yaml` once you bootstrap). Both are
git-ignored runtime artifacts — edit them freely.

| Key | Type | Default | Meaning |
|-----|------|---------|---------|
| `org` | string | *(set on first run)* | GitHub org or user to analyze. |
| `cacheDir` | string | `.cache/repos` | Where shallow clones live. |
| `db` | string | `.cache/hubpulse.db` | SQLite cache path. |
| `historyMonths` | number | `6` | Default look-back window for `refresh`. |
| `includeArchived` | boolean | `false` | Include archived repos. |
| `includeForks` | boolean | `false` | Include forks. |
| `cloneUrlTemplate` | string | `git@github.com:{org}/{name}.git` | Clone URL pattern (`{org}`, `{name}` placeholders). |
| `ignoreRepos` | string[] | `[infra, seed-repo]` | Repo names to skip entirely. |
| `ignoreAuthors` | string[] | `[[bot], dependabot, renovate, github-actions]` | Case-insensitive **substring** match against author name **or** email. |
| `ignoreFiles` | string[] | *(large default list)* | [picomatch](https://github.com/micromatch/picomatch) globs, case-insensitive — files that don't count as code. |
| `filetypes` | map | *(see [§7](#7-language-buckets-filetypes))* | Language → list of extensions (no dots). |

**Apply changes without re-cloning:**

| You changed… | Run | Why |
|--------------|-----|-----|
| `ignoreFiles` | `hubpulse rules apply` | Re-tags stored files' `is_code` flag in place. |
| `filetypes` | *(nothing)* | The language fold happens at report time — next report just uses it. |
| `ignoreAuthors` / `ignoreRepos` (**added**) | `hubpulse refresh --force` | Purges already-counted commits from now-ignored sources. |
| `ignoreAuthors` / `ignoreRepos` (**removed**) | `hubpulse refresh` | Re-includes the source on the next sync. |
| identities (`aliases.yaml`) | `hubpulse aliases apply` | Re-resolves canonical developer in place. |

> [!NOTE]
> A key you set in `hubpulse.config.yaml` **replaces** the default for that key
> (it is not merged). If you define your own `filetypes` or `ignoreFiles`, copy
> the defaults you want to keep — your map is used as-is.

---

## 7. Language buckets (filetypes)

The `filetype` dimension groups files by **language**, not raw extension. The
mapping is a simple language → extensions table, and the fold from extension to
language happens **at report time** — so you can change the map and immediately
re-report, with no re-sync.

The shipped default map:

| Language | Extensions |
|----------|------------|
| TypeScript | `ts tsx mts cts` |
| JavaScript | `js jsx mjs cjs` |
| Python | `py pyi` |
| SQL | `sql` |
| Go | `go` |
| Rust | `rs` |
| Java | `java kt` |
| Shell | `sh bash zsh` |
| Config | `json yaml yml toml ini env conf properties` |
| Web | `html htm css scss sass less vue svelte` |
| Proto/IDL | `proto graphql gql` |
| Docs | `md mdx rst txt` |

- Any extension not in the map — and any file with no extension (`Dockerfile`,
  `Makefile`) — falls into a bucket called **`Other`**.
- The map stores only the *raw* extension on each file; languages are derived on
  the fly. Change the map, and the very next report reflects it.

**Customize it** in `hubpulse.config.yaml`. For example, to track Kotlin separately
from Java and add Terraform:

```yaml
filetypes:
  TypeScript: [ts, tsx]
  Python: [py]
  Java: [java]
  Kotlin: [kt]
  Terraform: [tf, tfvars]
```

> [!NOTE]
> **First report after upgrading?** Existing caches predate the stored extension
> column, so the first report after the upgrade backfills it automatically — you'll
> see a one-time `hubpulse: migrating cache (one-time filetype backfill)…` line on
> **stderr**. No re-sync is needed; subsequent reports are instant. (The message
> goes to stderr precisely so it never pollutes a CSV or piped table.)

---

## 8. Recipes

| I want to… | Command |
|------------|---------|
| Get started from scratch | `hubpulse refresh` |
| See last month's activity per dev | `hubpulse report --period last-month --by dev` |
| Find the highest-churn repos this quarter | `hubpulse report --period last-3-months --by project --sort churn` |
| See the org's language mix | `hubpulse report --period last-3-months --by filetype` |
| Drill a dev into projects then languages | `hubpulse report --period last-3-months --by dev --drilldown project,filetype` |
| See who contributed to one repo | `hubpulse report --period last-3-months --repo payments-api --by dev` |
| Track one person's monthly trend | `hubpulse report --since 2026-01-01 --until 2026-06-30 --dev "Asha Rao" --trend month` |
| Rank devs by net (not churn) | `hubpulse report --period last-month --by dev --metric net --sort net` |
| Export a tree for a spreadsheet | `hubpulse report --period last-3-months --by dev --drilldown project --csv out.csv` |
| Merge a developer's multiple emails | `hubpulse aliases bootstrap` → edit → `hubpulse aliases apply` |
| Stop counting a new bot | add it to `ignoreAuthors`, then `hubpulse refresh --force` |
| Exclude a new file pattern | add the glob to `ignoreFiles`, then `hubpulse rules apply` |
| Include docs/lockfiles for once | add `--include-noise` to any report |

---

## 9. Methodology & caveats

- **Default branch only**, with `--no-merges`. No merge-commit double-counting;
  the flip side is that **unmerged feature-branch work isn't counted** until it
  lands on the default branch.
- **Author date** drives time bucketing. Note that `git`'s history window during
  sync filters by *committer* date — a safe superset, since the SQL re-filters by
  author date.
- **Binary files** have no line count and are always excluded.
- **Noise files** (per `ignoreFiles`) are excluded by default; a code-only view can
  make a doc-heavy commit appear smaller than its diff. Use `--include-noise` to
  see everything.
- **Net vs churn:** net rewards deletion (a cleanup shows positive *removal*);
  churn measures total motion. Neither is "productivity."
- The cache is **local and disposable** — delete `.cache/` and `hubpulse refresh`
  to rebuild from scratch.

---

## 10. Troubleshooting

| Symptom | Cause & fix |
|---------|-------------|
| `No data for that range. Run hubpulse refresh first.` | The cache is empty or the window predates your synced history. Run `hubpulse refresh` (or widen the window / `--since`). |
| `must supply --period or --since` | A `report` needs a time window. Add `--period` or `--since`. |
| `gh` errors during `refresh` | `gh` isn't authenticated or lacks scopes. Run `gh auth status`, then `gh auth login` with `repo` + `read:org`. |
| `hubpulse: migrating cache (one-time filetype backfill)…` on stderr | Expected, once, after upgrading to the filetype feature. Harmless; not an error. |
| A repo shows `not synced` in `hubpulse repos` | It hasn't been cloned/ingested yet. Run `hubpulse refresh` (optionally `--repos <name>`). |
| A bot/person's commits still appear after ignoring them | Adding an ignore needs `hubpulse refresh --force` to purge already-counted commits. |
| One person's numbers are split across two names | Merge their identities: `hubpulse aliases bootstrap` → edit `aliases.yaml` → `hubpulse aliases apply`. |
| `hubpulse.config.yaml: "<key>" must be …` | The config has a wrong type for that key. Fix it to match the [reference table](#6-configuration-reference). |
| A report errors on `--drilldown` | Check the [constraints](#53-drill-down-nested-breakdowns): no `--trend`, no `--by dev-project`, no duplicate dimensions. |

---

## 11. Command & flag cheat sheet

```
hubpulse refresh [--org <name>] [--repos a,b] [--since YYYY-MM-DD] [--force]
hubpulse report  (--period last-week|last-month|last-3-months | --since YYYY-MM-DD [--until YYYY-MM-DD])
                [--by dev|project|filetype|dev-project]        (default dev)
                [--drilldown <dim,dim>]                        (nest under --by; not with --trend)
                [--metric all|net|churn|added|deleted]         (default all)
                [--sort churn|net|added|deleted|commits]       (default churn)
                [--top N]                                      (default 25; caps top level only)
                [--repo <name>] [--dev <name>]
                [--trend week|month]                           (not with --drilldown)
                [--include-noise] [--csv <path>]
hubpulse repos  [--org <name>]
hubpulse aliases bootstrap | apply
hubpulse rules apply
```

**The two things to remember:** `refresh` loads data over the network; everything
else reads the local cache and is instant. When you change config, you rarely need
to re-sync — `rules apply`, `aliases apply`, or just re-running the report is
usually enough.
