// The scripted agent ends with status 1 once its tree is gone, and never loops in mkdir (#384); with its
// tree there it holds until `until_ms` and ends with status 0. Started directly, without the stack.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { tempDir } from "../../core/test/temp.ts";

const AGENT = new URL("./agent.ts", import.meta.url).pathname;
const ticket = (plan: object) => `# T1: x\n\n\`\`\`e2e\n${JSON.stringify({ key: "k", ...plan })}\n\`\`\`\n`;

function tree() {
  const dir = tempDir("e2e-agent-");
  const work = join(dir, "sandboxes", "sandbox-1", "work");
  const job = join(dir, "sandboxes", "sandbox-1", "job");
  mkdirSync(work, { recursive: true });
  mkdirSync(job, { recursive: true });
  return { dir, work, job };
}

// The child's exit status, or "running" if it has not ended within 5 seconds.
function exited(child: ChildProcess): Promise<number | null | "running"> {
  return Promise.race([
    new Promise<number | null>((r) => child.once("exit", (code) => r(code))),
    new Promise<"running">((r) => setTimeout(() => r("running"), 5_000)),
  ]);
}

async function until(what: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("an agent holding until a minute ahead ends with status 1 once its tree is deleted", async () => {
  const { dir, work, job } = tree();
  writeFileSync(join(job, "ticket.md"), ticket({ build: [{ until_ms: Date.now() + 60_000 }] }));
  const child = spawn(process.execPath, [AGENT], { cwd: work, stdio: "ignore" });
  try {
    const status = exited(child);
    await until(() => existsSync(join(dir, "sandboxes", ".e2e-held", "k")), 5_000);
    rmSync(dir, { recursive: true, force: true });
    expect(await status).toBe(1);
    expect(existsSync(dir)).toBe(false);
  } finally {
    child.kill("SIGKILL");
  }
}, 20_000);

test.each([
  ["writes a nested file", { write: { "a/b/c.txt": "x\n" } }],
  ["sets its CI rule", { ci: "fail" }],
  ["counts its attempt", {}],
])("an agent whose tree is deleted before it %s ends with status 1", async (_, build) => {
  const { work, job } = tree();
  const fifo = join(job, "ticket.md");
  execFileSync("mkfifo", [fifo]);
  const child = spawn(process.execPath, [AGENT], { cwd: work, stdio: "ignore" });
  // Opening the pipe for writing waits for the agent to open it for reading: its tree is deleted after.
  const writer = spawn("sh", ["-c", 'exec 3>"$0"; rm -rf "$1"; printf %s "$2" >&3', fifo, work, ticket({ build: [build] })], { stdio: "ignore" });
  try {
    expect(await exited(child)).toBe(1);
  } finally {
    child.kill("SIGKILL");
    writer.kill("SIGKILL");
  }
}, 20_000);

test("an agent whose tree is left alone holds until until_ms, then ends with status 0", async () => {
  const { work, job } = tree();
  const untilMs = Date.now() + 1_000;
  writeFileSync(join(job, "ticket.md"), ticket({ build: [{ until_ms: untilMs }] }));
  const child = spawn(process.execPath, [AGENT], { cwd: work, stdio: "ignore" });
  try {
    expect(await exited(child)).toBe(0);
    expect(Date.now()).toBeGreaterThanOrEqual(untilMs);
    expect(readFileSync(join(work, ".e2e", "attempts", "k"), "utf8")).toBe("1");
  } finally {
    child.kill("SIGKILL");
  }
}, 20_000);
