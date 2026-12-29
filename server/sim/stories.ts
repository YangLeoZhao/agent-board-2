// The rare cases the floors count, each told step by step in a run of its own (world.ts, SimOptions.story) with every
// check of the simulation, so that their floors do not rest on which seeds draw them.
import type { TicketRow } from "../../core/types.ts";
import type { SimGitHub } from "./github.ts";
import type { Act } from "./reviewer.ts";

// What a runner's review is told to report: a verdict, or that it saw the model token.
export type Told = "approve" | "changes" | "leak";

export interface Stage {
  readonly github: SimGitHub;
  build(): Promise<void>; // a runner takes the build and pushes
  review(told: Told): Promise<void>; // a runner takes the review of the seat claude and reports
  ci(outcome: "pass" | "fail"): Promise<void>; // the CI running on the head ends
  outside(act: Act): Promise<void>; // the reviewer outside, once its seat's job waits
  resume(): Promise<void>; // the owner resumes the factory
  until(what: string, met: (ticket: TicketRow, halted: boolean) => boolean): Promise<void>;
}

interface Story {
  readonly outside: boolean; // both seats required
  readonly tell: (stage: Stage) => Promise<void>;
}

export const STORIES = {
  "review-leak": {
    outside: false,
    async tell(s) {
      await s.build();
      await s.ci("pass");
      await s.review("leak");
      await s.until("the ticket to park", (t) => t.phase === "parked");
    },
  },
  "ci-again": {
    outside: false,
    async tell(s) {
      await s.build();
      s.github.setMainCi("fail");
      await s.until("the halt on a red main", (_, halted) => halted);
      await s.ci("fail");
      await s.until("the result thrown away", (t) => t.ci === "none");
      s.github.setMainCi("pass");
      await s.resume();
      await s.ci("fail");
      await s.ci("fail");
      await s.until("the rework", (t) => t.phase === "build");
    },
  },
  outside: {
    outside: true,
    async tell(s) {
      await s.build();
      await s.ci("pass");
      await s.outside("refused");
      await s.review("approve");
      await s.outside("changes");
      await s.build();
      await s.ci("pass");
      await s.outside("old");
      await s.outside("approve");
      await s.outside("again");
      await s.review("changes");
      await s.until("the rework", (t) => t.phase === "build");
    },
  },
} satisfies Record<string, Story>;

export type StoryName = keyof typeof STORIES;

export const isStory = (name: string): name is StoryName => Object.hasOwn(STORIES, name);
