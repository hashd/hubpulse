# ghstats `--drilldown` — hierarchical report design

**Goal:** Add a secondary drill-down to `ghstats report` so the primary grouping
(`--by dev` or `--by project`) can be broken down by a secondary dimension, with
each primary group's secondary rows nested beneath a per-group subtotal.

**Status:** Approved (brainstorm 2026-06-21). Scope is intentionally small (~3 files).

## Motivation

Today `--by dev-project` produces a **flat** table sorted globally by the sort
column, so a single developer's projects are scattered across the whole table,
interleaved with other developers'. There is no way to see "for developer X, how
is their throughput split across projects?" as a grouped unit. `--drilldown`
fills that gap.

## CLI surface

New option on the `report` command:

```
--drilldown <dim>    choices: dev | project
```

- `report --by dev --drilldown project` → developers (ordered by total), each with
  their projects nested beneath.
- `report --by project --drilldown dev` → the inverse (projects, with their devs nested).
- The existing `--by dev-project` flat mode is **unchanged**.

### Validation (fail fast with a clear, actionable message — no silent fallback)

`--drilldown` is rejected when:
- it equals the `--by` dimension (e.g. `--by dev --drilldown dev`);
- `--by` is `dev-project` (already two-dimensional);
- `--trend` is also given (two secondary axes conflict).

Valid combinations are exactly: `--by dev --drilldown project` and
`--by project --drilldown dev`.

## Ordering & limits

- **Primary groups** ordered by `--sort` (default `churn`) on their **total**, descending.
- `--top N` (default 25) limits the **number of primary groups**. All secondary rows
  are shown per group — the full breakdown is the point (no per-group sub-limit).
- **Secondary rows** within each group ordered by `--sort`, descending.
- `--metric` honored exactly as today (all four LOC columns, or a single one).

## Rendering

**Terminal (one `cli-table3` table):**
- Per primary group: one **subtotal row** (primary name in the primary column +
  aggregated metrics), then its secondary rows, each indented in the primary column
  as `  └ <secondary-name>`.
- Column set is the single-dimension column set for the primary (`Developer` or
  `Project`) + Commits + the metric column(s). There is no separate secondary-name
  column — the nesting lives in the primary column.

Example (`--by dev --drilldown project --metric all`):

```
Developer              Commits   Added  Deleted      Net    Churn
satya@bluecopa.com         773 366,453  204,952 +161,501  571,405
  └ connectors            400 200,000  100,000 +100,000  300,000
  └ api-core              373 166,453  104,952  +61,501  271,405
ravi@bluecopa.com          176 304,153   66,529 +237,624  370,682
  └ ingestion             176 304,153   66,529 +237,624  370,682
```

**CSV (`--csv`):** machine-friendly **flat** rows with explicit `dev,project`
columns (both populated on every row), ordered hierarchically (primary groups in
sort order, secondary rows within). **No** tree glyphs and **no** subtotal rows —
those are a terminal presentation affordance only. This keeps the CSV clean for
spreadsheets/BI tools (one row per dev×project cell).

## Data & correctness

- The drill-down data is the existing `(primary, secondary)` aggregation (the
  `by: 'dev-project'` query) for the range, fetched with **no SQL `top` limit** (the
  `--top` limit applies to primary groups in JS).
- Each primary group's **subtotal = the sum of its secondary rows**. This is exact:
  every commit belongs to exactly one repo, so `COUNT(DISTINCT sha)` and the
  added/deleted sums partition cleanly across a developer's projects (and vice
  versa). No double counting.

## Components / changes (small, isolated)

- **store / pipeline:** expose the unlimited `(primary, secondary)` rows for a range
  in drill-down mode (e.g. honor a sentinel/large top, or a dedicated query path).
  No schema change.
- **report.ts:** new render path that groups rows by primary, computes subtotals,
  applies primary ordering + top-N, orders secondaries, and emits the nested table;
  plus a flat-CSV variant for drill-down.
- **cli.ts:** add the `--drilldown` option with `choices`, the validation rules above,
  and routing to the new render path.

## Testing

- Grouping + subtotal-equals-sum (exact added/deleted/commits/net/churn).
- Primary groups ordered by sort on totals; secondary rows ordered by sort.
- `--top N` limits primary groups, not secondary rows (a group with > N projects
  still shows all its projects; only the number of groups is capped).
- CSV drill-down emits flat `dev,project` rows (no glyphs, no subtotal rows), in
  hierarchical order.
- Each rejected combination (`--drilldown` == `--by`; with `--by dev-project`; with
  `--trend`) throws a clear error.
- Inverse direction (`--by project --drilldown dev`) groups correctly.

## Out of scope (YAGNI)

- Per-group secondary limit; nesting deeper than two levels; new metrics; changing
  the existing flat `--by dev-project` behavior; trend + drilldown combined.
