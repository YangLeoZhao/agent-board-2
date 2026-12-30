// The Lima sandbox's parts that can be tested without a Mac: the template,
// the quoting, the tar transport, and the limactl conversation, with a fake
// standing in for every command. What a real VM does with them is
// scripts/lima-check, on the Mac.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { agentEnv } from "./agent.ts";
import { allowedHosts, defaultRun, END_KILLS, END_SESSION, endSessionScript, ENV_READER, OUTLIVED, fileArchiveBound, hostLine, KILLED_OUTPUT_MS, LimaSandbox, LimaSandboxes, limactlErrorLine, MAX_ARCHIVE, SSH_OUTPUT_MAX, quote, remoteCommand, renderTemplate, START_LIMIT_MS, START_WAIT_MS, StartFailed, tarOut, type CmdResult, type RunCmd } from "./sandbox-lima.ts";
import { START_MS } from "./job.ts";
import { readStepLine } from "../core/reasons.ts";
import { listTree, packTar, unpackTar, writeTree, type TarEntry } from "./tar.ts";
import { hold, HOUR_MS, STUCK_MS, stopClock, waits } from "../core/test/load.ts";
import { tempDir } from "../core/test/temp.ts";
import { FAKE_AGENT } from "./test/world.ts";

const TEMPLATE = "images:\n  - location: \"__IMAGE_URL__\"\nmounts: []\n";

describe("the allowlist and the template", () => {
  test("allowedHosts strips comments and blanks", () => {
    expect(allowedHosts("# a comment\napi.anthropic.com\n\n  registry.npmjs.org  \n")).toEqual([
      "api.anthropic.com", "registry.npmjs.org",
    ]);
  });

  test("the shipped allowlist names the model hosts and npm, never GitHub", () => {
    const hosts = allowedHosts(readFileSync(new URL("./lima/allowed-hosts.txt", import.meta.url), "utf8"));
    expect(hosts).toContain("api.anthropic.com");
    expect(hosts).toContain("registry.npmjs.org");
    expect(hosts.some((h) => h.includes("github"))).toBe(false);
  });

  test("renderTemplate puts the image URL in and refuses a mounted template", () => {
    expect(renderTemplate(TEMPLATE, "file:///x.qcow2")).toContain("file:///x.qcow2");
    expect(() => renderTemplate("mounts: []\n", "u")).toThrow(/__IMAGE_URL__/);
    expect(() => renderTemplate("__IMAGE_URL__\nmounts:\n  - location: ~\n", "u")).toThrow(/mounts must stay empty/);
  });

  test("the shipped template mounts nothing and forwards nothing", () => {
    const t = readFileSync(new URL("./lima/template.yaml", import.meta.url), "utf8");
    expect(t).toContain("mounts: []");
    expect(t).toContain("portForwards: []");
    expect(t).toContain("propagateProxyEnv: false");
    expect(t).toContain("forwardAgent: false");
  });
});

// Issue #118: nothing the agent owns changes what a later ssh command from
// the host runs. What a real machine does with this is lima-check's.
describe("the image's sshd and the agent user", () => {
  const lima = (f: string) => readFileSync(new URL(`./lima/${f}`, import.meta.url), "utf8");
  const directives = (text: string) => text.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));

  test("sshd-agent.conf: no environment file for anyone; for the agent, a root-owned key file and no rc", () => {
    expect(directives(lima("sshd-agent.conf"))).toEqual([
      "PermitUserEnvironment no",
      "Match User agent",
      "AuthorizedKeysFile /etc/ssh/authorized_keys/agent",
      "PermitUserRC no",
    ]);
  });

  test("provision-image.sh: the shell is dash, the key and sshd's settings are root's, PAM reads no ~/.pam_environment", () => {
    const script = directives(lima("provision-image.sh"));
    for (const line of [
      "useradd -m -s /bin/sh agent",
      "usermod -s /bin/sh -p '*' agent",
      "install -d -m 755 -o root -g root /etc/ssh/authorized_keys",
      "install -m 644 -o root -g root /tmp/factory-agent.pub /etc/ssh/authorized_keys/agent",
      "rm -rf /home/agent/.ssh",
      'systemctl mask "user@$(id -u agent).service"',
      "printf 'root\\n' > /etc/cron.allow",
      "printf 'root\\n' > /etc/at.allow",
      "install -m 644 -o root -g root /tmp/sshd-agent.conf /etc/ssh/sshd_config.d/00-factory-agent.conf",
      "sed -i 's/user_readenv=1/user_readenv=0/' /etc/pam.d/sshd",
    ]) expect(script).toContain(line);
    expect(script.filter((l) => /bin\/bash|\/home\/agent\/\.ssh\/|-o agent .*factory-agent\.pub/.test(l))).toEqual([]);
    // The build stops on the image's effective settings, not on the file alone.
    const checks = script.join("\n");
    expect(checks).toContain('for want in "authorizedkeysfile /etc/ssh/authorized_keys/agent" "permituserrc no" "permituserenvironment no"; do');
    expect(checks).toContain('if [ "$shell" != /bin/sh ]; then');
    expect(checks).toContain('if [ "$(readlink "$manager")" != /dev/null ]; then');
    expect(checks).toContain('for tool in "crontab -l:not allowed" "atq:do not have permission"; do');
    expect(checks).toContain('*"${tool#*:}"*) ;;');
    expect(checks).toContain("for tool in anacron incrond sendmail; do");
    expect(checks).toMatch(/^for path in \/etc\/crontab \/etc\/cron\.d .*\/usr\/lib\/systemd\/user; do$/m);
    expect(checks).toContain('for want in "/etc/ssh/authorized_keys root:root 755" "/etc/ssh/authorized_keys/agent root:root 644"; do');
    // Last, so it judges what the whole script left.
    expect(script.at(-1)).toBe("done");
    expect(script.findIndex((l) => l.includes("/usr/sbin/sshd -T"))).toBeGreaterThan(script.indexOf("rm -rf /var/lib/apt/lists/*"));
    expect(lima("build-image")).toMatch(/^for f in .* sshd-agent\.conf; do$/m);
  });

  test("provision-image.sh: Java and the jar scripts/tla2tools.lock pins, checked, at /opt/tla/tla2tools.jar", () => {
    const script = directives(lima("provision-image.sh"));
    const [url, sha] = readFileSync(new URL("../scripts/tla2tools.lock", import.meta.url), "utf8").trim().split(/\s+/);
    expect(script).toContain("apt-get install -y --no-install-recommends \\");
    // The Java CI checks the specs with, by name: never the distribution's default.
    const java = /^JAVA="(\d+)"$/m.exec(readFileSync(new URL("../scripts/ci-key.sh", import.meta.url), "utf8"))?.[1];
    expect(java).toBe("21");
    const packages = script[script.indexOf("apt-get install -y --no-install-recommends \\") + 1]?.split(" ");
    expect(packages).toContain(`openjdk-${java}-jre-headless`);
    expect(packages?.filter((p) => /jre|jdk/.test(p))).toEqual([`openjdk-${java}-jre-headless`]);
    expect(script).toContain(`TLA_URL=${url}`);
    expect(script).toContain(`TLA_SHA256=${sha}`);
    expect(script).toContain('if ! echo "$TLA_SHA256  /tmp/tla2tools.jar" | sha256sum -c --quiet -; then');
    expect(script).toContain("install -m 644 -o root -g root /tmp/tla2tools.jar /opt/tla/tla2tools.jar");
    expect(script.indexOf("install -m 644 -o root -g root /tmp/tla2tools.jar /opt/tla/tla2tools.jar")).toBeLessThan(script.indexOf("apt-get clean"));
    // Fetched at build time only: a job never reaches the jar's host.
    expect(allowedHosts(lima("allowed-hosts.txt")).some((h) => h.includes("github"))).toBe(false);
  });

  // The build's proof that TLC runs for the agent, run with stand-ins for su, java and chown.
  describe("provision-image.sh: TLC checks a model as the agent", () => {
    const text = lima("provision-image.sh");
    const lines = text.split("\n");
    const from = lines.findIndex((l) => l.startsWith("probe="));
    const to = lines.findIndex((l) => l.startsWith("manager="));
    const probe = lines.slice(from, to).join("\n");
    const RAN = "java -XX:+UseParallelGC -cp /opt/tla/tla2tools.jar tlc2.TLC Probe.tla";

    function run(javaSays: string, javaCode: number) {
      const dir = tempDir("tlc-probe-");
      const bin = join(dir, "bin");
      const tmp = join(dir, "tmp");
      mkdirSync(bin);
      mkdirSync(tmp);
      const log = (name: string) => join(dir, name);
      // su runs the command as sh -c would, after recording what it was asked.
      writeFileSync(join(bin, "su"), `#!/bin/sh\nprintf '%s\\0' "$@" > '${log("su")}'\n[ "$1 $2 $3 $4" = "-s /bin/sh agent -c" ] || exit 99\nexec /bin/sh -c "$5"\n`, { mode: 0o755 });
      writeFileSync(join(bin, "chown"), `#!/bin/sh\nprintf '%s\\0' "$@" > '${log("chown")}'\n`, { mode: 0o755 });
      writeFileSync(join(bin, "java"), `#!/bin/sh\nprintf '%s\\0' "$@" > '${log("java")}'\nls > '${log("java-cwd")}'\n[ -n '${javaSays}' ] && printf '%s\\n' '${javaSays}'\nexit ${javaCode}\n`, { mode: 0o755 });
      const r = spawnSync("bash", ["-c", `set -euo pipefail\n${probe}\n`], {
        encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, TMPDIR: tmp },
      });
      const read = (name: string) => existsSync(log(name)) ? readFileSync(log(name), "utf8").split("\0").slice(0, -1) : undefined;
      const cwd = existsSync(log("java-cwd")) ? readFileSync(log("java-cwd"), "utf8").trim().split("\n") : undefined;
      return { code: r.status, stderr: r.stderr, su: read("su"), chown: read("chown"), java: read("java"), cwd, left: readdirSync(tmp) };
    }

    test("the lines exist, between the other proofs and the user manager's", () => {
      expect(from).toBeGreaterThan(lines.indexOf("rm -rf /var/lib/apt/lists/*"));
      expect(to).toBeGreaterThan(from);
    });

    test("provision-image goes on when TLC, run as the agent with the jar's path, finds no error", () => {
      const r = run("Model checking completed. No error has been found.", 0);
      expect(r).toMatchObject({ code: 0, stderr: "", left: [] });
      expect(r.su?.slice(0, 4)).toEqual(["-s", "/bin/sh", "agent", "-c"]);
      expect(r.su?.[4]).toMatch(new RegExp(`^cd '[^']+' && ${RAN.replace(/[.+]/g, "\\$&")}$`));
      expect(r.java).toEqual(["-XX:+UseParallelGC", "-cp", "/opt/tla/tla2tools.jar", "tlc2.TLC", "Probe.tla"]);
      // In the agent's scratch directory, with the model and its config beside it.
      expect(r.cwd).toEqual(["Probe.cfg", "Probe.tla"]);
      expect(r.chown?.slice(0, 2)).toEqual(["-R", "agent"]);
      expect(r.su?.[4]).toContain(`cd '${r.chown?.[2]}' && `);
    });

    test.each([
      ["cannot find its class", "Error: Could not find or load main class tlc2.TLC", 1],
      ["reports a violation", "Error: Invariant Inv is violated.", 12],
      ["says nothing", "", 0],
    ])("provision-image stops when java %s, and leaves no scratch directory", (_, says, code) => {
      const r = run(says, code);
      expect(r.code).toBe(1);
      expect(r.stderr).toBe(`provision-image: TLC does not run for the agent: ${says}\n`);
      expect(r.su?.slice(0, 3)).toEqual(["-s", "/bin/sh", "agent"]);
      expect(r.left).toEqual([]);
    });
  });

  test("a session in the VM has TLA2TOOLS, the path provision-image.sh installs the jar at, and the scripts read it", () => {
    const installed = /^install -m 644 -o root -g root \/tmp\/tla2tools\.jar (\S+)$/m.exec(lima("provision-image.sh"))?.[1];
    expect(installed).toBe("/opt/tla/tla2tools.jar");
    const sandbox = new LimaSandbox("factory-test-1", {
      limactl: "limactl", run: fakeRun("-P OUTPUT DROP").run, sshConfig: "/nonexistent/ssh.config", hostHome: "/nonexistent",
      startupMs: 0, maxArchive: MAX_ARCHIVE, cleanup: async () => {},
    });
    expect(agentEnv("token", sandbox)["TLA2TOOLS"]).toBe(installed);
    for (const f of ["tlc.sh", "tlc-graph.sh"]) {
      expect(readFileSync(new URL(`../scripts/${f}`, import.meta.url), "utf8")).toContain("jar=${TLA2TOOLS:-");
    }
  });

  // Ubuntu 24.04's own sshd_config, which includes the drop-ins first.
  const UBUNTU_MAIN = (dir: string) => `Include ${dir}/*.conf\nKbdInteractiveAuthentication no\nUsePAM yes\nX11Forwarding yes\nPrintMotd no\nAcceptEnv LANG LC_*\nSubsystem\tsftp\t/usr/lib/openssh/sftp-server\n`;
  const SSHD = "/usr/sbin/sshd";

  test.runIf(existsSync(SSHD) && existsSync("/run/sshd"))("the real sshd applies it to the agent alone, whatever a later file or global line says", () => {
    const dir = tempDir("sshd-");
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "d", "00-factory-agent.conf"), lima("sshd-agent.conf"));
    writeFileSync(join(dir, "d", "50-later.conf"), "PermitUserEnvironment yes\nMatch User agent\n\tAuthorizedKeysFile .ssh/authorized_keys\n\tPermitUserRC yes\n");
    writeFileSync(join(dir, "main"), `${UBUNTU_MAIN(join(dir, "d"))}AuthorizedKeysFile .ssh/authorized_keys\nPermitUserRC yes\n`);
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "hostkey")]);
    const effective = (user: string) => execFileSync(SSHD, ["-T", "-f", join(dir, "main"), "-h", join(dir, "hostkey"), "-C", `user=${user},host=localhost,addr=127.0.0.1`])
      .toString().split("\n").filter((l) => /^(authorizedkeysfile|permituserrc|permituserenvironment) /.test(l)).sort();
    expect(effective("agent")).toEqual(["authorizedkeysfile /etc/ssh/authorized_keys/agent", "permituserenvironment no", "permituserrc no"]);
    // Lima's own user, which limactl shell logs in as, keeps its key file and rc.
    expect(effective("lima")).toEqual(["authorizedkeysfile .ssh/authorized_keys", "permituserenvironment no", "permituserrc yes"]);
  });
});

// END_SESSION itself, run as root against a throwaway user standing in for
// the agent. It needs root or passwordless sudo (CI's runners have the
// latter: the test process is an unprivileged user there), and does every
// read and write of the user's through sudo, as END_SESSION does. Where
// neither exists it is skipped, and says so in one line.
const SUDO = process.platform === "linux" && (() => {
  try {
    execFileSync("sudo", ["-n", "true"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
if (!SUDO) process.stderr.write("lima.test.ts: END_SESSION's root test is skipped: this machine has neither root nor passwordless sudo\n");

// Its users and directories: a run killed before its own clean-up leaves
// them, and the next run removes them first. The directories are under
// /var/tmp because the runner's TMPDIR (scripts/vitest-tmp.sh's, mode 700)
// is not reachable by the throwaway user; they sit in one root-owned parent
// (a symlink there is refused), so nothing another local user writes under
// /var/tmp is ever read, killed by its pid, or removed as root.
const END_USER = /^fend[0-9a-f]{6}$/;
const END_ROOT = "/var/tmp/factory-end-session";

describe.runIf(SUDO)("END_SESSION, run as root against a throwaway user", () => {
  test("ends a continuous forker and a thread whose main thread exited, and is not held up by a zombie it cannot kill", () => {
    const sudo = (...a: string[]) => execFileSync("sudo", ["-n", ...a], { encoding: "utf8" });
    const sweep = (users: string[]) => {
      for (const u of users) {
        // The kill loop itself: one pkill does not stop a forker, and userdel refuses a user with processes.
        for (const a of [["sh", "-c", endSessionScript(u)], ["userdel", u]]) {
          try {
            sudo(...a);
          } catch {
            // already gone, or reported by the test itself
          }
        }
      }
      sudo("sh", "-c", `rm -rf ${END_ROOT}/*`);
    };
    sudo("sh", "-c", `[ ! -L ${END_ROOT} ] && install -d -o root -g root -m 755 ${END_ROOT} && [ "$(stat -c %U:%G:%a ${END_ROOT})" = root:root:755 ]`);
    sweep(sudo("getent", "passwd").split("\n").map((l) => l.split(":")[0]!).filter((u) => END_USER.test(u)));
    const user = `fend${randomBytes(3).toString("hex")}`;
    const parent = `${END_ROOT}/zombie-parent-${user}`; // root's: only this run's root process writes it
    onTestFinished(() => {
      try {
        sudo("sh", "-c", `[ -f ${parent} ] && kill -KILL "$(cat ${parent})" 2>/dev/null || true`);
      } finally {
        sweep([user]);
      }
    });
    sudo("useradd", "-M", "-s", "/bin/sh", user);
    const dir = sudo("mktemp", "-d", `${END_ROOT}/${user}-XXXXXX`).trim();
    sudo("chown", user, dir);
    const size = () => Number(sudo("stat", "-c", "%s", join(dir, "thread")).trim());
    const bg = (cmd: string) => `setsid nohup ${cmd} </dev/null >/dev/null 2>&1 &`;
    // A forker that never stops of itself, capped so that it cannot starve the shared CI machine:
    // at most 600 processes for the user (RLIMIT_NPROC), about 200 forks a second, and 60 s at most.
    sudo("-u", user, "sh", "-c", bg(`sh -c 'ulimit -u 600; exec timeout 60 sh -c "while :; do sleep 5 & sleep 0.005; done"'`));
    sudo("-u", user, "sh", "-c", bg(`python3 -c "import ctypes, threading, time; threading.Thread(target=lambda: [(open('${dir}/thread', 'a').write('t'), time.sleep(0.1)) for _ in iter(int, 1)]).start(); time.sleep(0.3); ctypes.CDLL(None).pthread_exit(None)"`));
    // A zombie of the user's whose root parent never reaps it, as sshd's session process lingers.
    sudo("sh", "-c", bg(`python3 -c "import os, pwd, time; open('${parent}', 'w').write(str(os.getpid())); pid = os.fork(); pid == 0 and (os.setuid(pwd.getpwnam('${user}').pw_uid), os._exit(0)); time.sleep(60)"`));
    execFileSync("sleep", ["1"]);
    const states = () => sudo("sh", "-c", `ps -L -u ${user} -o stat= || true`).split("\n").filter((l) => l.trim() !== "");
    const live = states().filter((s) => !s.startsWith("Z")).length;
    expect(live).toBeGreaterThan(10);
    const started = Date.now();
    // Throws on a non-zero exit (OUTLIVED included); 50 s is only a guard against a hang.
    const out = execFileSync("sudo", ["-n", "sh", "-c", endSessionScript(user)], { encoding: "utf8", timeout: 50_000 });
    const took = Date.now() - started;
    const rounds = Number(/^rounds (\d+)$/m.exec(out)?.[1]);
    expect(rounds).toBeLessThan(END_KILLS);
    expect(states().filter((s) => !s.startsWith("Z"))).toEqual([]);
    expect(states().filter((s) => s.startsWith("Z")).length).toBeGreaterThan(0); // the zombie is still there, and ignored
    const written = size();
    execFileSync("sleep", ["0.5"]);
    expect(size()).toBe(written);
    process.stderr.write(`lima.test.ts: END_SESSION ran as root against ${user}: ${live} live threads ended in ${rounds} rounds, ${took} ms, the zombie ignored\n`); // in CI's log: proof it ran there
  }, 60_000); // CI's runner took 21 s with the forker running
});

describe("quoting and the remote command", () => {
  test("quote survives spaces, quotes and dollar signs", () => {
    expect(quote("plain")).toBe("'plain'");
    expect(quote("a b")).toBe("'a b'");
    expect(quote("it's")).toBe("'it'\\''s'");
    expect(quote("$(rm -rf ~)")).toBe("'$(rm -rf ~)'");
    expect(quote("")).toBe("''");
  });

  // Issue #105: the token was in the ssh process's arguments, so `ps` showed it.
  test("remoteCommand puts no value of the environment in the ssh command line, and sends it on stdin", () => {
    const env = { PATH: "/usr/bin:/bin", CLAUDE_CODE_OAUTH_TOKEN: "fake-token-for-tests" };
    const r = remoteCommand(["claude", "-p", "--", "a prompt"], { cwd: "/home/agent/work", env, timeoutMs: 1500 });
    expect(r.command).toBe(
      `cd '/home/agent/work' && timeout -k 5 2 env -i /bin/sh -c ${quote(ENV_READER)} sh 'claude' '-p' '--' 'a prompt'`,
    );
    for (const v of Object.values(env)) expect(r.command).not.toContain(v);
    expect(r.input.toString()).toBe("export PATH='/usr/bin:/bin'\nexport CLAUDE_CODE_OAUTH_TOKEN='fake-token-for-tests'\n");
  });

  test("the remote line, run by sh, gives the command exactly its environment, byte for byte, and /dev/null as stdin", () => {
    const env = { ...WEIRD, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: tempDir("lima-env-home-") };
    const r = remoteCommand([FAKE_AGENT, "--", JSON.stringify({ show: "env" })], { cwd: tempDir("lima-env-cwd-"), env, timeoutMs: 30_000 });
    // The login's own environment is there to be left behind.
    const out = execFileSync("/bin/sh", ["-c", r.command], { input: r.input, env: { ...process.env, FROM_THE_LOGIN: "1" } });
    const seen = shown(out.toString());
    expect(seen.env).toEqual(env);
    expect(seen.stdin_null).toBe(true);
  });

  test("a name that is not a variable's, or a value with a NUL byte, is refused, and the error does not quote the value", () => {
    const opts = (env: Record<string, string>) => ({ cwd: "/w", env, timeoutMs: 1000 });
    expect(() => remoteCommand(["x"], opts({ "A;touch /tmp/x": "v" }))).toThrow(/not an environment variable name/);
    let message = "";
    try {
      remoteCommand(["x"], opts({ CLAUDE_CODE_OAUTH_TOKEN: "fake-token-for-tests\0" }));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/CLAUDE_CODE_OAUTH_TOKEN holds a NUL byte/);
    expect(message).not.toContain("fake-token-for-tests");
  });
});

// Values a shell line could bend: quotes, newlines, expansions, a leading dash.
const WEIRD: Record<string, string> = {
  CLAUDE_CODE_OAUTH_TOKEN: "fake-token-for-tests",
  QUOTES: `it's "quoted" \\ \\' '`,
  LINES: "line one\nline two\n\n",
  EXPANDS: "$(touch /nonexistent/x) `id` ${HOME} $HOME *",
  EMPTY: "",
  EQUALS: "a=b=c",
  DASH: "-n",
  UTF8: "ünïcode ✓",
};

// The fake agent's `show: "env"` result, from its output.
function shown(stdout: string): { env: Record<string, string>; stdin_null: boolean } {
  const result = JSON.parse(stdout.trimEnd().split("\n").at(-1)!) as { result: string };
  return JSON.parse(result.result) as { env: Record<string, string>; stdin_null: boolean };
}

// A LimaSandbox whose `ssh` is a script on PATH that records its arguments
// and runs the command line as sshd would: `sh -c`, with ssh's stdin.
function fakeSsh(body = `for a; do last=$a; done\nexec /bin/sh -c "$last"\n`, run: RunCmd = fakeRun("-P OUTPUT DROP").run) {
  const dir = tempDir("lima-fake-ssh-");
  const args = join(dir, "args");
  writeFileSync(join(dir, "ssh"), `#!/bin/sh\nprintf '%s\\0' "$@" > '${args}'\n${body}`, { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${dir}:${saved ?? ""}`;
  onTestFinished(() => void (process.env.PATH = saved));
  const sandbox = new LimaSandbox("factory-test-1", {
    limactl: "limactl", run, sshConfig: join(dir, "ssh.config"), hostHome: dir,
    startupMs: 0, maxArchive: MAX_ARCHIVE, cleanup: async () => {},
  });
  return { dir, sandbox, args: () => readFileSync(args) };
}

// Every argument list this machine shows, as `ps` reads them.
function allArgs(): string {
  return readdirSync("/proc").filter((p) => /^\d+$/.test(p)).map((p) => {
    try {
      return readFileSync(join("/proc", p, "cmdline")).toString("latin1");
    } catch {
      return ""; // gone since the listing
    }
  }).join("\n");
}

describe.runIf(process.platform === "linux")("exec through ssh, with a fake ssh", () => {
  test("while the agent runs, its token is in no process's arguments, and it sees exactly its environment", async () => {
    const { dir, sandbox, args } = fakeSsh();
    const marker = randomBytes(8).toString("hex");
    const go = join(dir, "go");
    const env = { ...WEIRD, CLAUDE_CODE_OAUTH_TOKEN: `fake-token-${marker}\n'`, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir };
    const running = sandbox.exec([FAKE_AGENT, "--", JSON.stringify({ wait_for: go, show: "env" })], { cwd: dir, env, timeoutMs: 30_000 });
    while (!allArgs().includes(go)) await new Promise((r) => setTimeout(r, 20)); // the agent is up
    const during = allArgs();
    writeFileSync(go, "");
    const r = await running;
    expect(during).not.toContain(marker);
    expect(args().toString("latin1")).not.toContain(marker);
    expect(args().toString("latin1")).toContain("ControlPath=none");
    expect(r.code).toBe(0);
    const seen = shown(r.stdout);
    expect(seen.env).toEqual(env);
    expect(seen.stdin_null).toBe(true);
  }, 30_000);

  test("an ssh that exits without reading the environment is a failed exec, not a crash", async () => {
    const { sandbox } = fakeSsh("exit 255\n");
    const env = { CLAUDE_CODE_OAUTH_TOKEN: "fake-token-for-tests", BIG: "x".repeat(4 << 20) }; // past any pipe buffer
    expect(await sandbox.exec(["true"], { cwd: "/", env, timeoutMs: 10_000 })).toMatchObject({ code: 255, timedOut: false });
  });

  // The third half of #118: nothing of a session's survives into the host's later ssh commands.
  test("after the command, before exec returns, the host ends the agent's processes as root", async () => {
    const roots: { argv: string[]; sshDone: boolean }[] = [];
    let dir = "";
    const run: RunCmd = (argv) => {
      roots.push({ argv: [...argv], sshDone: existsSync(join(dir, "ssh-done")) });
      return Promise.resolve({ code: 0, stdout: Buffer.alloc(0) });
    };
    const fake = fakeSsh(`for a; do last=$a; done\n/bin/sh -c "$last"\ns=$?\ntouch "$(dirname "$0")/ssh-done"\nexit $s\n`, run);
    dir = fake.dir;
    const r = await fake.sandbox.exec(["sh", "-c", "exit 3"], { cwd: "/", env: {}, timeoutMs: 10_000 });
    expect(r.code).toBe(3);
    expect(roots).toEqual([{ argv: ["limactl", "shell", "factory-test-1", "--", "sudo", "-n", "sh", "-c", END_SESSION], sshDone: true }]);
  });

  test.each([
    [OUTLIVED, `the agent's processes outlived its session in the sandbox (${END_KILLS} kills)`],
    [1, "ending the agent's session in the sandbox failed (exit 1)"], // limactl or sudo: the cause is kept
  ])("an exec whose session cannot be ended (exit %s) fails, and names no value", async (code, message) => {
    const run: RunCmd = () => Promise.resolve({ code, stdout: Buffer.alloc(0) });
    const { sandbox } = fakeSsh(undefined, run);
    const e = await sandbox.exec(["true"], { cwd: "/", env: { CLAUDE_CODE_OAUTH_TOKEN: "fake-token-for-tests" }, timeoutMs: 10_000 }).catch((err: Error) => err);
    expect((e as Error).message).toBe(message);
  });

  test("an exec cut short by destroy ends with the machine, sending nothing more to it", async () => {
    const roots: string[][] = [];
    const run: RunCmd = (argv) => (roots.push([...argv]), Promise.resolve({ code: 0, stdout: Buffer.alloc(0) }));
    const { sandbox } = fakeSsh(`exec sleep ${HOUR_MS / 1000}\n`, run);
    const running = sandbox.exec(["true"], { cwd: "/", env: {}, timeoutMs: HOUR_MS });
    await new Promise((r) => setTimeout(r, 200));
    await sandbox.destroy();
    expect((await running).code).toBe(null); // killed by the signal
    expect(roots).toEqual([]);
  });

  test.each(["a directory", "a file", "nothing"])("copyOut of a link to %s is refused, and makes nothing", async (to) => {
    const { dir, sandbox } = fakeSsh(undefined, defaultRun);
    mkdirSync(join(dir, "outside"));
    writeFileSync(join(dir, "outside", "secret"), "outside\n");
    const from = join(dir, "from");
    symlinkSync(join(dir, { "a directory": "outside", "a file": "outside/secret", nothing: "nothing" }[to]!), from);
    const made = join(dir, "made");
    await expect(sandbox.copyOut(from, made, () => true)).rejects.toMatchObject({ code: "ENOTDIR" });
    expect(() => lstatSync(made)).toThrow(/ENOENT/);
  });

  test("copyOut of one file that is a link to a directory, in a directory whose name needs quoting, is refused, with a slash after it too, and makes nothing", async () => {
    const { dir, sandbox } = fakeSsh(undefined, defaultRun);
    mkdirSync(join(dir, "outside"));
    writeFileSync(join(dir, "outside", "secret"), "outside\n");
    const parent = join(dir, "it's a directory");
    mkdirSync(parent);
    const from = join(parent, "from");
    symlinkSync(join(dir, "outside"), from);
    const made = join(dir, "made");
    await expect(sandbox.copyOut(from, made, () => true, 1000)).rejects.toMatchObject({ code: "ENOTDIR" });
    expect(() => lstatSync(made)).toThrow(/ENOENT/);
    await expect(sandbox.copyOut(`${from}/`, made, () => true, 1000)).rejects.toThrow("copy: the root ends in a slash");
    expect(() => lstatSync(made)).toThrow(/ENOENT/);
  });

  test("copyOut of one file takes the archive's first entry alone, and refuses it if it is a link, whatever its name", async () => {
    const link: TarEntry = { path: "other", type: "link", mode: 0o777, linkname: "/etc" };
    const file: TarEntry = { path: "first", type: "file", mode: 0o644, data: Buffer.from("text\n") };
    let entries: TarEntry[] = [];
    const run: RunCmd = (argv) => Promise.resolve({ code: 0, stdout: argv.at(-1)!.startsWith("test -d") ? Buffer.from("file\n") : packTar(entries) });
    const { dir, sandbox } = fakeSsh(undefined, run);
    const out = join(dir, "out");
    mkdirSync(out);
    entries = [link];
    await expect(sandbox.copyOut("/home/agent/job/from", join(out, "made"), () => true, 1000)).rejects.toMatchObject({ code: "ENOTDIR" });
    expect(readdirSync(out)).toEqual([]);
    entries = [file, link];
    await sandbox.copyOut("/home/agent/job/from", join(out, "made"), () => true, 1000);
    expect(readdirSync(out)).toEqual(["made"]);
    expect(readFileSync(join(out, "made"), "utf8")).toBe("text\n");
  });

  test("copyOut of one regular file gives its text", async () => {
    const { dir, sandbox } = fakeSsh(undefined, defaultRun);
    writeFileSync(join(dir, "from"), "text\n");
    await sandbox.copyOut(join(dir, "from"), join(dir, "made"), () => false, 1000);
    expect(readFileSync(join(dir, "made"), "utf8")).toBe("text\n");
  });

  test("an ssh that cannot start rejects with an error that does not hold the token", async () => {
    const { dir, sandbox } = fakeSsh();
    rmSync(join(dir, "ssh"));
    const saved = process.env.PATH;
    process.env.PATH = dir;
    try {
      const e = await sandbox.exec(["true"], { cwd: "/", env: { CLAUDE_CODE_OAUTH_TOKEN: "fake-token-for-tests" }, timeoutMs: 10_000 }).catch((err: Error) => err);
      expect(e).toBeInstanceOf(Error);
      expect(String((e as Error).message) + String((e as Error).stack)).not.toContain("fake-token-for-tests");
    } finally {
      process.env.PATH = saved;
    }
  });
});

describe("tar", () => {
  test("a round trip keeps files, directories, links and modes", () => {
    const entries: TarEntry[] = [
      { path: "src", type: "dir", mode: 0o755 },
      { path: "src/a.ts", type: "file", mode: 0o644, data: Buffer.from("hello\n") },
      { path: "run.sh", type: "file", mode: 0o755, data: Buffer.from("#!/bin/sh\n") },
      { path: "alias", type: "link", mode: 0o777, linkname: "src/a.ts" },
    ];
    expect(unpackTar(packTar(entries))).toEqual(entries);
  });

  test("a name over a hundred characters uses the ustar prefix", () => {
    const path = `${"d".repeat(60)}/${"f".repeat(60)}.txt`;
    const entries: TarEntry[] = [{ path, type: "file", mode: 0o644, data: Buffer.from("x") }];
    expect(unpackTar(packTar(entries))).toEqual(entries);
  });

  // Field limits are bytes. A name or target that does not fit must not be
  // truncated: copyIn's archive would hand the agent a renamed file, and
  // build() would commit the rename as the agent's edit.
  const LONG: TarEntry[] = [
    { path: "é".repeat(55), type: "file", mode: 0o644, data: Buffer.from("110 bytes, 55 characters") },
    { path: `${"д".repeat(40)}/${"ж".repeat(40)}`, type: "file", mode: 0o644, data: Buffer.from("prefix by bytes") },
    { path: `dir/${"n".repeat(120)}`, type: "file", mode: 0o644, data: Buffer.from("no split fits") },
    { path: "far", type: "link", mode: 0o777, linkname: `${"t/".repeat(70)}end` },
  ];

  test("names and link targets over their field's bytes round-trip whole", () => {
    expect(unpackTar(packTar(LONG))).toEqual(LONG);
  });

  test("the system tar reads the same names and targets", async () => {
    const dir = tempDir("tar-long-");
    const file = join(dir, "a.tar");
    writeFileSync(file, packTar([{ path: "d", type: "dir", mode: 0o755 }, { path: "t", type: "dir", mode: 0o755 }, ...LONG]));
    const out = join(dir, "out");
    mkdirSync(out);
    execFileSync("tar", ["-xf", file, "-C", out]);
    const got = await listTree(out, () => true);
    for (const e of LONG) {
      const g = got.find((x) => x.path === e.path);
      expect(g?.type).toBe(e.type);
      if (e.type === "file") expect(g?.data).toEqual(e.data);
      else expect(g?.linkname).toBe(e.linkname);
    }
  });

  test("a hard link is read as the file it names", () => {
    const data = Buffer.from("shared");
    const buf = packTar([
      { path: "a", type: "file", mode: 0o644, data },
      { path: "b", type: "link", mode: 0o644, linkname: "a" },
    ]);
    // Rewrite b's header (the third block: a's header, a's data, then b) as
    // a hard link, as GNU tar writes one, and repair its checksum.
    const at = 1024;
    buf[at + 156] = "1".charCodeAt(0);
    buf.fill(0x20, at + 148, at + 156);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += buf[at + i]!;
    buf.write(sum.toString(8).padStart(6, "0") + "\0 ", at + 148);
    const out = unpackTar(buf);
    expect(out[1]).toEqual({ path: "b", type: "file", mode: 0o644, data });
  });

  test("the root entry of a real tar of `.` is skipped, not refused", () => {
    // GNU tar archiving `.` emits the root as its own entry and prefixes
    // the rest with ./ — the shape copyOut streams out of the sandbox.
    const buf = packTar([
      { path: "./", type: "dir", mode: 0o755 },
      { path: "./src", type: "dir", mode: 0o755 },
      { path: "./src/b.ts", type: "file", mode: 0o644, data: Buffer.from("new\n") },
    ]);
    expect(unpackTar(buf)).toEqual([
      { path: "src", type: "dir", mode: 0o755 },
      { path: "src/b.ts", type: "file", mode: 0o644, data: Buffer.from("new\n") },
    ]);
  });

  test("a corrupt or escaping archive is refused", () => {
    const buf = packTar([{ path: "a", type: "file", mode: 0o644, data: Buffer.from("x") }]);
    buf[10] = buf[10]! + 1; // break the checksum
    expect(() => unpackTar(buf)).toThrow(/checksum/);
    const evil = packTar([{ path: "a", type: "file", mode: 0o644, data: Buffer.from("x") }]);
    evil.write("../evil", 0);
    expect(() => unpackTar(evil)).toThrow(/checksum|unsafe/);
  });
});

describe("listTree and writeTree", () => {
  function tree(): string {
    const root = tempDir("lima-test-");
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.ts"), "a\n");
    writeFileSync(join(root, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    symlinkSync("src/a.ts", join(root, "alias"));
    execFileSync("mkfifo", [join(root, "pipe")]);
    return root;
  }

  test("listTree skips a FIFO, keeps the link a link, and asks keep", async () => {
    const root = tree();
    const entries = await listTree(root, (r) => r !== "src");
    expect(entries.map((e) => `${e.type}:${e.path}`)).toEqual(["link:alias", "file:run.sh"]);
  });

  test("writeTree writes what listTree read, with copyTree's modes", async () => {
    const root = tree();
    const entries = await listTree(root, () => true);
    const dest = tempDir("lima-test-out-");
    await writeTree(entries, dest, () => true);
    expect(readFileSync(join(dest, "src", "a.ts"), "utf8")).toBe("a\n");
    expect(lstatSync(join(dest, "alias")).isSymbolicLink()).toBe(true);
    // By the execute bit alone (the exact bits depend on the host's umask),
    // and never a setuid or setgid bit.
    expect(lstatSync(join(dest, "run.sh")).mode & 0o111).not.toBe(0);
    expect(lstatSync(join(dest, "src", "a.ts")).mode & 0o111).toBe(0);
    expect(lstatSync(join(dest, "run.sh")).mode & 0o7000).toBe(0);
  });

  test("writeTree creates a destination root that does not exist yet", async () => {
    const dest = join(tempDir("lima-test-out-"), "fresh", "out");
    const entries: TarEntry[] = [
      { path: "sub", type: "dir", mode: 0o755 },
      { path: "sub/b.ts", type: "file", mode: 0o644, data: Buffer.from("new\n") },
    ];
    await writeTree(entries, dest, () => true);
    expect(readFileSync(join(dest, "sub", "b.ts"), "utf8")).toBe("new\n");
  });

  test("writeTree will not write through a link planted by an earlier entry", async () => {
    const dest = tempDir("lima-test-out-");
    const entries: TarEntry[] = [
      { path: "dir", type: "link", mode: 0o777, linkname: "/tmp" },
      { path: "dir/evil", type: "file", mode: 0o644, data: Buffer.from("x") },
    ];
    await expect(writeTree(entries, dest, () => true)).rejects.toThrow(/non-directory/);
  });
});

// A fake for limactl and ssh: records argv, answers by shape.
function fakeRun(fence: string) {
  const calls: string[][] = [];
  const run: RunCmd = (argv) => {
    calls.push([...argv]);
    const [, sub] = argv as [string, string];
    if (argv[0] === "ssh") {
      const cmd = argv.at(-1)!;
      if (cmd.includes("test -d")) return Promise.resolve({ code: 0, stdout: Buffer.from("file\n") } satisfies CmdResult);
      return Promise.resolve({ code: 0, stdout: Buffer.alloc(0) });
    }
    if (sub === "shell") return Promise.resolve({ code: 0, stdout: Buffer.from(`${fence}\n`) });
    return Promise.resolve({ code: 0, stdout: Buffer.alloc(0) });
  };
  return { calls, run };
}

describe("defaultRun", () => {
  test("a child that exits without reading its input rejects, not crashes", async () => {
    // 8 MiB is far past any pipe buffer: the write meets EPIPE.
    await expect(defaultRun(["sh", "-c", "exit 0"], { input: Buffer.alloc(8 << 20) })).rejects.toThrow(/EPIPE/);
  });

  test("output past maxStdout kills the child and rejects", async () => {
    await expect(defaultRun(["sh", "-c", "head -c 3000000 /dev/zero"], { maxStdout: 1 << 20 })).rejects.toThrow(/exceeds 1048576 bytes/);
    const r = await defaultRun(["sh", "-c", "printf abc"], { maxStdout: 3 });
    expect(r.stdout.toString()).toBe("abc");
    expect((await defaultRun(["sh", "-c", "printf abc"])).stdout.toString()).toBe("abc");
    expect((await defaultRun(["sh", "-c", "printf abc"], { maxStdout: 10 })).stdout.toString()).toBe("abc");
    expect((await defaultRun(["true"], { maxStdout: 3 })).stdout.length).toBe(0);
  });

  test("output over many chunks lands whole and in order", async () => {
    const want = execFileSync("seq", ["1", "300000"], { maxBuffer: 1 << 24 });
    const r = await defaultRun(["seq", "1", "300000"], { maxStdout: want.length });
    expect(r.stdout.equals(want)).toBe(true);
  });

  test("MAX_ARCHIVE (256 MiB) of output is held in one buffer of that size; one byte more is refused", async () => {
    expect(MAX_ARCHIVE).toBe(1 << 28);
    const r = await defaultRun(["head", "-c", String(MAX_ARCHIVE), "/dev/zero"], { maxStdout: MAX_ARCHIVE });
    expect(r.stdout.length).toBe(MAX_ARCHIVE);
    expect(r.stdout.buffer.byteLength).toBe(MAX_ARCHIVE); // the peak is the bound, not twice it
    await expect(defaultRun(["head", "-c", String(MAX_ARCHIVE + 1), "/dev/zero"], { maxStdout: MAX_ARCHIVE })).rejects.toThrow(/exceeds 268435456 bytes/);
  }, 60_000);

  test("with stderrFile, stderr lands in a 0600 file, and the call returns when its child ends though a grandchild still holds stderr", async () => {
    const dir = tempDir("lima-err-");
    const file = join(dir, "x.err");
    const pidFile = join(dir, "grandchild.pid");
    onTestFinished(() => {
      try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* gone */ }
    });
    const t0 = Date.now();
    const r = await defaultRun(["sh", "-c", `echo oops >&2; sleep ${HOUR_MS / 1000} >/dev/null </dev/null & echo $! > ${quote(pidFile)}; exit 3`], { stderrFile: file });
    expect(r.code).toBe(3);
    expect(Date.now() - t0).toBeLessThan(STUCK_MS);
    expect(readFileSync(file, "utf8")).toBe("oops\n");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  // T392: sh starts a process that holds its stdout for an hour, writes its pid,
  // and prints `late` once sh is gone. The call returns after
  // KILLED_OUTPUT_MS, with what came before the output was closed.
  test.each(["time", "signal"] as const)("a command killed by its %s returns though a process it started still holds its output", async (by) => {
    const dir = tempDir("lima-kill-");
    const pidFile = join(dir, "holder.pid");
    onTestFinished(() => {
      try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* gone */ }
    });
    const holder = `echo $$ > ${quote(pidFile)}.tmp; mv ${quote(pidFile)}.tmp ${quote(pidFile)}; while kill -0 "$1" 2>/dev/null; do sleep 0.05; done; echo late; exec sleep ${HOUR_MS / 1000}`;
    const ac = new AbortController();
    const asked = waits();
    const t0 = Date.now();
    const done = defaultRun(["sh", "-c", `sh -c ${quote(holder)} sh $$ & wait`], by === "time" ? { timeoutMs: 300 } : { signal: ac.signal });
    if (by === "signal") {
      while (!existsSync(pidFile)) await new Promise((r) => setTimeout(r, 20));
      ac.abort();
    }
    const r = await done;
    expect(r.code).toBe(null);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(KILLED_OUTPUT_MS);
    expect(Date.now() - t0).toBeLessThan(STUCK_MS);
    expect(asked.filter((ms) => ms >= KILLED_OUTPUT_MS)).toEqual([KILLED_OUTPUT_MS]);
    if (by === "signal") expect(r.stdout.toString()).toBe("late\n");
  });

  test("a killed command whose output closes by itself returns at once", async () => {
    hold(KILLED_OUTPUT_MS); // the wait for a held output ends only by itself: never
    const t0 = Date.now();
    const r = await defaultRun(["sleep", String(HOUR_MS / 1000)], { timeoutMs: 100 });
    expect(r.code).toBe(null);
    expect(Date.now() - t0).toBeLessThan(STUCK_MS);
  });
});

describe("LimaSandboxes against a fake limactl", () => {
  function setup(fence = "-P OUTPUT DROP") {
    const home = tempDir("lima-home-");
    const image = join(home, "image.qcow2");
    writeFileSync(image, "qcow2");
    const { calls, run } = fakeRun(fence);
    let n = 0;
    const sandboxes = new LimaSandboxes({ home, image, run, name: () => `factory-test-${++n}` });
    return { home, calls, sandboxes };
  }

  test("create renders, creates, starts, checks the fence, and destroy deletes", async () => {
    const { calls, sandboxes } = setup();
    const sandbox = await sandboxes.create();
    expect(sandbox.work).toBe("/home/agent/work");
    expect(calls.map((c) => c.slice(0, 2))).toEqual([
      ["limactl", "create"],
      ["limactl", "start"],
      ["limactl", "shell"],
      ["ssh", "-F"],
    ]);
    expect(calls[0]).toContain("--name");
    expect(calls[0]).toContain("factory-test-1");
    // ssh must target the Host block Lima writes, "lima-<instance>".
    expect(calls[3]).toContain("lima-factory-test-1");
    // And never reuse Lima's ControlMaster (opened as the sudo user).
    expect(calls[3]).toContain("ControlPath=none");
    await sandbox.destroy();
    await sandbox.destroy(); // safe to call twice: no further calls
    expect(calls.map((c) => c.slice(0, 2))).toEqual([
      ["limactl", "create"],
      ["limactl", "start"],
      ["limactl", "shell"],
      ["ssh", "-F"],
      ["limactl", "stop"],
      ["limactl", "delete"],
      // destroy verifies the instance is gone before it believes it.
      ["limactl", "list"],
    ]);
  });

  test("once destroy has begun, nothing more reaches the machine", async () => {
    const { calls, sandboxes } = setup();
    const sandbox = await sandboxes.create();
    const destroyed = sandbox.destroy();
    const before = calls.length;
    await expect(sandbox.copyIn(tmpdir(), sandbox.work, () => true)).rejects.toThrow(/sandbox destroyed/);
    await expect(sandbox.copyOut(sandbox.work, join(tmpdir(), "never"), () => true)).rejects.toThrow(/sandbox destroyed/);
    await expect(sandbox.exec(["true"], { cwd: sandbox.work, env: {}, timeoutMs: 1000 })).rejects.toThrow(/sandbox destroyed/);
    expect(calls.slice(before).filter((c) => c[0] === "ssh")).toEqual([]);
    await destroyed;
  });

  test("destroy retries when the first delete does not take", async () => {
    const home = tempDir("lima-home-");
    const image = join(home, "image.qcow2");
    writeFileSync(image, "qcow2");
    const calls: string[][] = [];
    let deletes = 0;
    const run: RunCmd = (argv) => {
      calls.push([...argv]);
      const [, sub] = argv as [string, string];
      if (argv[0] === "ssh") return Promise.resolve({ code: 0, stdout: Buffer.alloc(0) });
      if (sub === "shell") return Promise.resolve({ code: 0, stdout: Buffer.from("-P OUTPUT DROP\n") });
      if (sub === "delete") deletes++;
      // The instance survives the first delete; the second one takes.
      if (sub === "list") return Promise.resolve({ code: 0, stdout: Buffer.from(deletes >= 2 ? "" : "factory-test-1\n") });
      return Promise.resolve({ code: 0, stdout: Buffer.alloc(0) });
    };
    let n = 0;
    const sandboxes = new LimaSandboxes({ home, image, run, name: () => `factory-test-${++n}` });
    const sandbox = await sandboxes.create();
    await sandbox.destroy();
    expect(deletes).toBe(2);
    expect(calls.map((c) => c.slice(0, 2)).filter((c) => c[1] === "list")).toHaveLength(2);
  });

  test("children run with the account home pinned, whatever the process env says", async () => {
    const home = tempDir("lima-home-");
    const image = join(home, "image.qcow2");
    writeFileSync(image, "qcow2");
    const envs: (NodeJS.ProcessEnv | undefined)[] = [];
    const run: RunCmd = (argv, opts) => {
      envs.push(opts?.env);
      const [, sub] = argv as [string, string];
      if (argv[0] === "ssh") return Promise.resolve({ code: 0, stdout: Buffer.alloc(0) });
      if (sub === "shell") return Promise.resolve({ code: 0, stdout: Buffer.from("-P OUTPUT DROP\n") });
      if (sub === "list") return Promise.resolve({ code: 0, stdout: Buffer.alloc(0) });
      return Promise.resolve({ code: 0, stdout: Buffer.alloc(0) });
    };
    let n = 0;
    const sandboxes = new LimaSandboxes({ home, image, run, name: () => `factory-test-${++n}` });
    const saved = process.env.HOME;
    process.env.HOME = join(home, "hostile");
    try {
      const sandbox = await sandboxes.create();
      await sandbox.destroy();
    } finally {
      if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved;
    }
    expect(envs.length).toBeGreaterThan(0);
    for (const env of envs) {
      expect(env?.HOME).toBe(home);
      expect(env?.LIMA_HOME).toBe(join(home, ".lima"));
    }
  });

  test("a second destroy awaits the cleanup the first one started", async () => {
    const home = tempDir("lima-home-");
    const image = join(home, "image.qcow2");
    writeFileSync(image, "qcow2");
    let releaseStop: () => void = () => {};
    const stopHeld = new Promise<void>((r) => { releaseStop = r; });
    let stops = 0;
    const run: RunCmd = async (argv) => {
      const [, sub] = argv as [string, string];
      if (argv[0] === "ssh") return { code: 0, stdout: Buffer.alloc(0) };
      if (sub === "shell") return { code: 0, stdout: Buffer.from("-P OUTPUT DROP\n") };
      if (sub === "stop") { stops++; await stopHeld; }
      if (sub === "list") return { code: 0, stdout: Buffer.alloc(0) };
      return { code: 0, stdout: Buffer.alloc(0) };
    };
    let n = 0;
    const sandboxes = new LimaSandboxes({ home, image, run, name: () => `factory-test-${++n}` });
    const sandbox = await sandboxes.create();
    void sandbox.destroy(); // the abort listener's fire-and-forget call
    let settled = false;
    const second = sandbox.destroy().then(() => { settled = true; });
    await new Promise((r) => setImmediate(r));
    expect(settled).toBe(false); // runJob's finally is still waiting on the cleanup
    releaseStop();
    await second;
    expect(settled).toBe(true);
    expect(stops).toBe(1); // and the cleanup itself ran exactly once
  });

  // A check's limit covers the machine's start (check.ts): the command is killed, and the machine deleted.
  test.each(["create", "start", "shell"])("a signal during limactl %s ends the start: the command is killed and the machine deleted", async (during) => {
    const home = tempDir("lima-home-");
    const image = join(home, "image.qcow2");
    writeFileSync(image, "qcow2");
    const stop = new AbortController();
    const subs: string[] = [];
    let stopped: () => void = () => {};
    const run: RunCmd = (argv, opts) => {
      const [, sub] = argv as [string, string];
      subs.push(sub);
      if (sub === "stop") stopped();
      if (sub !== during) return Promise.resolve({ code: 0, stdout: Buffer.alloc(0) });
      setTimeout(() => stop.abort(), 10);
      // The guest's command ends as its machine is stopped; limactl's own, by the signal.
      if (sub === "shell") return new Promise((r) => (stopped = () => r({ code: 255, stdout: Buffer.alloc(0) })));
      return defaultRun(["sleep", String(HOUR_MS / 1000)], opts);
    };
    const sandboxes = new LimaSandboxes({ home, image, run, name: () => "factory-test-1" });
    await expect(sandboxes.create(stop.signal)).rejects.toThrow(/failed/);
    expect(subs.slice(subs.indexOf(during) + 1)).toEqual(["stop", "delete", "list"]);
  }, 10_000);

  test("a delete that never takes leaves the instance and its directory to Lima", async () => {
    const home = tempDir("lima-home-");
    const image = join(home, "image.qcow2");
    writeFileSync(image, "qcow2");
    const lines: string[] = [];
    const run: RunCmd = (argv) => {
      const [, sub] = argv as [string, string];
      if (argv[0] === "ssh") return Promise.resolve({ code: 0, stdout: Buffer.alloc(0) });
      if (sub === "shell") return Promise.resolve({ code: 0, stdout: Buffer.from("-P OUTPUT DROP\n") });
      if (sub === "stop" || sub === "delete") return Promise.resolve({ code: 1, stdout: Buffer.alloc(0) });
      if (sub === "list") return Promise.resolve({ code: 0, stdout: Buffer.from("factory-test-1\n") });
      return Promise.resolve({ code: 0, stdout: Buffer.alloc(0) });
    };
    const sandboxes = new LimaSandboxes({ home, image, run, name: () => "factory-test-1", log: (l) => lines.push(l) });
    const sandbox = await sandboxes.create();
    const dir = join(home, ".lima", "factory-test-1");
    mkdirSync(dir, { recursive: true });
    await sandbox.destroy();
    // Removing it would hide a running machine from Lima: it stays, and is reported.
    expect(existsSync(dir)).toBe(true);
    expect(lines.join("\n")).toMatch(/factory-test-1 is still there after 5/);
  }, 15_000);

  test("reclaim deletes only the machines of runners that are gone", async () => {
    const home = tempDir("lima-home-");
    const deleted: string[] = [];
    const live = ["factory-image-build", "other-vm", `factory-${process.pid}-1-aaaaaa`, "factory-222-1-bbbbbb"];
    const dead = ["factory-111-1-cccccc", "factory-111-2-dddddd"];
    const run: RunCmd = (argv) => {
      const [, sub, , name] = argv as [string, string, string, string];
      if (sub === "list") return Promise.resolve({ code: 0, stdout: Buffer.from([...live, ...dead].filter((n) => !deleted.includes(n)).join("\n")) });
      if (sub === "delete") deleted.push(name);
      return Promise.resolve({ code: 0, stdout: Buffer.alloc(0) });
    };
    const sandboxes = new LimaSandboxes({ home, run, log: () => {}, alive: (pid) => pid === 222 });
    expect(await sandboxes.reclaim()).toEqual(dead);
    expect(deleted).toEqual(dead);
  });

  test("copyOut leaves out what the policy prunes, and only that", async () => {
    const home = tempDir("lima-home-");
    const image = join(home, "image.qcow2");
    writeFileSync(image, "qcow2");
    const tars: string[] = [];
    const run: RunCmd = (argv) => {
      const [, sub] = argv as [string, string];
      const cmd = argv.at(-1)!;
      if (argv[0] === "ssh" && cmd.startsWith("tar -cf")) tars.push(cmd);
      if (argv[0] === "ssh" && cmd.includes("test -d")) return Promise.resolve({ code: 0, stdout: Buffer.from("dir\n") });
      if (sub === "shell") return Promise.resolve({ code: 0, stdout: Buffer.from("-P OUTPUT DROP\n") });
      return Promise.resolve({ code: 0, stdout: packTar([]) });
    };
    const sandbox = await new LimaSandboxes({ home, image, run, name: () => "factory-test-1" }).create();
    const pruning = Object.assign(() => true, { prune: [".git"] });
    await sandbox.copyOut("/home/agent/work", join(home, "a"), pruning);
    await sandbox.copyOut("/home/agent/work", join(home, "b"), () => true);
    expect(tars).toEqual([tarOut("/home/agent/work", [".git"]), tarOut("/home/agent/work", [])]);
    expect(tars[1]).not.toContain("--exclude");
  });

  test("tarOut drops a pruned name at any depth, and nothing that merely resembles it", () => {
    const dir = tempDir("tar-out-");
    for (const d of [".git/objects", "sub/.git", "foo.git"]) mkdirSync(join(dir, d), { recursive: true });
    for (const f of [".git/objects/o", "sub/.git/y", "foo.git/z", ".gitignore", "a.ts", "sub/b.ts"]) writeFileSync(join(dir, f), f);
    const archive = execFileSync("sh", ["-c", tarOut(dir, [".git"])], { maxBuffer: 1 << 24 });
    expect(unpackTar(archive).map((e) => e.path).sort()).toEqual([".gitignore", "a.ts", "foo.git", "foo.git/z", "sub", "sub/b.ts"]);
    expect(() => tarOut(dir, ["a/b"])).toThrow(/cannot prune/);
    expect(() => tarOut(dir, [".."])).toThrow(/cannot prune/);
  });

  test("tarOut prunePaths omits exact relative paths without dropping matching names elsewhere", () => {
    const dir = tempDir("tar-out-paths-");
    for (const d of ["node_modules/pkg", "sub/dist", "other/dist", "src"]) mkdirSync(join(dir, d), { recursive: true });
    for (const f of ["node_modules/pkg/a.js", "sub/dist/out.js", "other/dist/keep.js", "src/app.ts"]) writeFileSync(join(dir, f), f);
    const archive = execFileSync("sh", ["-c", tarOut(dir, [".git"], ["node_modules", "sub/dist"])], { maxBuffer: 1 << 24 });
    expect(unpackTar(archive).map((e) => e.path).sort()).toEqual(["other", "other/dist", "other/dist/keep.js", "src", "src/app.ts", "sub"]);
    expect(() => tarOut(dir, [], ["../escape"])).toThrow(/cannot prune path/);
    expect(() => tarOut(dir, [], ["/abs"])).toThrow(/cannot prune path/);
    expect(() => tarOut(dir, [], ["a/../b"])).toThrow(/cannot prune path/);
    expect(() => tarOut(dir, [], [""])).toThrow(/cannot prune path/);
  });

  test("copyOut bounds the guest's archive by MAX_ARCHIVE unless told otherwise", async () => {
    const home = tempDir("lima-home-");
    const image = join(home, "image.qcow2");
    writeFileSync(image, "qcow2");
    const bounds: (number | undefined)[] = [];
    const run: RunCmd = (argv, opts) => {
      const [, sub] = argv as [string, string];
      if (argv[0] === "ssh" && argv.at(-1)!.startsWith("tar -cf")) bounds.push(opts?.maxStdout);
      if (argv[0] === "ssh" && argv.at(-1)!.includes("test -d")) return Promise.resolve({ code: 0, stdout: Buffer.from("dir\n") });
      if (sub === "shell") return Promise.resolve({ code: 0, stdout: Buffer.from("-P OUTPUT DROP\n") });
      return Promise.resolve({ code: 0, stdout: packTar([]) });
    };
    const sandbox = await new LimaSandboxes({ home, image, run, name: () => "factory-test-1" }).create();
    await sandbox.copyOut("/home/agent/work", join(home, "out"), () => true);
    expect(bounds).toEqual([MAX_ARCHIVE]);
  });

  test("copyOut bounds the guest's archive", async () => {
    const home = tempDir("lima-home-");
    const image = join(home, "image.qcow2");
    writeFileSync(image, "qcow2");
    const bounds: (number | undefined)[] = [];
    const run: RunCmd = (argv, opts) => {
      const [, sub] = argv as [string, string];
      if (argv[0] === "ssh" && argv.at(-1)!.startsWith("tar -cf")) bounds.push(opts?.maxStdout);
      if (argv[0] === "ssh" && argv.at(-1)!.includes("test -d")) return Promise.resolve({ code: 0, stdout: Buffer.from("dir\n") });
      if (sub === "shell") return Promise.resolve({ code: 0, stdout: Buffer.from("-P OUTPUT DROP\n") });
      return Promise.resolve({ code: 0, stdout: packTar([]) });
    };
    const sandboxes = new LimaSandboxes({ home, image, run, name: () => "factory-test-1", maxArchive: 1234 });
    const sandbox = await sandboxes.create();
    await sandbox.copyOut("/home/agent/work", join(home, "out"), () => true);
    expect(bounds).toEqual([1234]);
  });

  test("copyOut of one file with a size limit fetches under that file's bound, a directory in its place too", async () => {
    const home = tempDir("lima-home-");
    const image = join(home, "image.qcow2");
    writeFileSync(image, "qcow2");
    const bounds: (number | undefined)[] = [];
    let kind = "file";
    const run: RunCmd = (argv, opts) => {
      const [, sub] = argv as [string, string];
      if (argv[0] === "ssh" && argv.at(-1)!.includes("test -d")) return Promise.resolve({ code: 0, stdout: Buffer.from(`${kind}\n`) });
      if (sub === "shell") return Promise.resolve({ code: 0, stdout: Buffer.from("-P OUTPUT DROP\n") });
      if (argv[0] === "ssh" && argv.at(-1)!.startsWith("tar -cf")) bounds.push(opts?.maxStdout);
      return Promise.resolve({ code: 0, stdout: packTar([{ path: "r", type: "file", mode: 0o644, data: Buffer.from("x") }]) });
    };
    const sandbox = await new LimaSandboxes({ home, image, run, name: () => "factory-test-1" }).create();
    await sandbox.copyOut("/home/agent/job/r", join(home, "f"), () => true, 1000);
    kind = "dir";
    await sandbox.copyOut("/home/agent/job/r", join(home, "d"), () => true, 1000);
    expect(bounds).toEqual([fileArchiveBound(1000), fileArchiveBound(1000)]);
  });

  test("every ssh but exec's is bounded in time, and in output where its text is read", async () => {
    const home = tempDir("lima-home-");
    const image = join(home, "image.qcow2");
    writeFileSync(image, "qcow2");
    const seen: [string, number | undefined, number | undefined][] = [];
    const run: RunCmd = (argv, opts) => {
      const [, sub] = argv as [string, string];
      const cmd = argv.at(-1)!;
      if (argv[0] === "ssh") seen.push([cmd.split(" ")[0]!, opts?.timeoutMs, opts?.maxStdout]);
      if (argv[0] === "ssh" && cmd.includes("test -d")) return Promise.resolve({ code: 0, stdout: Buffer.from(cmd.includes("/work") ? "dir\n" : "file\n") });
      if (sub === "shell") return Promise.resolve({ code: 0, stdout: Buffer.from("-P OUTPUT DROP\n") });
      return Promise.resolve({ code: 0, stdout: packTar([{ path: "r", type: "file", mode: 0o644, data: Buffer.from("x") }]) });
    };
    const sandbox = await new LimaSandboxes({ home, image, run, name: () => "factory-test-1", maxArchive: 1234 }).create();
    await sandbox.copyOut("/home/agent/work", join(home, "out"), () => true);
    await sandbox.copyOut("/home/agent/job/r", join(home, "r"), () => true);
    expect(SSH_OUTPUT_MAX).toBe(1 << 20);
    expect(seen).toEqual([
      ["mkdir", 300_000, SSH_OUTPUT_MAX],
      ["test", 300_000, SSH_OUTPUT_MAX],
      ["tar", 300_000, 1234],
      ["test", 300_000, SSH_OUTPUT_MAX],
      ["tar", 300_000, 1234],
    ]);
  });

  test("GNU tar's archive of a file of the limit, under the longest name, fits its bound; one record more does not", async () => {
    const dir = tempDir("tar-bound-");
    // A size whose archive just tips into one more 10240-byte record, so
    // a bound one block short would round down and refuse it.
    const max = 1052572;
    const name = "n".repeat(255);
    const fetch = (size: number) => {
      writeFileSync(join(dir, name), Buffer.alloc(size, 1));
      return defaultRun(["tar", "-cf", "-", "-C", dir, name], { maxStdout: fileArchiveBound(max) });
    };
    expect((await fetch(max)).stdout.length).toBe(fileArchiveBound(max));
    await expect(fetch(max + 10240)).rejects.toThrow(/exceeds/);
  });

  test("a machine whose fence is not up is destroyed, never handed out", async () => {
    const { calls, sandboxes } = setup("-P OUTPUT ACCEPT");
    await expect(sandboxes.create()).rejects.toThrow(/network fence is not up/);
    expect(calls.map((c) => c.slice(0, 2))).toContainEqual(["limactl", "delete"]);
  });

  // --- one start at a time per account home (startTurn) ---

  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const ok = (): CmdResult => ({ code: 0, stdout: Buffer.alloc(0) });

  // A fake limactl that counts the starts under way, from create to the end
  // of start, and records every command in `events` as "<instance> <sub>".
  function counting(home: string, opts: { failStart?: string; stopMs?: number } = {}) {
    const state = { active: 0, most: 0, events: [] as string[] };
    const run: RunCmd = async (argv) => {
      const [, sub] = argv as [string, string];
      const name = argv[0] === "ssh" ? "ssh" : argv.find((a) => a.startsWith("factory-")) ?? "";
      state.events.push(`${name} ${sub}`);
      if (argv[0] === "ssh") return ok();
      if (sub === "shell") return { code: 0, stdout: Buffer.from("-P OUTPUT DROP\n") };
      if (sub === "create") {
        state.active++;
        state.most = Math.max(state.most, state.active);
        await delay(100);
        return ok();
      }
      if (sub === "start") {
        await delay(100);
        state.active--;
        return name === opts.failStart ? { code: 1, stdout: Buffer.alloc(0) } : ok();
      }
      if (sub === "stop") await delay(opts.stopMs ?? 0);
      return ok();
    };
    const lines: string[] = [];
    const make = (prefix: string, more: { startWaitMs?: number } = {}) => {
      let n = 0;
      return new LimaSandboxes({ home, image: join(home, "image.qcow2"), run, name: () => `factory-${prefix}-${++n}`, log: (l) => lines.push(l), ...more });
    };
    return { state, make, lines };
  }

  function limaHome(): string {
    const home = tempDir("lima-home-");
    writeFileSync(join(home, "image.qcow2"), "qcow2");
    return home;
  }

  // Another process holding the turn: it runs BEGIN IMMEDIATE on the lock,
  // prints a line, and stays until it is killed.
  async function holdTurn(home: string) {
    const dir = join(home, ".factory", "lima");
    mkdirSync(dir, { recursive: true });
    const script = `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]); db.exec("BEGIN IMMEDIATE"); console.log("held"); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ["--no-warnings", "-e", script, join(dir, "start.lock")], { stdio: ["ignore", "pipe", "inherit"] });
    onTestFinished(() => void child.kill("SIGKILL"));
    await new Promise<void>((resolve, reject) => {
      child.stdout.once("data", () => resolve());
      child.once("exit", (code) => reject(new Error(`the lock holder exited (${code})`)));
    });
    return child;
  }

  test("two LimaSandboxes on one home that create at once never have two starts under way, and both succeed", async () => {
    const home = limaHome();
    const { state, make } = counting(home);
    const [a, b] = await Promise.all([make("a").create(), make("b").create()]);
    expect(state.most).toBe(1);
    expect(state.events.filter((e) => e.endsWith(" start"))).toHaveLength(2);
    await Promise.all([a.destroy(), b.destroy()]);
  }, 10_000);

  test("while another process holds the turn a create waits; when that process is killed, it goes on", async () => {
    const home = limaHome();
    const holder = await holdTurn(home);
    const { state, make } = counting(home);
    let done = false;
    const created = make("a").create().then((s) => { done = true; return s; });
    await delay(1_200);
    expect(done).toBe(false);
    expect(state.events).toEqual([]);
    holder.kill("SIGKILL");
    const sandbox = await created;
    expect(state.events.slice(0, 2)).toEqual(["factory-a-1 create", "factory-a-1 start"]);
    await sandbox.destroy();
  }, 10_000);

  test("with the turn held past startWaitMs, the create goes ahead and says so once", async () => {
    const home = limaHome();
    await holdTurn(home);
    const { state, make, lines } = counting(home);
    const sandbox = await make("a", { startWaitMs: 100 }).create();
    expect(state.events).toContain("factory-a-1 start");
    expect(lines.filter((l) => /no turn to start a machine after 100 ms; starting without one/.test(l))).toHaveLength(1);
    await sandbox.destroy();
  }, 10_000);

  test("with the turn held, an aborted signal ends the wait within a second, and limactl is never called", async () => {
    const home = limaHome();
    await holdTurn(home);
    const { state, make } = counting(home);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 200);
    const t0 = Date.now();
    await expect(make("a").create(stop.signal)).rejects.toThrow("the sandbox's start was ended");
    expect(Date.now() - t0).toBeLessThan(STUCK_MS);
    await expect(make("b").create(stop.signal)).rejects.toThrow("the sandbox's start was ended"); // aborted before
    expect(state.events).toEqual([]);
  });

  test("a start that fails gives its turn up only after its machine's delete, and the next create gets it", async () => {
    const home = limaHome();
    // The stop takes longer than two retries of the turn.
    const { state, make } = counting(home, { failStart: "factory-a-1", stopMs: 1_200 });
    const first = make("a").create();
    while (!state.events.includes("factory-a-1 start")) await delay(10);
    const second = make("b").create();
    const [a, b] = await Promise.all([first, second]); // a goes on with its second machine
    // Every command before b's create is a's: the reads of its failed line, then its delete, run whole, to the list that proves it.
    const before = state.events.slice(0, state.events.indexOf("factory-b-1 create"));
    expect(before.slice(0, 8)).toEqual(["factory-a-1 create", "factory-a-1 start", " list", " -Axo", " -n", "factory-a-1 stop", "factory-a-1 delete", " list"]);
    expect(state.events).toContain("factory-a-2 start");
    expect(state.most).toBe(1); // a's second try has a turn of its own
    await Promise.all([a.destroy(), b.destroy()]);
  }, 10_000);

  test("a failed limactl start logs limactl's own last error, cleaned; the error keeps its text, and no .err file is left", async () => {
    const home = limaHome();
    const lines: string[] = [];
    const files: string[] = [];
    const run: RunCmd = (argv, opts) => {
      const [, sub] = argv as [string, string];
      if (sub === "start") {
        files.push(opts!.stderrFile!);
        writeFileSync(opts!.stderrFile!, [
          'time="2026-12-01T10:00:00Z" level=info msg="Starting the instance"',
          'time="2026-12-01T10:00:09Z" level=fatal msg="exiting, status={Running:false Degraded:false} (hint: see https://user:pw@example.com/x)"',
          'time="2026-12-01T10:00:09Z" level=info msg="bye"',
          "",
        ].join("\n"));
        return Promise.resolve({ code: 1, stdout: Buffer.alloc(0) });
      }
      return Promise.resolve(ok());
    };
    let n = 0;
    const sandboxes = new LimaSandboxes({ home, image: join(home, "image.qcow2"), run, name: () => `factory-test-${++n}`, log: (l) => lines.push(l) });
    const err = await sandboxes.create().then(() => null, (e: Error) => e);
    expect(err?.message).toBe("limactl start failed (exit 1)");
    expect(lines).toContain('lima: limactl start: time="2026-12-01T10:00:09Z" level=fatal msg="exiting, status={Running:false Degraded:false} (hint: see [url]"');
    expect(files).toEqual([1, 2].map((i) => join(home, ".factory", "lima", `limactl-factory-test-${i}.err`)));
    expect(readdirSync(join(home, ".factory", "lima")).filter((f) => f.endsWith(".err"))).toEqual([]);
  });

  test("limactlErrorLine scrubs tokens and URLs, drops control characters, and cuts a long line", () => {
    const token = "ghp_" + "A1b2C3d4E5".repeat(4);
    expect(limactlErrorLine(`level=info msg=a\nlevel=error msg="push ${token} to https://bot:s3cret@github.com/o/r.git" x\nlevel=info msg=b\n`))
      .toBe('level=error msg="push [REDACTED] to [url]" x');
    expect(limactlErrorLine("first\nlast one\u001b[31m red\u0007\n\n")).toBe("last one[31m red");
    expect(limactlErrorLine("x".repeat(1000))).toBe("x".repeat(300));
    expect(limactlErrorLine("")).toBeNull();
    expect(limactlErrorLine("\n \n\u0001\n")).toBeNull();
    expect(limactlErrorLine(`level=fatal ${token}`)).not.toContain(token);
  });

  // --- one line about the host when a start is slow or fails ---

  const never = () => new Promise<CmdResult>(() => {});
  const out = (text: string): CmdResult => ({ code: 0, stdout: Buffer.from(text) });
  const isHostLine = (l: string) => l.startsWith("lima: limactl start of ");

  // A fake limactl whose start takes `startMs` and exits `startCode` (or, with
  // `bySignal`, runs until the signal kills it), and which answers the three
  // reads of the host line, or with `silent` never does. `onStart` is called as
  // each start begins. The list that proves a delete ({{.Name}} alone) always
  // answers, with no instance left.
  function hostSetup(opts: { startMs?: number; startCode?: number; bySignal?: boolean; silent?: boolean; slowStartMs?: number; readMs?: number; onStart?: () => void } = {}) {
    const home = limaHome();
    mkdirSync(join(home, ".lima", "factory-test-1"), { recursive: true });
    writeFileSync(join(home, ".lima", "factory-test-1", "serial.log"), "booting\r\n[  OK  ] Reached target Network\r\n\r\n");
    const calls: string[][] = [];
    const lines: string[] = [];
    const run: RunCmd = async (argv, runOpts) => {
      calls.push([...argv]);
      const [cmd, sub, , format] = argv as [string, string, string, string];
      if (cmd === "ssh") return ok();
      if (sub === "shell") return out("-P OUTPUT DROP\n");
      if (sub === "start") {
        opts.onStart?.();
        if (opts.bySignal) return defaultRun(["sleep", String(HOUR_MS / 1000)], runOpts);
        await delay(opts.startMs ?? 0);
        return { code: opts.startCode ?? 0, stdout: Buffer.alloc(0) };
      }
      if (sub === "list") {
        if (format === "{{.Name}}") return ok();
        return opts.silent ? never() : out("factory-test-1 Running ssh:0\nfactory-12-2-01ab23 Running ssh:60022\n");
      }
      if (cmd === "/bin/ps") return opts.silent ? never() : out("/sbin/launchd\n/opt/homebrew/bin/qemu-system-aarch64\nqemu-img\n/usr/local/bin/qemu-system-x86_64\n");
      if (cmd === "/usr/sbin/sysctl") return opts.silent ? never() : out("41\n");
      return ok();
    };
    let n = 0;
    const sandboxes = new LimaSandboxes({
      home, image: join(home, "image.qcow2"), run, name: () => `factory-test-${++n}`, log: (l) => lines.push(l),
      ...(opts.slowStartMs === undefined ? {} : { slowStartMs: opts.slowStartMs }),
      ...(opts.readMs === undefined ? {} : { readMs: opts.readMs }),
    });
    const index = (pred: (c: string[]) => boolean) => calls.findIndex(pred);
    return { sandboxes, calls, lines, index };
  }

  test("a start still running after slowStartMs logs one line about the host", async () => {
    const { sandboxes, lines } = hostSetup({ startMs: 300, slowStartMs: 50 });
    const sandbox = await sandboxes.create();
    const host = lines.filter(isHostLine);
    expect(host).toHaveLength(1);
    expect(host[0]).toMatch(new RegExp("^lima: limactl start of factory-test-1 still running after 0 s: "
      + "instances factory-test-1 Running ssh:0, factory-12-2-01ab23 Running ssh:60022; qemu processes 2; memory level 41%; "
      + "free pages \\d+ of \\d+ MiB; load \\d+\\.\\d \\d+\\.\\d \\d+\\.\\d on \\d+ CPUs; serial: \\[ OK \\] Reached target Network$"));
    await sandbox.destroy();
  }, 10_000);

  test("the slow line is made beside the start: reads that never answer do not hold create, and are left out", async () => {
    const { sandboxes, lines } = hostSetup({ startMs: 300, slowStartMs: 50, silent: true, readMs: 1_001 });
    const giveUp = hold(1_001); // the reads give up only when told
    const sandbox = await sandboxes.create();
    expect(lines.filter(isHostLine)).toEqual([]);
    giveUp();
    await vi.waitFor(() => expect(lines.some(isHostLine)).toBe(true));
    const host = lines.filter(isHostLine);
    expect(host).toHaveLength(1);
    expect(host[0]).toMatch(/still running after 0 s: free pages \d+ of \d+ MiB; load .* on \d+ CPUs; serial: \[ OK \] Reached target Network$/);
    expect(host[0]).not.toMatch(/instances|qemu|memory level/);
    await sandbox.destroy();
  }, 10_000);

  test("a start that fails logs one failed line, read before the machine's delete, and throws the same error", async () => {
    const forward = stopClock();
    const { sandboxes, lines, index } = hostSetup({ startCode: 1, onStart: () => forward(7_000) });
    await expect(sandboxes.create()).rejects.toThrow(/^limactl start failed \(exit 1\)$/);
    const host = lines.filter(isHostLine);
    expect(host).toHaveLength(2); // and its second machine's
    expect(host[0]).toMatch(/^lima: limactl start of factory-test-1 failed after 7 s: instances .*; qemu processes 2; memory level 41%; .*; serial: \[ OK \] Reached target Network$/);
    expect(host[1]).toMatch(/^lima: limactl start of factory-test-2 failed after 7 s: /);
    const stop = index((c) => c[1] === "stop");
    expect(stop).toBeGreaterThan(0);
    for (const read of [index((c) => c[0] === "/bin/ps"), index((c) => c[0] === "/usr/sbin/sysctl"), index((c) => c[1] === "list" && c[3] !== "{{.Name}}")]) {
      expect(read).toBeGreaterThan(0);
      expect(read).toBeLessThan(stop);
    }
  });

  test("a start that fails while the reads never answer still throws its error, and the machine is deleted", async () => {
    const { sandboxes, lines, calls } = hostSetup({ startCode: 1, silent: true, readMs: 200 });
    await expect(sandboxes.create()).rejects.toThrow(/^limactl start failed \(exit 1\)$/);
    expect(calls.map((c) => c[1]).slice(-3)).toEqual(["stop", "delete", "list"]);
    expect(lines.filter(isHostLine)).toHaveLength(2); // one per machine
  }, 5_000);

  test("a quick start that succeeds logs no host line and reads nothing", async () => {
    const { sandboxes, lines, calls } = hostSetup({ slowStartMs: 50 });
    const sandbox = await sandboxes.create();
    await delay(200);
    expect(lines.filter(isHostLine)).toEqual([]);
    expect(calls.filter((c) => c[0] === "/bin/ps" || c[0] === "/usr/sbin/sysctl")).toEqual([]);
    await sandbox.destroy();
  });

  test("a start ended by its signal logs no failed line; its slow line is there if it ran that long", async () => {
    const { sandboxes, lines, calls } = hostSetup({ bySignal: true, slowStartMs: 50 });
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 300);
    await expect(sandboxes.create(stop.signal)).rejects.toThrow(/limactl start failed/);
    const host = lines.filter(isHostLine);
    expect(host).toHaveLength(1);
    expect(host[0]).toMatch(/still running after/);
    const subs = calls.map((c) => c[1]);
    expect(subs.slice(subs.indexOf("start") + 1).filter((s) => s === "stop" || s === "delete")).toEqual(["stop", "delete"]);
    expect(calls.slice(calls.findIndex((c) => c[1] === "stop")).filter((c) => c[0] === "/bin/ps")).toEqual([]);
  }, 10_000);

  test("hostLine cleans every text, leaves out what is missing or no number, and always gives free pages and load", () => {
    const token = "ghp_" + "A1b2C3d4E5".repeat(4);
    const facts = { freeMem: 812 * 1024 * 1024, totalMem: 32768 * 1024 * 1024, load: [9.08, 7, 5.2], cpus: 8 };
    const serial = `first\r\n\u001b[0;32m  OK  \u001b[0m] push ${token} to https://bot:s3cret@github.com/o/r.git\tdone\u0007\r\n\r\n`;
    const line = hostLine("factory-12-3-ab12cd", "failed after 600 s", { ...facts, instances: null, ps: null, memoryLevel: "high", serial });
    expect(line).toBe("lima: limactl start of factory-12-3-ab12cd failed after 600 s: free pages 812 of 32768 MiB; load 9.1 7.0 5.2 on 8 CPUs; "
      + "serial: OK ] push [REDACTED] to [url] done");
    expect(line).not.toContain(token);
    const long = hostLine("m", "x", { ...facts, instances: `${"i".repeat(300)} Running\n${"j".repeat(300)} Stopped\n`, ps: "", memoryLevel: "1234", serial: "y".repeat(500) });
    expect(long).toContain(`instances ${"i".repeat(300)} Running, ${"j".repeat(400 - 310)}; qemu processes 0;`);
    expect(long).toContain(`serial: ${"y".repeat(200)}`);
    expect(long).not.toContain("y".repeat(201));
    expect(long).not.toContain("memory level");
    expect(hostLine("m", "x", { ...facts, instances: null, ps: null, memoryLevel: null, serial: null }))
      .toBe("lima: limactl start of m x: free pages 812 of 32768 MiB; load 9.1 7.0 5.2 on 8 CPUs");
  });

  test("a missing image is refused before limactl is called", async () => {
    const home = tempDir("lima-home-");
    const { calls, run } = fakeRun("-P OUTPUT DROP");
    const sandboxes = new LimaSandboxes({ home, image: join(home, "nope.qcow2"), run });
    await expect(sandboxes.create()).rejects.toThrow(/build-image/);
    expect(calls).toEqual([]);
  });

  // --- a start that fails is tried once more, on a fresh machine (T373) ---

  // A fake limactl that keeps its instances, each with a directory under
  // ~/.lima, and records "<instance> <sub>". `start` answers the nth start.
  function keeping(opts: { start?: (n: number, runOpts?: Parameters<RunCmd>[1]) => Promise<CmdResult>; createCode?: number; fence?: string; undeletable?: boolean } = {}) {
    const home = limaHome();
    const instances = new Set<string>();
    const events: string[] = [];
    const lines: string[] = [];
    const limits: (number | undefined)[] = [];
    let starts = 0;
    const run: RunCmd = async (argv, runOpts) => {
      const [cmd, sub, , format] = argv as [string, string, string, string];
      const name = argv.find((a) => a.startsWith("factory-")) ?? "";
      events.push(`${name} ${cmd === "ssh" ? "ssh" : sub}`);
      if (cmd === "ssh") return ok();
      if (cmd !== "limactl") return { code: 1, stdout: Buffer.alloc(0) }; // the host line's reads
      if (sub === "create") {
        if (opts.createCode !== undefined) return { code: opts.createCode, stdout: Buffer.alloc(0) };
        instances.add(name);
        mkdirSync(join(home, ".lima", name), { recursive: true });
        writeFileSync(join(home, ".lima", name, "serial.log"), "booting\n");
        return ok();
      }
      if (sub === "start") {
        limits.push(runOpts?.timeoutMs);
        return opts.start === undefined ? ok() : opts.start(++starts, runOpts);
      }
      if (sub === "shell") return out(`${opts.fence ?? "-P OUTPUT DROP"}\n`);
      if (sub === "delete" && !opts.undeletable) instances.delete(name); // its directory stays, as residue
      if (sub === "list") return format === "{{.Name}}" ? out([...instances].join("\n")) : ok();
      return ok();
    };
    let n = 0;
    const sandboxes = new LimaSandboxes({ home, image: join(home, "image.qcow2"), run, name: () => `factory-12-${++n}-01ab23`, log: (l) => lines.push(l), startLimitMs: 200 });
    // What is left of a machine: its instance, its directory, any file that names it.
    const left = (name: string) => [
      ...(instances.has(name) ? ["instance"] : []),
      ...(existsSync(join(home, ".lima", name)) ? ["directory"] : []),
      ...readdirSync(join(home, ".factory", "lima")).filter((f) => f.includes(name)),
    ];
    return { home, instances, events, lines, limits, sandboxes, left, count: (sub: string) => events.filter((e) => e.endsWith(` ${sub}`)).length };
  }
  const hang = (_: number, runOpts?: Parameters<RunCmd>[1]) => defaultRun(["sleep", String(HOUR_MS / 1000)], runOpts);
  const exit1 = () => Promise.resolve({ code: 1, stdout: Buffer.alloc(0) });
  const FIRST = "factory-12-1-01ab23";
  const SECOND = "factory-12-2-01ab23";

  test("a start that hangs is ended at its limit, its machine removed whole, and a second machine is started and handed out", async () => {
    const { events, lines, limits, sandboxes, left } = keeping({ start: (n, o) => (n === 1 ? hang(n, o) : Promise.resolve(ok())) });
    const sandbox = await sandboxes.create();
    expect(limits).toEqual([200, 200]);
    const firstGone = events.lastIndexOf(" list", events.indexOf(`${SECOND} create`));
    expect(events.slice(0, events.indexOf(`${FIRST} stop`))).toEqual([`${FIRST} create`, `${FIRST} start`, " list", " -Axo", " -n"]); // its failed line's reads
    expect(events.slice(events.indexOf(`${FIRST} stop`), firstGone + 1)).toEqual([`${FIRST} stop`, `${FIRST} delete`, " list"]);
    expect(events.slice(firstGone + 1)).toEqual([`${SECOND} create`, `${SECOND} start`, `${SECOND} shell`, " ssh"]);
    expect(left(FIRST)).toEqual([]);
    const host = lines.findIndex((l) => new RegExp(`^lima: limactl start of ${FIRST} failed after \\d+ s: `).test(l));
    expect(host).toBeGreaterThanOrEqual(0);
    expect(lines[host + 1]).toBe(`lima: ${FIRST} did not start; second and last try: ${SECOND}`);
    expect((sandbox as LimaSandbox).startupMs).toBeGreaterThanOrEqual(200); // both tries
    await sandbox.destroy();
    expect(events.slice(-3)).toEqual([`${SECOND} stop`, `${SECOND} delete`, " list"]);
    expect(left(SECOND)).toEqual([]);
  }, 10_000);

  test.each([
    ["by the limit", hang, "limactl start failed (exit 124)"],
    ["by its exit code", exit1, "limactl start failed (exit 1)"],
  ])("two starts that fail %s: no third, a reason the server reads, and nothing left", async (_, start, message) => {
    const { instances, lines, sandboxes, left, count } = keeping({ start });
    const err = await sandboxes.create().then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(StartFailed);
    expect(err?.message).toBe(message);
    expect(readStepLine(`clone: ${err?.message}`)).toEqual({ step: "clone", id: "limactl" });
    expect(count("create")).toBe(2);
    expect(count("start")).toBe(2);
    expect(lines.filter((l) => l.includes("second and last try"))).toEqual([`lima: ${FIRST} did not start; second and last try: ${SECOND}`]);
    expect(instances.size).toBe(0);
    expect([...left(FIRST), ...left(SECOND)]).toEqual([]);
  }, 10_000);

  test("a failed start whose machine cannot be deleted is not tried again", async () => {
    const { lines, sandboxes, count } = keeping({ start: exit1, undeletable: true });
    const err = await sandboxes.create().then(() => null, (e: Error) => e);
    expect(err).toMatchObject({ message: "limactl start failed (exit 1)", gone: false });
    expect(count("create")).toBe(1);
    expect(lines.filter((l) => l.includes("second and last try"))).toEqual([]);
  }, 15_000);

  test.each([
    ["a failed create", { createCode: 1 }, /^limactl create failed \(exit 1\)$/],
    ["a fence that is down", { fence: "-P OUTPUT ACCEPT" }, /network fence is not up/],
    ["a signal during the start", { start: hang }, /^limactl start failed \(exit 124\)$/],
  ])("%s is not tried again, and leaves nothing", async (what, opts, message) => {
    const { sandboxes, left, count } = keeping(opts);
    const stop = new AbortController();
    if (what.startsWith("a signal")) setTimeout(() => stop.abort(), 50);
    await expect(sandboxes.create(stop.signal)).rejects.toThrow(message);
    expect(count("create")).toBe(1);
    expect(left(FIRST)).toEqual([]);
  }, 10_000);

  test("each limactl start is given START_LIMIT_MS, and two starts with their waits leave a review over half of its time", async () => {
    const home = limaHome();
    const limits: (number | undefined)[] = [];
    const run: RunCmd = (argv, opts) => {
      if (argv[1] === "start") limits.push(opts?.timeoutMs);
      return Promise.resolve(argv[1] === "shell" ? out("-P OUTPUT DROP\n") : ok());
    };
    const sandbox = await new LimaSandboxes({ home, image: join(home, "image.qcow2"), run, name: () => "factory-test-1" }).create();
    expect(limits).toEqual([START_LIMIT_MS]);
    await sandbox.destroy();
    const config = JSON.parse(readFileSync(new URL("../factory.config.json", import.meta.url), "utf8")) as { limits: { review: { wall_s: number } } };
    const wallMs = config.limits.review.wall_s * 1000;
    // job.ts's session: what is left after two starts, each with its longest wait for the turn.
    expect(wallMs + START_MS - 2 * (START_WAIT_MS + START_LIMIT_MS)).toBeGreaterThan(wallMs / 2);
  });
});
