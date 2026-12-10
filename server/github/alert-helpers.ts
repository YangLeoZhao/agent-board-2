// Shared GitHub alert issue helpers used by both server/github/alerts.ts
// and server/health-worker.ts. Must stay dependency-free so the standalone
// health-check Worker imports only this module and server/github/auth.ts.

export interface GitHubIssueLabel {
  readonly name?: string;
}

export interface GitHubIssue {
  readonly number: number;
  readonly title: string;
  readonly state?: string;
  readonly created_at?: string;
  readonly updated_at?: string;
  readonly closed_at?: string | null;
  readonly comments?: number;
  readonly labels?: readonly (string | GitHubIssueLabel)[];
  readonly pull_request?: unknown;
  readonly user?: { readonly login?: string; readonly type?: string } | null;
}

export function splitRepo(repo: string, label = "alerts.repo"): [string, string] {
  const parts = repo.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`${label} must be "owner/repo", got ${JSON.stringify(repo)}`);
  }
  return [parts[0], parts[1]];
}

export function normalizeMention(mention: string): string {
  const trimmed = mention.trim();
  if (trimmed === "") return "";
  return trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
}

export function isOwnIssue(issue: GitHubIssue, title: string, botLogin: string): boolean {
  return issue.pull_request === undefined && issue.title === title && issue.user?.login === botLogin;
}
