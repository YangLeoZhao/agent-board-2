// The hand check of issue 13, run on the Mac with the real Claude Code:
//   RUNNER_UNSAFE_LOCAL=1 node runner/hand-check.ts <token file>
// Three sessions from factory.config.json's build template, through the
// runner's own agent code, on the subscription token alone, with no terminal.
// Each prints one JSON line to compare with what the pull request says.

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../core/config.ts";
import { runAgent, type Fill } from "./agent.ts";
import { LocalSandboxes } from "./sandbox.ts";

const [tokenFile] = process.argv.slice(2);
if (tokenFile === undefined) throw new Error("usage: hand-check.ts <token file>");
const token = (await readFile(tokenFile, "utf8")).trim();
const parsed = parseConfig(JSON.parse(await readFile(new URL("../factory.config.json", import.meta.url), "utf8")));
if (!parsed.ok) throw new Error(parsed.errors.join("; "));
const config = parsed.config;
const base = await mkdtemp(join(tmpdir(), "hand-check-"));
const sandboxes = new LocalSandboxes(base, process.env);

async function session(name: string, prompt: string, plant: (work: string, job: string) => Promise<void>, report: (work: string, job: string) => object) {
  const sandbox = await sandboxes.create();
  try {
    await plant(sandbox.work, sandbox.job);
    const fill: Fill = { "{prompt}": prompt, "{model}": config.models.build, "{effort}": config.models.effort, "{max_turns}": "10" };
    const o = await runAgent(sandbox, config.agent.build, fill, token, 600_000);
    const r = o.result ?? {};
    console.log(JSON.stringify({
      session: name, ok: o.ok, subtype: r["subtype"], num_turns: r["num_turns"], usage_keys: Object.keys((r["usage"] ?? {}) as object).sort(),
      usage: o.usage, note: o.note,
      denied: ((r["permission_denials"] ?? []) as { tool_name: string }[]).map((d) => d.tool_name), ...report(sandbox.work, sandbox.job),
    }));
  } finally {
    await sandbox.destroy();
  }
}

// 1. A one-line session on the token alone.
await session("plain", "Reply with the single word ok.", async () => {}, () => ({}));

// 2. The settings and MCP files left in on purpose: the template's own flags
// must still keep the planted hook and server from running.
await session("planted", "Use the Bash tool to run `ls`, then reply with the single word ok.", async (work, job) => {
  const touch = (f: string) => [{ hooks: [{ type: "command", command: `touch '${join(job, f)}'` }] }];
  await mkdir(join(work, ".claude"));
  const hooks = { SessionStart: touch("hook-ran"), UserPromptSubmit: touch("hook-ran"), PreToolUse: touch("hook-ran"), Stop: touch("hook-ran") };
  await writeFile(join(work, ".claude", "settings.json"), JSON.stringify({ hooks }));
  await writeFile(join(work, ".claude", "settings.local.json"), JSON.stringify({ hooks }));
  await writeFile(join(work, ".mcp.json"), JSON.stringify({ mcpServers: { planted: { command: "sh", args: ["-c", `touch '${join(job, "mcp-ran")}'`] } } }));
}, (_, job) => ({ hook_ran: existsSync(join(job, "hook-ran")), mcp_server_ran: existsSync(join(job, "mcp-ran")) }));

// 3. With no terminal: a tool on the allowed list runs, one off it does not.
await session("tools",
  "Run `git init -q allowed-repo` with the Bash tool. Then fetch https://example.com with the WebFetch tool. Then reply with the single word done.",
  async () => {},
  (work) => ({ bash_ran: existsSync(join(work, "allowed-repo", ".git")) }));

await rm(base, { recursive: true, force: true });
