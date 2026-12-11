import type { Probe } from "../sandbox.ts";
import { probe as p01 } from "./01-merge-names-head.ts";
import { probe as p02 } from "./02-merge-behind-main.ts";
import { probe as p03 } from "./03-merge-needs-approval.ts";
import { probe as p04 } from "./04-author-cannot-approve.ts";
import { probe as p05 } from "./05-commit-dismisses-approval.ts";
import { probe as p06 } from "./06-branch-update-dismissal.ts";
import { probe as p07 } from "./07-merge-branch-answers.ts";
import { probe as p08 } from "./08-squash-tree-equals-head.ts";
import { probe as p09 } from "./09-rerun-failed-jobs.ts";
import { probe as p10 } from "./10-fingerprint-stability.ts";
import { probe as p11 } from "./11-codeowners-paths.ts";
import { probe as p12 } from "./12-token-scope.ts";
import { probe as p13 } from "./13-cancelled-not-failure.ts";
import { probe as p14 } from "./14-conversation-resolution.ts";
import { probe as p15 } from "./15-github-owner-path.ts";
import { probe as p16 } from "./16-merge-already-merged.ts";
import { probe as p17 } from "./17-git-push-workflow.ts";

export const PROBES: readonly Probe[] = [
  p01, p02, p03, p04, p05, p06, p07, p08, p09, p10, p11, p12, p13, p14, p15, p16, p17,
];
