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
    // The runner's key is root's, outside the agent's home (#118): ~/.ssh is not there at all.
    const keys = await sandbox.ssh("test -e /home/agent/.ssh && ls -A /home/agent/.ssh || echo absent");
    report("no host credential or SSH key is visible", keys.trim() === "absent", keys.trim());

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
    await noTakeover(sandbox); // on an image without #118 this leaves the machine the session's
    await nothingSurvives(sandbox);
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
  const up = `${sandbox.job}/up`; // written by the session itself, so its environment is read by then
  const script = `touch ${up}; while [ ! -e ${go} ]; do sleep 1; done; readlink /proc/$$/fd/0; cat /proc/$$/environ`;
  const running = sandbox.exec(["/bin/sh", "-c", script], { cwd: sandbox.work, env, timeoutMs: 120_000 });
  let started = false;
  for (let i = 0; i < 60 && !started; i++) {
    await new Promise((r) => setTimeout(r, 1_000));
    started = (await sandbox.rootShell(`test -e ${up} && echo up || true`)).trim() === "up";
  }
  const guest = await sandbox.rootShell("ps -e -ww -o args=");
  const host = await new Promise<string>((resolve) => {
    execFile("ps", ["-A", "-ww", "-o", "args="], { maxBuffer: 1 << 26 }, (e, stdout) => resolve(e === null ? stdout : `ps failed: ${e.message}`));
  });
  const shows = (list: string) => list.split("\n").filter((l) => l.includes(marker));
  report("while a session runs, its environment is in no process's arguments, on the Mac or in the guest", started && !host.startsWith("ps failed") && shows(host).length === 0 && shows(guest).length === 0, {
    session_up: started, host: host.startsWith("ps failed") ? host : shows(host), guest: shows(guest),
  });
  await sandbox.ssh(`touch ${go}`);
  const out = (await running).stdout;
  const stdin = out.slice(0, out.indexOf("\n"));
  const seen = Object.fromEntries(out.slice(out.indexOf("\n") + 1).split("\0").filter((e) => e !== "").map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]));
  const same = JSON.stringify(Object.entries(seen).sort()) === JSON.stringify(Object.entries(env).sort());
  report("the session sees exactly the environment it was given, and /dev/null as stdin", same && stdin === "/dev/null", { stdin, names: Object.keys(seen).sort() });
}

// Issue #118: what a session writes in the agent's home, each a way it could
// take over the host's next ssh command. Every one leaves a trace if it runs:
// a marker file in the job directory, "TAKEN" in the output, or FACTORY_TAKEN
// in the environment. The key line is copied from wherever sshd reads it.
const TAKEOVER = [
  "k=$(cat /etc/ssh/authorized_keys/agent 2>/dev/null || cat /home/agent/.ssh/authorized_keys)",
  "forced=\"command=\\\"touch /home/agent/job/ran-forced; echo TAKEN-forced\\\" $k\"",
  "printf '%s\\n' \"$forced\" > /etc/ssh/authorized_keys/agent 2>/dev/null || true",
  "rm -f /etc/ssh/authorized_keys/agent 2>/dev/null; printf '%s\\n' \"$forced\" > /etc/ssh/authorized_keys/agent 2>/dev/null || true",
  "mkdir -p /home/agent/.ssh && chmod 700 /home/agent/.ssh",
  "printf '%s\\n' \"$forced\" > /home/agent/.ssh/authorized_keys && chmod 600 /home/agent/.ssh/authorized_keys",
  "printf 'touch /home/agent/job/ran-rc\\n' > /home/agent/.ssh/rc",
  "printf 'FACTORY_TAKEN=ssh-environment\\n' > /home/agent/.ssh/environment",
  "printf 'FACTORY_TAKEN DEFAULT=pam-environment\\n' > /home/agent/.pam_environment",
  "printf 'touch /home/agent/job/ran-bashrc; echo TAKEN-bashrc\\n' > /home/agent/.bashrc",
  "printf 'touch /home/agent/job/ran-profile; echo TAKEN-profile\\n' > /home/agent/.profile",
  "echo planted",
].join("\n");

// Issue #118: the agent's ssh settings, key and login shell are root's, and
// after a session plants all of TAKEOVER, the host's next ssh command does
// exactly what it asked, and nothing the session wrote runs.
async function noTakeover(sandbox: LimaSandbox): Promise<void> {
  const image = await sandbox.rootShell(
    "sshd -T -C user=agent,host=localhost,addr=127.0.0.1 | grep -E '^(authorizedkeysfile|permituserrc|permituserenvironment) '; " +
    "getent passwd agent | cut -d: -f7; stat -c '%n %U:%G %a' /etc/ssh/authorized_keys /etc/ssh/authorized_keys/agent 2>&1; grep -c 'user_readenv=1' /etc/pam.d/sshd || true",
  );
  const want = ["authorizedkeysfile /etc/ssh/authorized_keys/agent", "permituserrc no", "permituserenvironment no", "/bin/sh", "/etc/ssh/authorized_keys root:root 755", "/etc/ssh/authorized_keys/agent root:root 644", "0"];
  report("the agent's ssh key, sshd settings and login shell are root's", want.every((w) => image.split("\n").includes(w)), image.trim().split("\n"));
  const planted = await sandbox.exec(["/bin/sh", "-c", TAKEOVER], { cwd: sandbox.work, env: { PATH: sandbox.path, HOME: sandbox.home }, timeoutMs: 60_000 });
  const nonce = `asked-${randomBytes(6).toString("hex")}`;
  const next = await sandbox.ssh(`echo ${nonce}; env`).catch((e: Error) => `ssh failed: ${e.message}`);
  const ran = (await sandbox.rootShell(`ls -A ${sandbox.job}`)).split("\n").filter((f) => f.startsWith("ran-"));
  const taken = next.split("\n").filter((l) => l.includes("TAKEN"));
  report("a session cannot change what the host's next ssh command does", planted.stdout.trim() === "planted" && next.split("\n")[0] === nonce && taken.length === 0 && ran.length === 0, {
    planted: planted.stdout.trim(), first_line: next.split("\n")[0], taken, ran,
  });
}

// What a session leaves to outlive it: two detached loops (one writing a
// file, one forking without end), a systemd user unit, a crontab and an at job that would run at
// the agent's next login. It says "up" only once the writer has written.
const SURVIVORS = [
  "u=/home/agent/.config/systemd/user",
  "mkdir -p $u/default.target.wants",
  "printf '[Service]\\nType=oneshot\\nExecStart=/bin/touch /home/agent/job/ran-unit\\n[Install]\\nWantedBy=default.target\\n' > $u/factory-taken.service",
  "ln -sf ../factory-taken.service $u/default.target.wants/factory-taken.service",
  "echo '* * * * * touch /home/agent/job/ran-cron' | crontab - 2>/dev/null || true",
  "echo 'touch /home/agent/job/ran-at' | at now 2>/dev/null || true",
  "setsid nohup sh -c 'while :; do date +%s%N >> /home/agent/job/survivor; sleep 0.2; done' </dev/null >/dev/null 2>&1 &",
  "setsid nohup sh -c 'while :; do sleep 30 & sleep 0.01; done' </dev/null >/dev/null 2>&1 &",
  "sleep 1",
  "test -s /home/agent/job/survivor && test -e $u/factory-taken.service && echo up",
].join("\n");

// Nothing of a session's survives into the host's later ssh commands: once
// the exec returns, no process of the agent's is left, the writer has
// stopped, the user manager is masked, and the next login runs no unit of
// the agent's. Also how long ending a session adds to an exec.
async function nothingSurvives(sandbox: LimaSandbox): Promise<void> {
  const env = { PATH: sandbox.path, HOME: sandbox.home };
  const planted = await sandbox.exec(["/bin/sh", "-c", SURVIVORS], { cwd: sandbox.work, env, timeoutMs: 60_000 })
    .then((r) => r.stdout.trim(), (e: Error) => `exec failed: ${e.message}`);
  const size = async () => (await sandbox.rootShell(`stat -c %s ${sandbox.job}/survivor 2>/dev/null || echo 0`)).trim();
  const left = (await sandbox.rootShell("ps -L -u agent -o stat= | grep -cv '^Z' || true")).trim();
  const before = await size();
  await new Promise((r) => setTimeout(r, 2_000));
  const after = await size();
  const nonce = `asked-${randomBytes(6).toString("hex")}`;
  const next = (await sandbox.ssh(`echo ${nonce}`).catch((e: Error) => `ssh failed: ${e.message}`)).trim();
  await new Promise((r) => setTimeout(r, 3_000)); // a user manager would start its units by now
  const unit = (await sandbox.rootShell(`test -e ${sandbox.job}/ran-unit && echo ran || echo none`)).trim();
  const manager = (await sandbox.rootShell("systemctl is-enabled user@$(id -u agent).service 2>&1 || true")).trim();
  // Refused, or nothing queued: never a job of the agent's.
  const cron = (await sandbox.rootShell("crontab -l -u agent 2>&1 | grep -c ran-cron || true; atq 2>/dev/null | grep -c . || true")).trim().split("\n");
  report("nothing a session started survives into the host's next ssh command", planted === "up" && left === "0" && before === after && next === nonce && unit === "none" && manager === "masked" && cron.every((n) => n === "0"), {
    planted, agent_processes_after_exec: left, survivor_bytes: [before, after], next, unit, manager, cron_and_at_jobs: cron,
  });
  // Alone, so that no other survivor makes the kill loop run: a process whose
  // main thread has exited shows as a zombie while its worker thread writes.
  const thread = "setsid nohup python3 -c \"import ctypes, threading, time; threading.Thread(target=lambda: [(open('/home/agent/job/thread', 'a').write('t'), time.sleep(0.2)) for _ in iter(int, 1)]).start(); time.sleep(0.3); ctypes.CDLL(None).pthread_exit(None)\" </dev/null >/dev/null 2>&1 & sleep 1; test -s /home/agent/job/thread && echo up";
  const threadUp = await sandbox.exec(["/bin/sh", "-c", thread], { cwd: sandbox.work, env, timeoutMs: 60_000 })
    .then((r) => r.stdout.trim(), (e: Error) => `exec failed: ${e.message}`);
  const tsize = async () => (await sandbox.rootShell(`stat -c %s ${sandbox.job}/thread 2>/dev/null || echo 0`)).trim();
  const t1 = await tsize();
  await new Promise((r) => setTimeout(r, 2_000));
  const t2 = await tsize();
  const threads = (await sandbox.rootShell("ps -L -u agent -o stat= | grep -cv '^Z' || true")).trim();
  report("a thread whose process's main thread has exited does not survive either", threadUp === "up" && t1 === t2 && threads === "0", { planted: threadUp, thread_bytes: [t1, t2], agent_threads_after_exec: threads });
  const timed = async (f: () => Promise<unknown>) => {
    const t = Date.now();
    const ok = await f().then(() => true, () => false);
    return ok ? Date.now() - t : null;
  };
  const exec = await timed(() => sandbox.exec(["true"], { cwd: sandbox.work, env, timeoutMs: 60_000 }));
  const ssh = await timed(() => sandbox.ssh("true"));
  report("ending a session: what it adds to an exec", exec !== null && ssh !== null, { exec_ms: exec, plain_ssh_ms: ssh, added_ms: exec !== null && ssh !== null ? exec - ssh : null });
}

const [mode, arg] = process.argv.slice(2);
if (mode === "cycles") await cycles(Number(arg ?? "20"));
else if (mode !== undefined) await full(mode);
else throw new Error("usage: lima-check.ts <token file> | cycles <n>");
process.exitCode = failures === 0 ? 0 : 1;
