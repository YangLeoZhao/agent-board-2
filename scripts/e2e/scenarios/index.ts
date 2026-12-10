// The scenarios of design §6, in its order.
import type { Scenario } from "../world.ts";
import { straight } from "./s1-straight.ts";
import { reviewChanges } from "./s2-review-changes.ts";
import { runnerDies } from "./s3-runner-dies.ts";
import { movingMain } from "./s4-moving-main.ts";
import { ownerPaths } from "./s5-owner-paths.ts";
import { ciFails } from "./s6-ci-fails.ts";
import { ownerIntervenes } from "./s7-owner-intervenes.ts";
import { crashes } from "./s8-crashes.ts";
import { outside } from "./s9-outside.ts";

export const SCENARIOS: readonly Scenario[] = [straight, reviewChanges, runnerDies, movingMain, ownerPaths, ciFails, ownerIntervenes, crashes, outside];
