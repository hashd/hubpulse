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
