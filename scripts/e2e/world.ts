// Where a scenario runs: the local stack in CI (scripts/e2e/local.ts) or the deployment and
// the sandbox repository (scripts/e2e/real.ts). A scenario drives the factory only through
// the owner's interface (owner.ts) and causes outside events only through a World.
import type { Owner } from "./owner.ts";

// A ticket's CI outcome (scripts/e2e/fake-github.ts; the sandbox's workflow for the real runs).
export type CiRule = "pass" | "fail" | "flaky" | "error" | "hang";

// What the agent should do, for the scripted agent of the local runs (scripts/e2e/agent.ts).
// The real runs use the real model and give it the ticket's words instead.
export interface Plan {
  readonly build?: readonly { write?: Record<string, string>; remove?: string[]; ci?: CiRule | null; until_ms?: number }[];
  readonly review?: readonly ("approve" | "changes")[];
  // The review asks for changes while the diff adds this line, whatever the attempt (agent.ts).
  readonly changes_on?: string;
  // In a doctor's proposal: what the first and the second runner's checks of it say (the local stack only).
  readonly check?: readonly ("yes" | "no" | "silent")[];
}

export interface World {
  readonly name: "local" | "real";
  readonly owner: Owner;
  // How long the factory may take to settle one ticket here.
  readonly patienceMs: number;
  // The ticket's body: the words, and for the scripted agent the plan.
  body(words: string, plan: Plan): string;

  // GitHub, as a person: commits by Leo, and his actions on pull requests.
  push(branch: string, files: Record<string, string | null>, message: string): Promise<string>;
  // An approval of `sha`, the head the scenario checked: if the PR has moved on, it approves that commit,
  // which the factory does not count for the new head.
  approvePr(pr: number, sha: string): Promise<void>;
  closePr(pr: number): Promise<void>;
  // GitHub's "update branch" on the PR, as Leo: main merged into its branch, refused unless its head is `head`.
  updatePr(pr: number, head: string): Promise<void>;
  // A commit's parents, as GitHub reports them.
  parents(sha: string): Promise<string[]>;
  // A merge of `sha`, the head the scenario checked: GitHub refuses it (409) if the PR's head has moved.
  mergePr(pr: number, sha: string): Promise<string>;
  mainSha(): Promise<string>;

  // The runner and the server.
  killRunner(): Promise<void>;
  startRunner(): Promise<void>;
  restartServer(): Promise<void>;
  // Holds the next merge call's answer until `release` (local), or lets it go (real).
  holdMergeAnswer(): { release(): void };

  // The env `step` ran with, to replay the log (replay.ts).
  readonly configText: string;
  log(line: string): void;
}

export interface Scenario {
  readonly id: string; // "6.1"
  readonly title: string;
  // How many assertions a run makes: a run that makes fewer has lost one (scripts/e2e/scenarios.test.ts).
  readonly asserts: number;
  run(w: World): Promise<void>;
}

export const counted = { asserts: 0 };

export function assert(ok: unknown, what: string): asserts ok {
  counted.asserts++;
  if (!ok) throw new Error(`assertion failed: ${what}`);
}
