// The interfaces the server calls and the tests fake. A rejected promise is a
// failure the caller retries (server/effects.ts); a refusal by GitHub is a resolved answer.

import type {
  EffectPayloads,
  EventPayloads,
  FaultRow,
  GitHubGrant,
  JobKind,
  Observation,
  Ts,
} from "./types.ts";

type Answer<K extends "BranchAnswered" | "MergeAnswered"> = Omit<EventPayloads[K], "ticket">;

export interface GitHubPort {
  observePr(pr_number: number): Promise<Observation>;
  observeMain(): Promise<EventPayloads["MainObserved"]>;
  mergePr(effect: EffectPayloads["MergePr"]): Promise<Answer<"MergeAnswered">>;
  updateBranch(effect: EffectPayloads["UpdateBranch"]): Promise<Answer<"BranchAnswered">>;
  rerunCi(effect: EffectPayloads["RerunCi"]): Promise<void>;
  postStatus(effect: EffectPayloads["PostStatus"]): Promise<void>;
  // A build's token can write branches and pull requests; a review's can only read (§7.2).
  mintToken(kind: JobKind): Promise<GitHubGrant>;
}

export interface AlertPort {
  // Opens, comments on or closes the fault's alert issue (§3.12).
  notify(fault: FaultRow): Promise<{ issue_number: number }>;
}

export interface Clock {
  now(): Ts;
}
