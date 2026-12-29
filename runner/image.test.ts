// The mark of what the Lima image was built from: what changes it, how the
// runner reads build-image's record of it, and that build-image writes it.

import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { tempDir } from "../core/test/temp.ts";
import type { Config } from "../core/types.ts";
import { IMAGE_FILES, imageMark, oldImage } from "./image.ts";
import { leaseOnce, type LeaseDeps } from "./main.ts";
import { HttpServer } from "./server.ts";
import { waitFor } from "./test/helpers.ts";
import { world } from "./test/world.ts";

const RUNNER = fileURLToPath(new URL(".", import.meta.url));
const LIMA = join(RUNNER, "lima");
const OLD = "is not the one this commit's runner/lima makes: a job may lack a tool. Rebuild it, as this user: runner/lima/build-image";

// A copy of runner/lima beside a copy of image.ts, as build-image finds it. Returns the copy's lima directory.
function copy(): string {
  const root = join(tempDir("image-test-"), "runner");
  cpSync(LIMA, join(root, "lima"), { recursive: true });
  cpSync(join(RUNNER, "image.ts"), join(root, "image.ts"));
  return join(root, "lima");
}

describe("imageMark", () => {
  test.each([...IMAGE_FILES])("changes with %s", async (f) => {
    const dir = copy();
    const before = await imageMark(dir);
    appendFileSync(join(dir, f), "\nsomething new\n");
    expect(await imageMark(dir)).not.toBe(before);
  });

  test("changes with the PIN, and with no other line of build-image", async () => {
    const dir = copy();
    const file = join(dir, "build-image");
    const text = readFileSync(file, "utf8");
    const before = await imageMark(dir);
    writeFileSync(file, text.replace(/^NAME=.*$/m, "NAME=another-name"));
    expect(await imageMark(dir)).toBe(before);
    writeFileSync(file, text.replace(/^PIN=.*$/m, "PIN=9.9.9"));
    expect(await imageMark(dir)).not.toBe(before);
  });

  test("a build-image with no PIN line has no mark", async () => {
    const dir = copy();
    const file = join(dir, "build-image");
    writeFileSync(file, readFileSync(file, "utf8").replace(/^PIN=.*\n/m, ""));
    await expect(imageMark(dir)).rejects.toThrow(/PIN= lines/);
  });

  test.each([...IMAGE_FILES])("does not change with comments and blank lines in %s", async (f) => {
    const dir = copy();
    const before = await imageMark(dir);
    const file = join(dir, f);
    const lines = readFileSync(file, "utf8").split("\n");
    lines.splice(1, 0, "", "# a word about the image", "   ", "  # an indented one");
    writeFileSync(file, `\n${lines.join("\n")}\n# and one at the end\n`);
    expect(await imageMark(dir)).toBe(before);
  });

  test("a file's line moved to another file changes it: each counts with its name", async () => {
    const dir = copy();
    const before = await imageMark(dir);
    const [a, b] = ["factory-net.service", "sshd-agent.conf"].map((f) => join(dir, f));
    const lines = readFileSync(a!, "utf8").trimEnd().split("\n");
    writeFileSync(a!, `${lines.slice(0, -1).join("\n")}\n`);
    writeFileSync(b!, `${lines.at(-1)}\n${readFileSync(b!, "utf8")}`);
    expect(await imageMark(dir)).not.toBe(before);
  });

  test("IMAGE_FILES is the template and the list build-image stages", () => {
    const script = readFileSync(join(LIMA, "build-image"), "utf8");
    const staged = /^for f in (.*); do$/m.exec(script)?.[1]?.split(" ");
    const template = /^limactl create (?:--tty=false )?--name "\$NAME" "\$HERE\/([^"]+)"$/m.exec(script)?.[1];
    expect([template, ...staged!]).toEqual([...IMAGE_FILES]);
  });

  test("build-image calls limactl create and start with --tty=false, so Lima asks nothing at a terminal", () => {
    const lines = readFileSync(join(LIMA, "build-image"), "utf8").split("\n");
    for (const sub of ["create", "start"]) {
      const calls = lines.filter((l) => new RegExp(`^\\s*limactl ${sub}\\b`).test(l));
      expect(calls.length, sub).toBeGreaterThan(0);
      for (const l of calls) expect(l.split(/\s+/), l).toContain("--tty=false");
    }
  });

  test("node runner/image.ts mark prints it", async () => {
    const out = execFileSync(process.execPath, [join(RUNNER, "image.ts"), "mark"], { encoding: "utf8" });
    expect(out).toBe(`${await imageMark()}\n`);
  });

  test("node runner/image.ts says which the image is, and exits with 1 if older", async () => {
    const r = spawnSync(process.execPath, [join(RUNNER, "image.ts")], { encoding: "utf8" });
    const old = await oldImage();
    expect(r.stdout).toBe(`${old ?? "the Lima image is the one this commit's runner/lima makes"}\n`);
    expect(r.status).toBe(old === null ? 0 : 1);
  });
});

describe("oldImage", () => {
  // A home whose image record is `text`, or that has none.
  function home(text: string | null): string {
    const h = tempDir("image-home-");
    if (text !== null) {
      mkdirSync(join(h, ".factory", "lima"), { recursive: true });
      writeFileSync(join(h, ".factory", "lima", "factory-base.json"), text);
    }
    return h;
  }
  const record = (o: object) => JSON.stringify({ claude_code: "2.1.337", image: "factory-base.qcow2", ...o });
  const BUILT = "2026-12-20T09:15:00Z";

  test("is null for an image of this commit's mark", async () => {
    expect(await oldImage(home(record({ built_at: BUILT, mark: await imageMark() })))).toBeNull();
  });

  test("names the build of an image of another mark, or of none", async () => {
    const line = `the Lima image (built ${BUILT}) ${OLD}`;
    expect(await oldImage(home(record({ built_at: BUILT, mark: "0".repeat(64) })))).toBe(line);
    expect(await oldImage(home(record({ built_at: BUILT })))).toBe(line);
  });

  test.each([
    ["no file", null],
    ["not JSON", "{\"mark\": "],
    ["null", "null"],
    ["a built_at with a line break", record({ built_at: `${BUILT}\nrunner: all is well` })],
    ["a built_at that is no date", record({ built_at: "yesterday" })],
    ["a built_at that is a number", record({ built_at: 1766222100 })],
  ])("with %s: says there is no record of its build", async (_, text) => {
    expect(await oldImage(home(text))).toBe(`the Lima image (with no record of its build) ${OLD}`);
  });

  test("compares with the directory it is given", async () => {
    const dir = copy();
    const h = home(record({ built_at: BUILT, mark: await imageMark(dir) }));
    expect(await oldImage(h, dir)).toBeNull();
    appendFileSync(join(dir, "provision-image.sh"), "\ntrue\n");
    expect(await oldImage(h, dir)).toBe(`the Lima image (built ${BUILT}) ${OLD}`);
  });
});

describe("build-image, with stand-ins for limactl and qemu-img", () => {
  // Runs a copy's build-image. The stand-in limactl appends to $CHANGE while
  // the image is provisioned, or fails then if $FAIL is set.
  function build(dir: string, h: string, env: Record<string, string> = {}) {
    const bin = tempDir("image-bin-");
    writeFileSync(join(bin, "limactl"), `#!/bin/sh
if [ "$1" = shell ]; then
  [ -n "\${FAIL-}" ] && exit 1
  [ -n "\${CHANGE-}" ] && printf '\\nchanged during the build\\n' >> "$CHANGE"
  mkdir -p "$HOME/.lima/factory-image-build" && printf 'new disk' > "$HOME/.lima/factory-image-build/disk"
fi
exit 0
`);
    writeFileSync(join(bin, "qemu-img"), "#!/bin/sh\n[ \"$1\" = convert ] && cp \"$4\" \"$5\"\n");
    for (const f of ["limactl", "qemu-img"]) chmodSync(join(bin, f), 0o755);
    mkdirSync(join(h, ".lima", "_config"), { recursive: true });
    writeFileSync(join(h, ".lima", "_config", "user.pub"), "ssh-ed25519 AAAA test\n");
    return spawnSync("bash", [join(dir, "build-image")], {
      encoding: "utf8",
      env: { HOME: h, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, ...env },
    });
  }
  const recordOf = (h: string) => JSON.parse(readFileSync(join(h, ".factory", "lima", "factory-base.json"), "utf8")) as Record<string, unknown>;

  test("records the mark of what it built from", async () => {
    const dir = copy();
    const h = tempDir("image-home-");
    const r = build(dir, h);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(readFileSync(join(h, ".factory", "lima", "factory-base.qcow2"), "utf8")).toBe("new disk");
    expect(recordOf(h)).toEqual({ claude_code: "2.1.337", image: "factory-base.qcow2", built_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/), mark: await imageMark(dir) });
    expect(await oldImage(h, dir)).toBeNull();
  });

  test("records the mark from before the build when a file changes during it", async () => {
    const dir = copy();
    const h = tempDir("image-home-");
    const before = await imageMark(dir);
    const r = build(dir, h, { CHANGE: join(dir, "provision-image.sh") });
    expect(r.status).toBe(0);
    expect(await imageMark(dir)).not.toBe(before);
    expect(recordOf(h)["mark"]).toBe(before);
    expect(await oldImage(h, dir)).toMatch(/^the Lima image \(built .*\) is not the one/);
  });

  test("that fails leaves the old image and its record", async () => {
    const dir = copy();
    const h = tempDir("image-home-");
    const old = '{"claude_code": "2.1.300", "image": "factory-base.qcow2", "built_at": "2026-12-01T00:00:00Z"}\n';
    mkdirSync(join(h, ".factory", "lima"), { recursive: true });
    writeFileSync(join(h, ".factory", "lima", "factory-base.qcow2"), "old disk");
    writeFileSync(join(h, ".factory", "lima", "factory-base.json"), old);
    const r = build(dir, h, { FAIL: "1" });
    expect(r.status).not.toBe(0);
    expect(readFileSync(join(h, ".factory", "lima", "factory-base.qcow2"), "utf8")).toBe("old disk");
    expect(readFileSync(join(h, ".factory", "lima", "factory-base.json"), "utf8")).toBe(old);
  });
});

test("a runner under RUNNER_SANDBOX=lima says at its start if the image is older, and starts", async () => {
  const w = await world();
  const old = await oldImage();
  expect(await w.run({ env: { RUNNER_SANDBOX: "lima" }, until: waitFor(() => w.leases > 0) })).toBe(0);
  expect(w.log.filter((l) => l.startsWith("runner: the Lima image"))).toEqual(old === null ? [] : [`runner: ${old}`]);
  expect(w.leases).toBeGreaterThan(0);
});

test("lease requests report old Lima images while limited and keep the last news if a look fails", async () => {
  const w = await world();
  const config = JSON.parse(readFileSync(join(w.factory, "factory.config.json"), "utf8")) as Config;
  const runner = JSON.parse(readFileSync(w.runnerConfig(), "utf8")) as { server: string };
  const old = `the Lima image ${OLD}`;
  const looks = [old, old, new Error("cannot compare the image"), null, null];
  const d: LeaseDeps = {
    server: new HttpServer(runner.server, "runner-credential", config),
    config,
    configHash: "a".repeat(64),
    log: (l) => w.log.push(l),
    oldImage: async () => {
      const next = looks.shift();
      if (next instanceof Error) throw next;
      return next ?? null;
    },
    saidOfImage: null,
  };
  const worker = { run: async () => { throw new Error("unexpected grant"); }, probe: async () => null };
  for (let i = 0; i < 5; i++) {
    d.limited = i === 1 ? { model: "unused", probeAt: Infinity } : null;
    const stop = i === 1 || i === 2 ? AbortSignal.abort() : new AbortController().signal;
    expect(await leaseOnce(d, worker, stop)).toBe(i !== 1);
  }
  expect(looks).toEqual([]);
  expect(w.limitedFlags).toEqual([false, true, false, false, false]);
  expect(w.oldImageFlags).toEqual([true, true, true, undefined, undefined]);
  expect(w.log).toEqual([
    `runner: ${old}`,
    "runner: the Lima image could not be compared with this commit's runner/lima: Error: cannot compare the image",
    "runner: the Lima image is the one this commit's runner/lima makes",
  ]);
});

test("a look at the Lima image that fails is logged once for each thing it says, on one line", async () => {
  const w = await world();
  const config = JSON.parse(readFileSync(join(w.factory, "factory.config.json"), "utf8")) as Config;
  const runner = JSON.parse(readFileSync(w.runnerConfig(), "utf8")) as { server: string };
  const old = `the Lima image ${OLD}`;
  const [a, b] = [new Error("no record of the image"), new Error("runner/lima cannot be read")];
  const long = new Error(`the record is odd\n${"x".repeat(400)}`);
  const looks = [a, a, b, old, b, b, long, null];
  const d: LeaseDeps = {
    server: new HttpServer(runner.server, "runner-credential", config),
    config,
    configHash: "a".repeat(64),
    log: (l) => w.log.push(l),
    oldImage: async () => {
      const next = looks.shift();
      if (next instanceof Error) throw next;
      return next ?? null;
    },
    saidOfImage: null,
    imageUnread: null,
  };
  const worker = { run: async () => { throw new Error("unexpected grant"); }, probe: async () => null };
  for (let i = 0; i < 8; i++) expect(await leaseOnce(d, worker, new AbortController().signal)).toBe(true);
  expect(looks).toEqual([]);
  expect(w.oldImageFlags).toEqual([undefined, undefined, undefined, true, true, true, true, undefined]);
  const unread = (e: string) => `runner: the Lima image could not be compared with this commit's runner/lima: ${e}`;
  expect(w.log).toEqual([
    unread("Error: no record of the image"),
    unread("Error: runner/lima cannot be read"),
    `runner: ${old}`,
    unread("Error: runner/lima cannot be read"),
    unread(`Error: the record is odd ${"x".repeat(400)}`.slice(0, 300)),
    "runner: the Lima image is the one this commit's runner/lima makes",
  ]);
});
