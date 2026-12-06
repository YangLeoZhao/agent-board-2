// What the server calls and the tests fake. Calls and sources: design §4.3, §10.2.
import type {
  BranchOutcome, CiReading, FaultRow, GithubGrant, JobKind, MergeOutcome,
  Observation, Phase, Sha, Ts,
} from './types';

export interface GitHubPort {
  observePr(pr: number): Promise<Observation>;
  observeMain(): Promise<{ main_sha: Sha; ci: CiReading }>;
  // Always answers; `error` at worst. Every answer but `merged` carries a reading.
  mergePr(req: { pr: number; sha: Sha; method: string }): Promise<{
    outcome: MergeOutcome;
    merge_sha: Sha | null;
    observation: Observation | null;
  }>;
  updateBranch(req: { pr: number; branch: string; head_sha: Sha; main_sha: Sha }): Promise<{
    outcome: BranchOutcome;
    sha: Sha | null;
    observation: Observation | null;
  }>;
  rerunCi(req: { sha: Sha; runs: number[] }): Promise<void>;
  postStatus(req: { pr: number; sha: Sha; phase: Phase }): Promise<void>;
  // One repository. A build token writes branches and PRs, a review token reads.
  mintToken(kind: JobKind): Promise<GithubGrant>;
}

export interface AlertPort {
  notify(fault: FaultRow): Promise<void>;
}

export interface Clock {
  now(): Ts;
}
