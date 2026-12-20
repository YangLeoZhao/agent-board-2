// The interfaces the server calls and the tests fake. A rejected promise is a
// failure the caller retries (server/effects.ts); a refusal by GitHub is a resolved answer.
// Every call settles, resolved or rejected, within 60 seconds: the adapter gives each
// request a deadline (AbortSignal.timeout), and a call past it rejects. The server
// waits for no call before its timers run, but an effect waits for its own call.
// Every write is safe to repeat after a restart: mergePr and updateBranch are pinned
// (`server/github/calls.ts`), postStatus posts a review's findings once per review job, and notify opens
// one issue per open fault, finding it by its title before opening another (§3.12).

import type {
  ChangedFile,
  EffectPayloads,
  EventPayloads,
  FaultRow,
  GitHubGrant,
  JobKind,
  Observation,
  Sha,
  Ts,
} from "./types.ts";

type Answer<K extends "BranchAnswered" | "MergeAnswered"> = Omit<EventPayloads[K], "ticket">;

export interface GitHubPort {
  observePr(pr_number: number): Promise<Observation>;
  // Main's required checks. Red only after a failed run was rerun once and failed
  // again (issue 11), for the observer's reading and ProbeMain's alike.
  observeMain(): Promise<EventPayloads["MainObserved"]>;
  // `beforeWrite` runs after the adapter's reading and before its write; a throw from it stops the write.
  mergePr(effect: EffectPayloads["MergePr"], beforeWrite?: () => void): Promise<Answer<"MergeAnswered">>;
  updateBranch(effect: EffectPayloads["UpdateBranch"], beforeWrite?: () => void): Promise<Answer<"BranchAnswered">>;
  rerunCi(effect: EffectPayloads["RerunCi"]): Promise<void>;
  postStatus(effect: EffectPayloads["PostStatus"]): Promise<void>;
  // The files `head` changes against its merge base with `base`, each with the lines it adds:
  // what a review's findings must point at (design §3.7). `base` is main as the lease named it.
  changedLines(base: Sha, head: Sha): Promise<ChangedFile[]>;
  // A build's token can write branches and pull requests and read Actions (failed CI
  // logs), nothing wider; a review's can only read.
  mintToken(kind: JobKind): Promise<GitHubGrant>;
}

export interface AlertPort {
  // Opens, comments on or closes the fault's alert issue (§3.12).
  // Returns null when a resolve is a no-op because no issue was ever opened.
  notify(fault: FaultRow): Promise<{ issue_number: number | null }>;
  // Returns true if the alert issue has been closed on GitHub (owner acknowledgement, §3.12).
  isClosed(issue_number: number): Promise<boolean>;
}

export interface Clock {
  now(): Ts;
}
