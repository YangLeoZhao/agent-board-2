// The launchd job, rendered from its template with made-up paths: its shape, and that it
// holds no secret. plutil is not on Linux, so the shape is read here.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { LABEL, PATH, PLIST, parseArgs, plist, type Params } from "./launchd.ts";
import { V1_SERVICE } from "./main.ts";

const P: Params = {
  user: "fafactoryctory", home: "/Users/fafactoryctory", node: "/usr/local/bin/node", repo: "/Users/fafactoryctory/agent-board-2",
  runnerJson: "/Users/fafactoryctory/.factory/runner.json", log: "/Users/fafactoryctory/.factory/logs/runner.log",
};
const TEMPLATE = readFileSync(new URL("launchd/runner.plist", import.meta.url), "utf8");

// The top-level dict as key -> raw value: enough of a plist reader for this one file.
function top(xml: string): Map<string, string> {
  const body = /<plist version="1.0">\s*<dict>([\s\S]*)<\/dict>\s*<\/plist>\s*$/.exec(xml)![1]!;
  const out = new Map<string, string>();
  const re = /<key>([^<]+)<\/key>\s*(<(string|integer)>[^<]*<\/\3>|<true\/>|<false\/>|<array>[\s\S]*?<\/array>|<dict>[\s\S]*?<\/dict>)/g;
  for (const m of body.matchAll(re)) out.set(m[1]!, m[2]!);
  expect(body.replace(re, "").replace(/<!--[\s\S]*?-->/g, "").trim()).toBe(""); // nothing it did not read
  return out;
}
const strings = (raw: string) => [...raw.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]!);

test("the job: the runner as its user, at boot, started again whenever it exits, logging to a file", () => {
  const job = top(plist(P));
  expect([...job.keys()]).toEqual([
    "Label", "UserName", "ProgramArguments", "WorkingDirectory", "EnvironmentVariables", "RunAtLoad", "KeepAlive", "ThrottleInterval", "StandardOutPath", "StandardErrorPath",
  ]);
  expect(job.get("Label")).toBe(`<string>${LABEL}</string>`);
  expect(LABEL).not.toBe(V1_SERVICE);
  expect(PLIST).toBe(`/Library/LaunchDaemons/${LABEL}.plist`);
  expect(job.get("UserName")).toBe("<string>fafactoryctory</string>");
  expect(strings(job.get("ProgramArguments")!)).toEqual([P.node, `${P.repo}/runner/main.ts`, P.runnerJson]);
  expect(job.get("RunAtLoad")).toBe("<true/>");
  expect(job.get("KeepAlive")).toBe("<true/>");
  expect(job.get("ThrottleInterval")).toBe("<integer>30</integer>");
  expect([job.get("StandardOutPath"), job.get("StandardErrorPath")]).toEqual([`<string>${P.log}</string>`, `<string>${P.log}</string>`]);
  expect(strings(job.get("EnvironmentVariables")!)).toEqual([P.home, PATH, "lima", P.log]);
  expect(job.get("EnvironmentVariables")).toMatch(/<key>HOME<\/key>[\s\S]*<key>PATH<\/key>[\s\S]*<key>RUNNER_SANDBOX<\/key>[\s\S]*<key>RUNNER_LOG<\/key>/);
});

test("no secret: the template and the job hold paths and names only", () => {
  const job = plist(P);
  for (const text of [TEMPLATE, job]) {
    expect(text).not.toMatch(/token|secret|credential|password|api[_-]?key|BEGIN [A-Z ]*PRIVATE KEY|ANTHROPIC|CLAUDE_CODE/i);
  }
  const values = [...job.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]!);
  expect(values.filter((v) => !v.startsWith("/") && !/^[\w.-]+$/.test(v))).toEqual([]);
  expect(job).not.toMatch(/\{\{/);
});

test("a value that is not an absolute path, or not a user name, is refused; markup in a path is escaped", () => {
  expect(() => plist({ ...P, home: "Users/fafactoryctory" })).toThrow("--home: must be an absolute path");
  expect(() => plist({ ...P, runnerJson: "/x\n<key>KeepAlive</key>" })).toThrow("--runner-json: must be an absolute path");
  expect(() => plist({ ...P, user: "Faf Actory" })).toThrow("--user: not a macOS user name");
  expect(() => parseArgs(["--user", "u"])).toThrow("missing --home, --node, --repo, --runner-json, --log");
});

test("the command line prints the same plist", () => {
  const args = ["--user", P.user, "--home", P.home, "--node", P.node, "--repo", P.repo, "--runner-json", P.runnerJson, "--log", P.log];
  expect(parseArgs(args)).toEqual(P);
  expect(execFileSync(process.execPath, [new URL("launchd.ts", import.meta.url).pathname, ...args], { encoding: "utf8" })).toBe(plist(P));
});

test("--name: a second runner's job, labelled apart, and a name that is not a runner's is refused (#370)", () => {
  const args = ["--user", P.user, "--home", P.home, "--node", P.node, "--repo", `${P.repo}-jessie`, "--runner-json", P.runnerJson, "--log", P.log];
  const job = top(plist(parseArgs([...args, "--name", "jessie"])));
  expect(job.get("Label")).toBe(`<string>${LABEL}-jessie</string>`);
  expect(strings(job.get("ProgramArguments")!)).toEqual([P.node, `${P.repo}-jessie/runner/main.ts`, P.runnerJson]);
  for (const bad of ["", "Jessie", "9lives", "a.b", "a/../b", "x".repeat(33), "devin"]) {
    expect(() => plist({ ...P, name: bad })).toThrow("--name: a runner's name");
  }
  expect(() => plist({ ...P, name: "jessie", worker: "devin" })).toThrow("--name: a runner's name");
  expect(() => plist(parseArgs([...args, "--name"]))).toThrow("--name: a runner's name");
  expect(top(plist({ ...P, name: "x".repeat(32) })).get("Label")).toBe(`<string>${LABEL}-${"x".repeat(32)}</string>`);
});

test("install.sh refuses while V1's runner is loaded, bootstraps the system domain, and uninstall.sh boots it out", () => {
  const install = readFileSync(new URL("../scripts/runner-service/install.sh", import.meta.url), "utf8");
  const uninstall = readFileSync(new URL("../scripts/runner-service/uninstall.sh", import.meta.url), "utf8");
  expect(install).toContain(`V1=${V1_SERVICE}`);
  expect(install).toMatch(/launchctl print "system\/\$V1"[^\n]*\n[^\n]*refuse/);
  expect(install).toContain(`LABEL=${LABEL}`);
  expect(install).toMatch(/launchctl bootstrap system "\$PLIST"/);
  // Root runs nothing the runner's user can change: node only through as_user or as_you, the
  // renderer from your checkout, no node found on the runner's PATH, no write in its home as root.
  const code = install.split("\n").filter((l) => !l.trimStart().startsWith("#"));
  expect(code.filter((l) => l.includes('"$NODE"') && !/^\s*(private "\$\()?as_(user|you) "\$NODE"/.test(l) && !l.includes("stat -L"))).toEqual([]);
  expect(install).toContain('as_you "$NODE" "$SRC/runner/launchd.ts"');
  expect(install).not.toMatch(/command -v node/);
  expect(code.filter((l) => /^\s*(rm|mv|chmod|tail|tee|mkdir)\b.*\$(REPO|FACTORY|RUNNER_JSON)/.test(l))).toEqual([]);
  // The log, which launchd opens as root, sits in a directory only root can change.
  expect(install).toContain("LOG_DIR=/Library/Logs/agentboard2");
  expect(code.filter((l) => /^(mkdir -p|chown root:wheel|chmod 755) "\$LOG_DIR"$/.test(l.trim()))).toHaveLength(3);
  expect(install).toMatch(/--log "\$LOG_DIR\/runner\.log"/);
  expect(install).not.toMatch(/newsyslog/);
  expect(uninstall).toContain(`LABEL=${LABEL}`);
  expect(uninstall).toMatch(/launchctl bootout "system\/\$LABEL"/);
});

test("install.sh, run with V1's runner loaded, refuses before anything else; with it not loaded, it does not", () => {
  const stubs = mkdtempSync(join(tmpdir(), "install-stubs-"));
  try {
    const run = (v1Loaded: boolean) => {
      writeFileSync(join(stubs, "uname"), "#!/bin/sh\necho Darwin\n", { mode: 0o755 });
      writeFileSync(join(stubs, "launchctl"), `#!/bin/sh\n[ "$1 $2" = "print system/${V1_SERVICE}" ] && exit ${v1Loaded ? 0 : 113}\nexit 113\n`, { mode: 0o755 });
      return spawnSync("bash", [new URL("../scripts/runner-service/install.sh", import.meta.url).pathname], {
        encoding: "utf8", env: { PATH: `${stubs}:${process.env.PATH}`, HOME: stubs },
      });
    };
    const loaded = run(true);
    expect(loaded.status).toBe(1);
    expect(loaded.stderr).toMatch(/^install\.sh: refuse to install: launchd has com\.agentboard\.runner \(V1's runner\) loaded/m);
    const free = run(false);
    expect(free.status).toBe(1); // it stops later, for want of root or of the runner's user, never for V1
    expect(free.stderr).not.toMatch(/refuse/);
  } finally {
    rmSync(stubs, { recursive: true, force: true });
  }
});

test("install.sh and uninstall.sh refuse a name that is not a runner's, and install.sh --name with --devin, before anything else (#370)", () => {
  const stubs = mkdtempSync(join(tmpdir(), "install-stubs-"));
  try {
    writeFileSync(join(stubs, "uname"), "#!/bin/sh\necho Darwin\n", { mode: 0o755 });
    writeFileSync(join(stubs, "launchctl"), `#!/bin/sh\necho "$*" >>${join(stubs, "launchctl.log")}\nexit 113\n`, { mode: 0o755 });
    const run = (script: string, ...args: string[]) => spawnSync("bash", [new URL(`../scripts/runner-service/${script}`, import.meta.url).pathname, ...args], {
      encoding: "utf8", env: { PATH: `${stubs}:${process.env.PATH}`, HOME: stubs },
    });
    for (const bad of ["Jessie", "a/../b", "x".repeat(33), "devin"]) {
      const r = run("install.sh", "--name", bad);
      expect([r.status, r.stderr]).toEqual([1, `install.sh: --name: [a-z][a-z0-9-]{0,31}, and not devin: ${bad}\n`]);
    }
    expect(run("install.sh", "--devin", "--name", "jessie").stderr).toBe("install.sh: --name and --devin: one or the other\n");
    expect(run("install.sh", "--name").stderr).toBe("install.sh: --name needs a name\n");
    expect(run("install.sh", "--name", "").stderr).toBe("install.sh: --name needs a name\n");
    expect(run("install.sh", "--name=jessie").stderr).toMatch(/^install\.sh: unknown argument --name=jessie /);
    expect(existsSync(join(stubs, "launchctl.log"))).toBe(false); // refused before launchd is asked anything
    expect(run("install.sh", "--name", "jessie").stderr).not.toMatch(/--name/); // a good name goes on, to stop later
    // uninstall.sh: no argument, --devin, or --name N; anything else removes nothing, not the first runner.
    const usage = "uninstall.sh: usage: uninstall.sh [--devin | --name N], N matching [a-z][a-z0-9-]{0,31}, not devin; nothing was removed\n";
    rmSync(join(stubs, "launchctl.log"), { force: true });
    for (const args of [["--name=jessie"], ["--name"], ["--name", "a/../b"], ["--name", "devin"], ["--devin", "--name", "jessie"], ["--name", "jessie", "--devin"], ["--devin", "x"], ["jessie"]]) {
      const u = run("uninstall.sh", ...args);
      expect([args, u.status, u.stdout, u.stderr]).toEqual([args, 1, "", usage]);
    }
    expect(existsSync(join(stubs, "launchctl.log"))).toBe(false);
  } finally {
    rmSync(stubs, { recursive: true, force: true });
  }
});
