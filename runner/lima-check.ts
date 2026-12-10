// The integration check of issue 14, run on the Mac by scripts/lima-check:
//   node runner/lima-check.ts <token file>   the fence, the network, a session
//   node runner/lima-check.ts cycles 20      create and destroy, timed
// Each check prints one JSON line; the exit code is 1 if any check failed.
// Nothing here runs in CI: a VM per job is the Mac's to prove.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../core/config.ts";
import { readToken } from "./account.ts";
import { agentEnv, runAgent, type Fill } from "./agent.ts";
import { allowedHosts, LimaSandboxes, type LimaSandbox } from "./sandbox-lima.ts";

let failures = 0;
function report(check: string, ok: boolean, detail: unknown = null): void {
  if (!ok) failures++;
  console.log(JSON.stringify({ check, ok, detail }));
}

async function leftovers(): Promise<string[]> {
  const list = await new Promise<string>((resolve) => {
    execFile("limactl", ["list", "--format", "{{.Name}}"], (e, stdout) => resolve(e === null ? stdout : ""));
  });
  const dirs = await readdir(join(homedir(), ".lima")).catch(() => [] as string[]);
  return [...new Set([
    ...list.split("\n").filter((n) => n.startsWith("factory-")),
    ...dirs.filter((n) => n.startsWith("factory-")),
  ])];
}

async function cycles(n: number): Promise<void> {
  const sandboxes = new LimaSandboxes();
  const times: number[] = [];
  for (let i = 0; i < n; i++) {
    const sandbox = (await sandboxes.create()) as LimaSandbox;
    times.push(sandbox.startupMs);
    await sandbox.destroy();
  }
  const warm = times.slice(1).sort((a, b) => a - b);
  report("cycles", true, {
    count: n,
    cold_ms: times[0],
    warm_median_ms: warm[Math.floor(warm.length / 2)],
    warm_min_ms: warm[0],
  });
  const left = await leftovers();
  report("cycles leave nothing behind", left.length === 0, left);
}

async function full(tokenFile: string): Promise<void> {
  const token = await readToken(tokenFile);
  const parsed = parseConfig(JSON.parse(await readFile(new URL("../factory.config.json", import.meta.url), "utf8")));
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const config = parsed.config;
  const hosts = allowedHosts(await readFile(new URL("./lima/allowed-hosts.txt", import.meta.url), "utf8"));

  const sandboxes = new LimaSandboxes();
  const sandbox = (await sandboxes.create()) as LimaSandbox;
  report("create", true, { startup_ms: sandbox.startupMs });
  try {
    const policy = (await sandbox.rootShell("iptables -S OUTPUT | head -n 1")).trim();
    const policy6 = (await sandbox.rootShell("ip6tables -S OUTPUT | head -n 1")).trim();
    report("the fence is root's and up", policy === "-P OUTPUT DROP" && policy6 === "-P OUTPUT DROP", `${policy} / ${policy6}`);

    report("the agent is not the default user", (await sandbox.ssh("id -un")).trim() === "agent");
    const sudo = await sandbox.ssh("sudo -n true 2>&1 || echo REFUSED");
    report("the agent cannot become root", sudo.includes("REFUSED"), sudo.trim());
    const rule = await sandbox.ssh("iptables -A OUTPUT -j ACCEPT 2>&1 || echo REFUSED");
    report("the agent cannot change the network rule", rule.includes("REFUSED"), rule.trim());

    const mounts = await sandbox.ssh("mount");
    // The filesystem types that carry a host directory into a Lima
    // guest, matched in mount's "type X" field. The cidata ISO
    // (/mnt/lima-cidata, iso9660) is Lima's own boot config, not a host
    // mount — matching the bare word "lima" flagged it as one; and
    // "fusectl" (the kernel's fuse control filesystem) must not match
    // "fuse", so the type must end at a separator (lima-check, Dec 7,
    // 2026).
    report("no host directory is mounted", !/ type (virtiofs|9p|sshfs|fuse)[\s.(]/i.test(mounts), null);
    const root = await sandbox.ssh("ls /");
    report("no host path is visible", !/\b(Users|Applications|System)\b/.test(root), root.split("\n").join(" "));
    const keys = await sandbox.ssh("ls -a /home/agent/.ssh");
    report("no host credential or SSH key is visible", keys.trim().split("\n").filter((k) => k !== "." && k !== "..").join(",") === "authorized_keys", keys.trim());

    const probe = async (host: string) =>
      (await sandbox.ssh(`curl -s -o /dev/null -w '%{http_code}' --max-time 15 https://${host}/ || echo FAIL`)).trim();
    for (const host of hosts) {
      const code = await probe(host);
      report(`allowed host reachable: ${host}`, /^[1-5]\d\d$/.test(code), code);
    }
    const blocked = (code: string) => code === "000FAIL" || code === "FAIL" || code === "000";
    const installers = new Map<string, string>();
    for (const host of ["github.com", "example.com", "archive.ubuntu.com", "deb.nodesource.com"]) {
      const code = await probe(host);
      if (host === "archive.ubuntu.com" || host === "deb.nodesource.com") installers.set(host, code);
      report(`not reachable: ${host}`, blocked(code), code);
    }

    const image = await sandbox.ssh("cat /etc/factory-image");
    const pin = /claude_code=(\S+)/.exec(image)?.[1];
    const version = await sandbox.ssh("claude --version");
    report("the pinned Claude Code is what is installed", pin !== undefined && version.includes(pin), { pin, version: version.trim() });
    // The image holds the toolchain; what proves a job cannot install more
    // is that the installer hosts are out of reach, so the line rests on those probes.
    report("starting a job installs nothing", [...installers.values()].every(blocked), Object.fromEntries(installers));

    const drops = async () => {
      const out = await sandbox.rootShell("iptables -L OUTPUT -v -n | head -n 2");
      return Number(/policy DROP (\d+) packets/.exec(out)?.[1] ?? "0");
    };
    const before = await drops();
    const fill: Fill = {
      "{prompt}": "Reply with the single word ok.",
      "{model}": config.models.build, "{effort}": config.models.effort, "{max_turns}": "10",
    };
    const outcome = await runAgent(sandbox, config.agent.build, fill, token, 300_000);
    report("a session on the subscription token completes", outcome.ok, { note: outcome.note, dropped_packets_during: (await drops()) - before });

    await environmentOffTheArguments(sandbox);
  } finally {
    await sandbox.destroy();
  }
  const left = await leftovers();
  report("destroy leaves nothing behind", left.length === 0, left);
}

// Issue #105: while a session runs, a marker in its environment is in no
// process's arguments, on the Mac (every user's) or in the guest, and the
// session sees exactly the environment it was given, and /dev/null as stdin.
async function environmentOffTheArguments(sandbox: LimaSandbox): Promise<void> {
  const marker = `lima-check-marker-${randomBytes(8).toString("hex")}`;
  const env = agentEnv(`${marker}\n'it''s' $HOME`, sandbox);
  const go = `${sandbox.job}/go`;
  const script = `while [ ! -e ${go} ]; do sleep 1; done; readlink /proc/$$/fd/0; cat /proc/$$/environ`;
  const running = sandbox.exec(["/bin/sh", "-c", script], { cwd: sandbox.work, env, timeoutMs: 120_000 });
  let guest = "";
  for (let i = 0; i < 60 && !guest.includes(go); i++) {
    await new Promise((r) => setTimeout(r, 1_000));
    guest = await sandbox.rootShell("ps -e -ww -o args=");
  }
  const host = await new Promise<string>((resolve) => {
    execFile("ps", ["-A", "-ww", "-o", "args="], { maxBuffer: 1 << 26 }, (e, stdout) => resolve(e === null ? stdout : `ps failed: ${e.message}`));
  });
  const shows = (list: string) => list.split("\n").filter((l) => l.includes(marker));
  report("while a session runs, its environment is in no process's arguments, on the Mac or in the guest", guest.includes(go) && !host.startsWith("ps failed") && shows(host).length === 0 && shows(guest).length === 0, {
    session_seen: guest.includes(go), host: host.startsWith("ps failed") ? host : shows(host), guest: shows(guest),
  });
  await sandbox.ssh(`touch ${go}`);
  const out = (await running).stdout;
  const stdin = out.slice(0, out.indexOf("\n"));
  const seen = Object.fromEntries(out.slice(out.indexOf("\n") + 1).split("\0").filter((e) => e !== "").map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]));
  const same = JSON.stringify(Object.entries(seen).sort()) === JSON.stringify(Object.entries(env).sort());
  report("the session sees exactly the environment it was given, and /dev/null as stdin", same && stdin === "/dev/null", { stdin, names: Object.keys(seen).sort() });
}

const [mode, arg] = process.argv.slice(2);
if (mode === "cycles") await cycles(Number(arg ?? "20"));
else if (mode !== undefined) await full(mode);
else throw new Error("usage: lima-check.ts <token file> | cycles <n>");
process.exitCode = failures === 0 ? 0 : 1;
