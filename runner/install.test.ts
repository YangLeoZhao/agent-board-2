// install.sh and uninstall.sh run to the end on Linux, against stub commands, in a fake home and
// a fake /Library: each service's install, reinstall and uninstall touches its own files and no other's.
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { tempDir } from "../core/test/temp.ts";

const SERVICES = [
  { args: [], label: "com.agentboard2.runner", copy: "agent-board-2", settings: "runner.json", log: "agentboard2", program: "runner/main.ts",
    files: { credential_file: "runner-credential", token_file: "model-token", work_dir: "work" } },
  { args: ["--devin"], label: "com.agentboard2.devin", copy: "agent-board-2-devin", settings: "devin.json", log: "agentboard2-devin", program: "runner/devin-main.ts",
    files: { credential_file: "devin-credential", key_file: "devin-api-key", work_dir: "work-devin" } },
  { args: ["--name", "jessie"], label: "com.agentboard2.runner-jessie", copy: "agent-board-2-jessie", settings: "runner-jessie.json", log: "agentboard2-jessie", program: "runner/main.ts",
    files: { credential_file: "runner-jessie-credential", token_file: "model-token-jessie", work_dir: "work-jessie" } },
];
const SECRETS = ["runner-credential", "model-token", "devin-credential", "devin-api-key", "runner-jessie-credential", "model-token-jessie"];

// Every regular file under home, Library and loaded, by its path from the world, to its content.
function files(world: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (rel: string) => {
    const st = lstatSync(join(world, rel));
    if (st.isDirectory()) for (const e of readdirSync(join(world, rel))) walk(join(rel, e));
    else if (st.isFile()) out.set(rel, readFileSync(join(world, rel), "utf8"));
  };
  for (const top of ["home", "Library", "loaded"]) walk(top);
  return out;
}
const changed = (a: Map<string, string>, b: Map<string, string>) =>
  [...new Set([...a.keys(), ...b.keys()])].filter((p) => a.get(p) !== b.get(p)).sort();

function makeWorld() {
  const world = tempDir("install-");
  const bin = join(world, "bin"), checkout = join(world, "checkout");
  for (const d of ["bin", "home/.factory", "Library/LaunchDaemons", "Library/Logs", "loaded", "checkout"]) mkdirSync(join(world, d), { recursive: true });
  const stubs: Record<string, string> = {
    uname: "echo Darwin", id: "exit 0", sleep: "exit 0", plutil: "exit 0", chown: "exit 0",
    dscl: `echo "NFSHomeDirectory: ${world}/home"`,
    stat: `if [ "$1" = -L ]; then echo root; else echo "fafactoryctory 600"; fi`,
    sudo: `[ "$1" = -u ] && shift 2\n[ "$1" = -H ] && shift\nexec "$@"`,
    install: `for a; do prev=$last; last=$a; done\nexec cp "$prev" "$last"`,
    launchctl: `echo "$*" >>${world}/launchctl.log
case $1 in
  print) [ -e ${world}/loaded/\${2#system/} ] || exit 113; printf '\\tpid = 42\\n' ;;
  bootout) rm ${world}/loaded/\${2#system/} 2>/dev/null || exit 3 ;;
  bootstrap) touch ${world}/loaded/$(basename "$3" .plist) ;;
esac`,
  };
  for (const [name, body] of Object.entries(stubs)) writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  for (const f of ["runner/launchd.ts", "runner/launchd/runner.plist"]) {
    mkdirSync(dirname(join(checkout, f)), { recursive: true });
    copyFileSync(new URL(`../${f}`, import.meta.url), join(checkout, f));
  }
  for (const s of ["install.sh", "uninstall.sh"]) {
    const text = readFileSync(new URL(`../scripts/runner-service/${s}`, import.meta.url), "utf8");
    const local = text.replaceAll("/Library/", `${world}/Library/`).replaceAll("$EUID", "0");
    expect(local).not.toBe(text);
    mkdirSync(join(checkout, "scripts/runner-service"), { recursive: true });
    writeFileSync(join(checkout, "scripts/runner-service", s), local, { mode: 0o755 });
  }
  writeFileSync(join(checkout, "old.txt"), "old\n");
  for (const s of SECRETS) writeFileSync(join(world, "home/.factory", s), `${s}\n`, { mode: 0o600 });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", checkout, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: world } }).trim();
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  const run = (script: string, args: readonly string[]) => {
    rmSync(join(world, "launchctl.log"), { force: true });
    const r = spawnSync("bash", [join(checkout, "scripts/runner-service", script), ...args], {
      encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, HOME: world, TMPDIR: world, SUDO_USER: "owner", NODE: process.execPath },
    });
    const log = existsSync(join(world, "launchctl.log")) ? readFileSync(join(world, "launchctl.log"), "utf8").trim().split("\n") : [];
    return { ...r, launchctl: log.filter((l) => !l.startsWith("print ")) };
  };
  // Changes a stub command, which must hold `from`.
  const edit = (command: string, from: string, to: string) => {
    const text = readFileSync(join(bin, command), "utf8");
    expect(text).toContain(from);
    writeFileSync(join(bin, command), text.replaceAll(from, to));
  };
  return { world, checkout, git, run, edit };
}

test("install.sh installs, reinstalls and uninstall.sh removes each of the three services, touching no other's files", () => {
  const { world, checkout, git, run } = makeWorld();
  const home = join(world, "home");
  const plistOf = (label: string) => `Library/LaunchDaemons/${label}.plist`;

  let commit = git("rev-parse", "HEAD");
  const tracked = git("ls-files").split("\n");
  for (const s of SERVICES) {
    const before = files(world);
    const r = run("install.sh", [...s.args, "--server", "https://factory.example"]);
    expect([r.status, r.stderr]).toEqual([0, ""]);
    expect(r.stdout).toContain(`install.sh: ${s.label} is running (pid 42)\n`);
    const after = files(world);
    expect(changed(before, after)).toEqual([
      ...[...tracked, ".commit"].map((f) => `home/${s.copy}/${f}`), `home/.factory/${s.settings}`,
      `Library/Logs/${s.log}/runner.log`, `Library/Logs/${s.log}/runner.log.1`, plistOf(s.label), `loaded/${s.label}`,
    ].sort());
    expect(after.get(`home/${s.copy}/.commit`)).toBe(`${commit}\n`);
    expect(JSON.parse(after.get(`home/.factory/${s.settings}`)!)).toMatchObject({
      server: "https://factory.example", factory_config: `${home}/${s.copy}/factory.deploy.json`,
      ...Object.fromEntries(Object.entries(s.files).map(([k, f]) => [k, `${home}/.factory/${f}`])),
    });
    const plist = after.get(plistOf(s.label))!;
    for (const v of [s.label, `${home}/${s.copy}/${s.program}`, `${home}/.factory/${s.settings}`, `${world}/Library/Logs/${s.log}/runner.log`]) {
      expect(plist).toContain(`<string>${v}</string>`);
    }
  }

  rmSync(join(checkout, "old.txt"));
  writeFileSync(join(checkout, "new.txt"), "new\n");
  git("add", "-A");
  git("commit", "-q", "-m", "second");
  commit = git("rev-parse", "HEAD");
  for (const s of SERVICES) {
    // The runner's logs survive a reinstall as they are.
    const logs = [`Library/Logs/${s.log}/runner.log`, `Library/Logs/${s.log}/runner.log.1`];
    for (const l of logs) writeFileSync(join(world, l), `${l}: a line\n`);
    const before = files(world);
    const r = run("install.sh", s.args);
    expect([r.status, r.stderr]).toEqual([0, ""]);
    expect(r.stdout).toContain(`install.sh: ${s.label} is running (pid 42)\n`);
    const after = files(world);
    expect(changed(before, after)).toEqual([".commit", "new.txt", "old.txt"].map((f) => `home/${s.copy}/${f}`));
    expect(after.has(`home/${s.copy}/old.txt`)).toBe(false);
    for (const l of logs) expect(after.get(l)).toBe(`${l}: a line\n`);
    expect(after.get(`home/${s.copy}/.commit`)).toBe(`${commit}\n`);
    expect(r.launchctl).toEqual([`bootout system/${s.label}`, `enable system/${s.label}`, `bootstrap system ${world}/${plistOf(s.label)}`]);
  }

  for (const s of SERVICES) {
    const before = files(world);
    const r = run("uninstall.sh", s.args);
    expect([r.status, r.stderr, r.stdout]).toEqual([0, "", `uninstall.sh: removed ${s.label}\n`]);
    expect(changed(before, files(world))).toEqual([plistOf(s.label), `loaded/${s.label}`]);
    expect(r.launchctl).toEqual([`bootout system/${s.label}`]);
  }
}, 30_000);

// Each check install.sh makes before it replaces a running runner stops it, and nothing under home, Library or loaded changes
// but the new copy beside the old one.
const OUT = ["bootout system/com.agentboard2.runner"];
const IN = [...OUT, "enable system/com.agentboard2.runner", expect.stringMatching(/^bootstrap system /)];
const temporary = (world: string) => readdirSync(world).filter((f) => f.startsWith("tmp."));
test.each<{ name: string; spoil: (w: ReturnType<typeof makeWorld>) => void; error: string | RegExp; launchctl: unknown[]; copied?: true }>([
  { name: "the checkout has changes", spoil: (w) => writeFileSync(join(w.checkout, "old.txt"), "edited\n"), error: "has changes: ", launchctl: [] },
  { name: "a secret's mode is not 600", spoil: (w) => w.edit("stat", "600", "644"), error: "/runner-credential must be owned by", launchctl: [] },
  { name: "a secret is not its user's", spoil: (w) => w.edit("stat", "fafactoryctory", "staff"), error: "/runner-credential must be owned by", launchctl: [] },
  { name: "a secret is missing", spoil: (w) => rmSync(join(w.world, "home/.factory/model-token")), error: "/model-token is missing (runner.json's token_file)", launchctl: [] },
  { name: "the runner's user can replace node", spoil: (w) => w.edit("stat", "echo root", "echo fafactoryctory"), error: " belongs to fafactoryctory: ", launchctl: [] },
  { name: "the commit cannot be copied", spoil: (w) => writeFileSync(join(w.world, "bin/tar"), "#!/bin/sh\necho no room >&2\nexit 1\n", { mode: 0o755 }), error: /^no room$/m, launchctl: [], copied: true },
  { name: "the service file cannot be rendered", spoil: (w) => {
    writeFileSync(join(w.checkout, "runner/launchd.ts"), "process.exit(2);\n");
    w.git("commit", "-q", "-am", "unrenderable");
  }, error: "could not render the plist", launchctl: [], copied: true },
  { name: "the service file does not lint", spoil: (w) => w.edit("plutil", "exit 0", "exit 1"), error: "the rendered plist does not lint", launchctl: [], copied: true },
  { name: "a log is a link", spoil: (w) => {
    const log = join(w.world, "Library/Logs/agentboard2/runner.log");
    rmSync(log);
    symlinkSync(join(w.world, "nowhere"), log);
  }, error: "/runner.log is a symlink", launchctl: [], copied: true },
  { name: "the old job is still loaded", spoil: (w) => w.edit("launchctl", "bootout) rm", "bootout) : rm"), error: "is still loaded 10 s after bootout", launchctl: OUT, copied: true },
  { name: "the new job is loaded but does not run", spoil: (w) => w.edit("launchctl", "pid = 42", "state = waiting"), error: "is loaded but not running", launchctl: IN },
])("install.sh stops when $name, before it changes anything", ({ spoil, error, launchctl, copied }) => {
  const w = makeWorld();
  expect(w.run("install.sh", ["--server", "https://factory.example"]).status).toBe(0);
  spoil(w);
  const before = files(w.world);
  const r = w.run("install.sh", []);
  expect(r.status).toBe(1);
  expect(r.stderr).toMatch(error);
  expect(r.launchctl).toEqual(launchctl);
  expect(temporary(w.world)).toEqual([]);
  const left = changed(before, files(w.world));
  expect(copied ? left.filter((f) => !f.startsWith("home/agent-board-2.new/")) : left).toEqual([]);
}, 20_000);

test("while the old job is loaded, its copy and its service file stay; the next run clears the new copy left beside them and installs", () => {
  const w = makeWorld();
  expect(w.run("install.sh", ["--server", "https://factory.example"]).status).toBe(0);
  const installed = files(w.world);
  const template = join(w.checkout, "runner/launchd/runner.plist");
  writeFileSync(template, `${readFileSync(template, "utf8")}<!-- changed -->\n`);
  w.git("commit", "-q", "-am", "second");

  w.edit("launchctl", "bootout) rm", "bootout) : rm");
  const before = files(w.world);
  const stuck = w.run("install.sh", []);
  expect(stuck.status).toBe(1);
  const left = changed(before, files(w.world));
  expect(left).toContain("home/agent-board-2.new/.commit");
  expect(left.filter((f) => !f.startsWith("home/agent-board-2.new/"))).toEqual([]);

  w.edit("launchctl", "bootout) : rm", "bootout) rm");
  const r = w.run("install.sh", []);
  expect([r.status, r.stderr]).toEqual([0, ""]);
  expect(changed(installed, files(w.world))).toEqual(
    ["home/agent-board-2/.commit", "home/agent-board-2/runner/launchd/runner.plist", "Library/LaunchDaemons/com.agentboard2.runner.plist"].sort());
  expect(existsSync(join(w.world, "home/agent-board-2.new"))).toBe(false);
  expect(temporary(w.world)).toEqual([]);
}, 20_000);
