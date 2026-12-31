// A vitest reporter for CI (scripts/vitest-tmp.sh): the first test over its limit ends the run, with
// exit 1 and its name, so that two that hang, or one whose clean-up hangs too, cannot outlast the job
// and have GitHub cut it off with no failure and no name. vitest.setup.ts prints the line it reads, as
// the test's limit passes; such a test has failed already, so no run that would pass is ended. The
// time a run has taken is never looked at: a slow machine ends nothing.
import type { Reporter, TestCase, Vitest } from "vitest/node";

const MARK = "over its limit: ";
// How long the run has, once a test is over its limit, to end by itself: its clean-up may hold it.
const GRACE_MS = Number(process.env["HANG_GRACE_MS"] ?? 45_000);

export default class HangReporter implements Reporter {
  private vitest: Vitest | undefined;
  private hung = false;
  private cancelled = false;

  onInit(vitest: Vitest): void {
    this.vitest = vitest;
  }

  onUserConsoleLog(log: { content: string }): void {
    if (this.hung || !log.content.startsWith(MARK)) return;
    this.hung = true;
    const rest = log.content.slice(MARK.length).trimEnd();
    console.log(`::error::hung: ${rest}; the run ends here, and the tests after it are not run`);
    setTimeout(() => {
      console.log(`::error::the run did not end ${GRACE_MS / 1000} s after a test went over its limit, and is left behind`);
      process.exit(1);
    }, GRACE_MS).unref();
  }

  onTestCaseResult(testCase: TestCase): void {
    if (!this.hung || this.cancelled) return;
    const errors = testCase.result().errors ?? [];
    if (!errors.some((e) => e.name?.endsWith("TimeoutError"))) return;
    this.cancelled = true;
    void this.vitest?.cancelCurrentRun("test-failure");
  }
}
