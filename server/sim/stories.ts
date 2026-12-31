// The rare cases the aggregate's floors count, each told step by step on one ticket, in a run of its own with every check of
// the simulation (T399): the first chunk of seeds adds what they fired (sim-chunk.ts), so a floor no longer rests on which
// seeds draw them. world.ts tells a story where the drain begins; the drain and the end checks follow. A change of the
// ticket's rules that alters a story's path fails that story by name, and the story is changed with the rule.
import type { FactoryRow, TicketRow } from "../../core/types.ts";
import type { SimGitHub } from "./github.ts";

// What the runner that takes the review reports (runner.ts).
export type Told = "approve" | "changes" | "leak";
// One act of the reviewer outside and the one answer allowed for it (reviewer.ts `play`).
export type Act = "approve" | "changes" | "refused" | "old" | "again";

// What a story may do. `build`, `review` and `ci` wait for their job or run first; `until` ticks the clock and the alarm
// until `met` holds of the one ticket and the factory, and fails the run as `Story` after 60 ticks.
export interface Stage {
  readonly github: SimGitHub;
  build(): Promise<void>;
  review(told: Told): Promise<void>;
  ci(outcome: "pass" | "fail" | "error"): Promise<void>;
  outside(act: Act): Promise<void>;
  resume(): Promise<void>;
  halt(): Promise<void>; // the owner's
  resumeUnlessRed(): Promise<void>; // the owner's, judged as it is answered (world.ts)
  until(what: string, met: (t: TicketRow, f: FactoryRow) => boolean): Promise<void>;
}

export interface Story {
  readonly outside: boolean; // both seats required, and the reviewer outside answers for `instinct`
  tell(stage: Stage): Promise<void>;
}

// The ticket's head when first asked, and after that whether it is another.
const moved = (): ((t: TicketRow) => boolean) => {
  let first: string | null | undefined;
  return (t) => {
    if (first === undefined) first = t.head_sha;
    return t.head_sha !== first;
  };
};

export const STORIES = {
  "review-leak": {
    outside: false,
    async tell(s) {
      await s.build();
      await s.ci("pass");
      await s.review("leak");
      await s.until("the ticket is parked", (t) => t.phase === "parked");
    },
  },
  "ci-again": {
    outside: false,
    async tell(s) {
      await s.build();
      s.github.setMainCi("fail");
      await s.until("the factory is halted", (_t, f) => f.halted);
      await s.ci("fail");
      await s.until("the ticket's ci is none", (t) => t.ci === "none");
      s.github.setMainCi("pass");
      await s.resume();
      await s.ci("fail");
      await s.ci("fail");
      await s.until("the phase is build", (t) => t.phase === "build");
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
      await s.until("the phase is build", (t) => t.phase === "build");
    },
  },
  "lost-update": {
    outside: false,
    async tell(s) {
      await s.build();
      await s.ci("pass");
      s.github.loseUpdates = true;
      s.github.advanceMain("pass");
      await s.review("approve");
      await s.until("the ticket's head is another", moved());
      s.github.loseUpdates = false;
      await s.ci("pass");
      await s.review("approve");
    },
  },
  // T425: a resume unless main is red, refused for the red main's halt, hands the owner's halt to the red main, and the
  // factory ends it by itself once main is green (spec/Halt.tla ResumeUnlessRed, GreenEnds).
  "handed-over": {
    outside: false,
    async tell(s) {
      await s.build();
      s.github.setMainCi("fail");
      await s.until("the factory is halted for the reason baseline", (_t, f) => f.halted && f.halt_reason === "baseline");
      await s.resumeUnlessRed(); // refused: the halt is not the owner's
      await s.halt();
      await s.resumeUnlessRed(); // handed over
      s.github.setMainCi("pass");
      await s.until("the factory runs", (_t, f) => !f.halted); // the stage resumes only the owner's halt, and this is not
      await s.ci("pass");
      await s.review("approve");
    },
  },
} as const satisfies Record<string, Story>;

export type StoryName = keyof typeof STORIES;

// The actions whose floors rest on the stories alone (T424): each fires in fewer than 20 of the 1,000 seeds, so a change that
// only reshuffles the draws can bring it to 0. Every other floor rests on the seeds alone (check-aggregate.ts).
export const RARE = [
  "ReviewLeak", // the model token found in a review: only a runner that leaks draws it (review-leak)
  "CiAgain", // CI asked for again after Baseline threw a result away on a red main (ci-again)
  "CiBlame", // CI failed twice while main is green, so the change is at fault (ci-again)
  "Outside.changes", // the reviewer outside asks for changes, only in the runs that have it (outside)
  "Outside.refused", // a finding of the reviewer outside off the diff, refused (outside)
  "Outside.again", // an answer of the reviewer outside sent again by the same key (outside)
] as const;

export const isStory = (name: string): name is StoryName => Object.hasOwn(STORIES, name);
