// The real world: the deployed factory, the sandbox repository on GitHub, and the runner as
// a launchd job on the Mac (scripts/runner-service/). Leo runs it from his own account on
// the Mac (scripts/e2e/main.ts): GitHub actions are his, through `gh` and git with his
// sign-in; the runner is stopped and started with sudo launchctl; the server is restarted
// by deploying it again. Every outside command goes through `exec`, which the test of
// this file replaces (real.test.ts), so a wrong command fails in CI, not on Leo's time.
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Owner } from "./owner.ts";
import type { Plan, World } from "./world.ts";

export type Exec = (cmd: string, args: readonly string[], opts?: { cwd?: string; input?: string }) => string;
export const run: Exec = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { encoding: "utf8", stdio: ["pipe", "pipe", "inherit"], ...opts }).trim();

export const LABEL = "com.agentboard2.runner";
export const PLIST = `/Library/LaunchDaemons/${LABEL}.plist`;
const WRANGLER = "wrangler@4.116.0";

export interface RealOptions {
  readonly url: string; // the Worker
  readonly token: string; // the owner's token
  readonly repo: string; // factory.deploy.json's repo.name
  readonly clone: string; // a clone of the sandbox repository, with Leo's push access
  readonly checkout: string; // agent-board-2 at the deployed commit, for `wrangler deploy`
  readonly configText: string; // factory.deploy.json
  readonly exec?: Exec;
  readonly log?: (line: string) => void;
}

export class RealWorld implements World {
  readonly name = "real" as const;
  // A session on Leo's account can stop on its usage limit; the runner waits it out (design §9).
  readonly patienceMs = 3 * 60 * 60 * 1000;
  readonly owner: Owner;
  readonly configText: string;
  private readonly o: RealOptions;
  private readonly exec: Exec;

  constructor(o: RealOptions) {
    this.o = o;
    this.exec = o.exec ?? run;
    this.configText = o.configText;
    this.owner = new Owner(() => o.url, o.token, (l) => this.log(l));
  }

  log(line: string): void {
    (this.o.log ?? ((l: string) => console.log(l)))(`${new Date().toISOString()} ${line}`);
  }

  // The real model gets words. The plan's first build is spelled out so a model does it exactly,
  // and its CI rule names the file the sandbox's workflow reads for this ticket (scripts/e2e/agent.ts).
  body(words: string, plan: Plan): string {
    const first = plan.build?.[0];
    const lines = [words, ""];
    for (const [path, text] of Object.entries(first?.write ?? {})) lines.push(`- Create or replace \`${path}\` so that it contains exactly: ${JSON.stringify(text)}`);
    if (typeof first?.ci === "string") {
      lines.push(`- Create \`.e2e/ci/T<n>\`, where <n> is this ticket's number (the first line of ../job/ticket.md reads "# T<n>: ..."), containing exactly the line \`${first.ci}\`.`);
    }
    return `${lines.join("\n")}\n`;
  }

  private gh(args: readonly string[]): string {
    return this.exec("gh", ["api", ...args]);
  }

  async push(branch: string, files: Record<string, string | null>, message: string): Promise<string> {
    const c = this.o.clone;
    this.exec("git", ["-C", c, "fetch", "-q", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    this.exec("git", ["-C", c, "checkout", "-q", "-B", branch, `origin/${branch}`]);
    for (const [path, text] of Object.entries(files)) {
      const at = join(c, path);
      if (text === null) rmSync(at, { force: true });
      else {
        mkdirSync(dirname(at), { recursive: true });
        writeFileSync(at, text);
      }
    }
    this.exec("git", ["-C", c, "add", "-A"]);
    this.exec("git", ["-C", c, "commit", "-q", "-m", message]);
    this.exec("git", ["-C", c, "push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
    return this.exec("git", ["-C", c, "rev-parse", "HEAD"]);
  }

  async approvePr(pr: number): Promise<void> {
    this.gh(["-X", "POST", `repos/${this.o.repo}/pulls/${pr}/reviews`, "-f", "event=APPROVE"]);
  }
  async closePr(pr: number): Promise<void> {
    this.gh(["-X", "PATCH", `repos/${this.o.repo}/pulls/${pr}`, "-f", "state=closed"]);
  }
  // As Leo, around the factory. Branch protection binds admins too (setup record 1.5): this
  // merge is refused unless the PR meets the rules, which a factory PR in `ci` does not.
  async mergePr(pr: number): Promise<string> {
    return this.gh(["-X", "PUT", `repos/${this.o.repo}/pulls/${pr}/merge`, "-f", "merge_method=squash", "--jq", ".sha"]);
  }
  async mainSha(): Promise<string> {
    return this.gh([`repos/${this.o.repo}/git/ref/heads/main`, "--jq", ".object.sha"]);
  }

  // Killed, not stopped: no report goes out, and the job's lease must expire (design §6.3).
  // Then booted out, so launchd does not start it again before the scenario does.
  async killRunner(): Promise<void> {
    this.exec("sudo", ["launchctl", "kill", "SIGKILL", `system/${LABEL}`]);
    this.exec("sudo", ["launchctl", "bootout", `system/${LABEL}`]);
    this.log("runner: killed and booted out");
  }
  async startRunner(): Promise<void> {
    this.exec("sudo", ["launchctl", "bootstrap", "system", PLIST]);
    this.log("runner: bootstrapped");
  }
  // A deploy of the same commit starts the Durable Object afresh.
  async restartServer(): Promise<void> {
    this.exec("npx", ["--yes", WRANGLER, "deploy"], { cwd: this.o.checkout });
    this.log("server: deployed again");
  }
  // GitHub's answer cannot be held: the restart races the merge call instead (design §6.8).
  holdMergeAnswer(): { release(): void } {
    return { release() {} };
  }
}
