// addedBytes: the bytes one file's change adds, for the build's size limit.
// addedSizes: the same for every file of a tree the session changed.

import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { tempDir } from "../core/test/temp.ts";
import { addedBytes } from "./added.ts";
import { addedSizes, manifest } from "./job.ts";

const b = (s: string) => Buffer.from(s, "latin1");
const added = (old: string, now: string) => addedBytes(b(old), b(now));

describe("addedBytes", () => {
  test("a line appended counts it with its newline", () => {
    expect(added("a\nb\n", "a\nb\nccc\n")).toBe(4);
  });

  test("a line changed counts the new line whole", () => {
    expect(added("one\ntwo\nthree\n", "one\nTWO!\nthree\n")).toBe(5);
  });

  test("lines removed count nothing", () => {
    expect(added("one\ntwo\nthree\n", "two\n")).toBe(0);
  });

  test("lines moved count nothing", () => {
    expect(added("one\ntwo\nthree\n", "three\none\ntwo\n")).toBe(0);
  });

  test("a line the file held once, added twice more, counts twice", () => {
    expect(added("x\nyy\n", "yy\nx\nyy\nyy\n")).toBe(6);
  });

  test("a last line without a newline is not the same line with one", () => {
    expect(added("a\nb", "a\nb\n")).toBe(2);
    expect(added("a\nb\n", "a\nb\nc")).toBe(1);
    expect(added("a\nb", "a\nb")).toBe(0);
  });

  test("\\r\\n is not \\n", () => {
    expect(added("a\nb\n", "a\r\nb\r\n")).toBe(6);
  });

  test("a NUL byte before counts the whole file", () => {
    expect(added("a\0\nb\n", "a\0\nb\nc\n")).toBe(7);
    expect(added("a\0\nb\n", "b\n")).toBe(2);
  });

  test("a NUL byte after counts the whole file", () => {
    expect(added("a\nb\n", "a\nb\n\0")).toBe(5);
  });

  test("nothing before counts the whole file", () => {
    expect(added("", "a\nbb\nccc")).toBe(8);
  });

  test("nothing after counts nothing", () => {
    expect(added("a\nb\n", "")).toBe(0);
  });

  test("works on bytes, not decoded text", () => {
    const old = Buffer.from([0xff, 0x0a, 0xc3, 0x0a]);
    expect(addedBytes(old, Buffer.from([0xc3, 0x0a, 0xff, 0x0a, 0xfe, 0x0a]))).toBe(2);
  });

  test("bytes that decode to the same replacement character are not the same line", () => {
    expect(addedBytes(Buffer.from([0xff, 0x0a]), Buffer.from([0xfe, 0x0a]))).toBe(2);
  });

  // Holding each line of the session's file would take far more than 256 MB.
  test.each([["1-byte", "\n"], ["2-byte", "a\n"]])("60 MB of %s lines counts within a 256 MB heap", (_, line) => {
    const mb = 60 << 20;
    const program = `
      import { addedBytes } from ${JSON.stringify(new URL("./added.ts", import.meta.url).href)};
      const [line, mb] = [process.argv[1], Number(process.argv[2])];
      process.stdout.write(String(addedBytes(Buffer.from(line), Buffer.from(line.repeat(mb / line.length)))));
    `;
    const out = execFileSync(process.execPath, ["--max-old-space-size=256", "--no-warnings", "--input-type=module", "-e", program, line, String(mb)], { encoding: "utf8" });
    expect(Number(out)).toBe(mb - line.length);
  }, 120_000);
});

describe("addedSizes", () => {
  const all = () => true;
  // `root` as the repository held it and `out` as the session left it, each with its manifest.
  async function trees(before: Record<string, string>, change: (out: string) => void, executable: string[] = []) {
    const dir = tempDir("added-sizes-");
    const [root, out] = [join(dir, "root"), join(dir, "out")];
    for (const [rel, text] of Object.entries(before)) {
      mkdirSync(join(root, rel, ".."), { recursive: true });
      writeFileSync(join(root, rel), text, { mode: executable.includes(rel) ? 0o755 : 0o644 });
    }
    cpSync(root, out, { recursive: true });
    change(out);
    return { root, out, before: await manifest(root, all), now: await manifest(out, all) };
  }

  test("a change of mode alone counts nothing", async () => {
    const t = await trees({ "run.sh": "echo\n" }, (out) => chmodSync(join(out, "run.sh"), 0o755));
    expect(await addedSizes(t.root, t.before, t.out, t.now, 100)).toEqual(new Map([["run.sh", 0]]));
  });

  test("an edit of an executable file counts its new lines", async () => {
    const t = await trees({ "run.sh": "echo a\n" }, (out) => writeFileSync(join(out, "run.sh"), "echo a\necho b\n"), ["run.sh"]);
    expect([t.before.get("run.sh")!.id, t.now.get("run.sh")!.id].map((id) => id.split(":")[0])).toEqual(["exec", "exec"]);
    expect(await addedSizes(t.root, t.before, t.out, t.now, 100)).toEqual(new Map([["run.sh", 7]]));
  });

  test("a file grown by more than max_bytes is not counted here, one grown by exactly that is", async () => {
    const t = await trees({ "big.txt": "a\n", "ok.txt": "a\n" }, (out) => {
      writeFileSync(join(out, "big.txt"), "a\n0123456789\n");
      writeFileSync(join(out, "ok.txt"), "a\n012345678\n");
    });
    expect(await addedSizes(t.root, t.before, t.out, t.now, 10)).toEqual(new Map([["ok.txt", 10]]));
  });

  test("a path the manifest names and the tree lacks rejects: a read error is never 0", async () => {
    const t = await trees({ "a.txt": "a\n" }, (out) => writeFileSync(join(out, "a.txt"), "b\n"));
    rmSync(join(t.root, "a.txt"));
    await expect(addedSizes(t.root, t.before, t.out, t.now, 100)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
