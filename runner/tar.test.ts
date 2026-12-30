// tar.ts unpacks, on the host, archives a model session produced in the
// guest. These tests build archives byte by byte, independent of packTar,
// so a weakened guard in the reader cannot hide behind the writer.

import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { cpuMs } from "../core/test/load.ts";
import { listTree, MAX_DATA, packTar, PATH_MAX, unpackTar, writeTree, type TarEntry } from "./tar.ts";

// Reversed, so the order listTree returns is its own sort's: some
// filesystems list a directory sorted already.
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, readdir: async (p: string) => (await fs.readdir(p)).reverse() };
});

interface Header {
  name?: string;
  prefix?: string;
  mode?: string;
  size?: string | number;
  type?: string;
  linkname?: string;
  sum?: string; // the checksum field as written; computed when absent
}

const cksum = (h: Buffer): number => h.reduce((s, b, i) => s + (i >= 148 && i < 156 ? 0x20 : b), 0);

function header(f: Header): Buffer {
  const h = Buffer.alloc(512);
  h.write(f.name ?? "", 0, 100, "utf8");
  h.write(f.mode ?? "0000644\0", 100, "latin1");
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(typeof f.size === "string" ? f.size : `${(f.size ?? 0).toString(8).padStart(11, "0")}\0`, 124, "latin1");
  h.write("00000000000\0", 136);
  h.write(f.type ?? "0", 156, "latin1");
  h.write(f.linkname ?? "", 157, 100, "utf8");
  h.write("ustar\x0000", 257, "latin1");
  h.write(f.prefix ?? "", 345, 155, "utf8");
  h.write(f.sum ?? `${cksum(h).toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return h;
}

const pad = (d: Buffer): Buffer => Buffer.concat([d, Buffer.alloc((512 - (d.length % 512)) % 512)]);
const file = (name: string, data: string | Buffer, f: Header = {}): Buffer => {
  const d = Buffer.from(data);
  return Buffer.concat([header({ name, size: d.length, ...f }), pad(d)]);
};
const dir = (name: string, f: Header = {}): Buffer => header({ name, type: "5", mode: "0000755\0", ...f });
const sym = (name: string, linkname: string): Buffer => header({ name, type: "2", mode: "0000777\0", linkname });
const hard = (name: string, linkname: string): Buffer => header({ name, type: "1", linkname });
const long = (type: "L" | "K", value: string): Buffer => file("././@LongLink", `${value}\0`, { type });
const tar = (...parts: Buffer[]): Buffer => Buffer.concat([...parts, Buffer.alloc(1024)]);

describe("unpackTar keeps every path inside the tree", () => {
  const unsafe = [
    "/etc/passwd", "/", "..", "../x", "./../x", "././../x", ".//etc", ".//../x",
    "a/..", "a/../x", "a/../../x", "a/b/../../../x", "a/b/..", "../", "a/../",
  ];
  const kinds: [string, (p: string) => Buffer[]][] = [
    ["a file", (p) => [file(p, "x")]],
    ["a directory", (p) => [dir(p)]],
    ["a symlink", (p) => [sym(p, "t")]],
    ["a hard link", (p) => [file("t", "x"), hard(p, "t")]],
    ["a long-name record", (p) => [long("L", p), file("placeholder", "x")]],
  ];
  for (const [kind, make] of kinds) {
    test.each(unsafe)(`${kind} named %j is refused`, (p) => {
      expect(() => unpackTar(tar(...make(p)))).toThrow(/unsafe path/);
    });
  }

  test("an empty name is refused", () => {
    expect(() => unpackTar(tar(file("", "x")))).toThrow(/unsafe path/);
  });

  test.each([
    ["..", "x"], ["/etc", "x"], ["a", "../x"], ["a/..", "x"], ["a", ".."], ["/", "x"], ["a/b", "../../x"],
  ])("a name split as prefix %j and name %j is refused", (prefix, name) => {
    expect(() => unpackTar(tar(file(name, "x", { prefix })))).toThrow(/unsafe path/);
  });

  test("an escape past a hundred bytes, in a long-name record, is refused", () => {
    expect(() => unpackTar(tar(long("L", `${"d/".repeat(60)}../../${"x".repeat(80)}`), file("p", "x")))).toThrow(/unsafe path/);
  });

  test("names that only look like escapes are kept, normalised", () => {
    const got = unpackTar(tar(dir("..a/"), file("a..", "1"), file("...", "2"), file("./a/.../b", "3"), file("..b/c", "4", { prefix: "a" })));
    expect(got.map((e) => e.path)).toEqual(["..a", "a..", "...", "a/.../b", "a/..b/c"]);
  });
});

describe("unpackTar refuses a malformed archive", () => {
  test.each([0, 99, 100, 147, 156, 257, 345, 499, 511])("a byte changed at offset %i breaks the checksum", (at) => {
    const buf = tar(file("a", "x"));
    buf[at] = buf[at]! ^ 0x01;
    expect(() => unpackTar(buf)).toThrow(/checksum/);
  });

  test("a checksum of seven digits and a NUL, as star writes it, is read whole", () => {
    const h = header({ name: "a", size: 1 });
    h.write(`${cksum(h).toString(8).padStart(7, "0")}\0`, 148, "latin1");
    expect(unpackTar(tar(h, pad(Buffer.from("x"))))[0]?.data).toEqual(Buffer.from("x"));
  });

  test("a checksum field that is not a number is refused", () => {
    expect(() => unpackTar(tar(file("a", "x", { sum: "zzzzzz\0 " })))).toThrow(/checksum/);
  });

  test("a size that claims less than the data that follows desynchronises into a refused header", () => {
    const h = header({ name: "a", size: 1 });
    expect(() => unpackTar(tar(h, Buffer.alloc(1024, 0x41)))).toThrow(/checksum/);
  });

  test.each(["x", "g"])("a pax %j header is refused", (type) => {
    expect(() => unpackTar(tar(file("PaxHeaders/a", "17 path=../evil\n", { type }), file("a", "x")))).toThrow(/pax headers/);
  });

  test.each([["7", "a contiguous file"], ["S", "a sparse file"], ["V", "a volume label"]])(
    "type %j (%s) is refused",
    (type) => {
      expect(() => unpackTar(tar(header({ name: "dev", type })))).toThrow(/unsupported entry type/);
    },
  );

  test.each([
    ["names nothing", [hard("b", "a")]],
    ["names an entry that comes later", [hard("b", "a"), file("a", "x")]],
    ["names itself", [hard("b", "b")]],
    ["names a directory", [dir("a"), hard("b", "a")]],
    ["names a symlink", [sym("a", "/etc/passwd"), hard("b", "a")]],
    ["names a hard link (GNU tar names the first copy)", [file("a", "x"), hard("b", "a"), hard("c", "b")]],
  ])("a hard link that %s is refused", (_, parts) => {
    expect(() => unpackTar(tar(...parts))).toThrow(/not in the archive/);
  });

  // Targets are cleaned as names are, so these are refused as paths.
  test.each(["../a", "/a", "./../a", "./"])("a hard link to %j is refused as an unsafe path", (target) => {
    expect(() => unpackTar(tar(file("a", "x"), hard("b", target)))).toThrow(/unsafe path/);
  });
});

describe("unpackTar reads the fields it should", () => {
  test("a name and a link target of exactly a hundred bytes fill their fields", () => {
    const name = "n".repeat(100);
    const target = "t".repeat(100);
    expect(unpackTar(tar(sym(name, target)))).toEqual([{ path: name, type: "link", mode: 0o777, linkname: target }]);
  });

  test("a name split at a prefix of 155 bytes is joined", () => {
    const prefix = `${"p".repeat(77)}/${"q".repeat(77)}`;
    expect(unpackTar(tar(file("f", "x", { prefix })))[0]?.path).toBe(`${prefix}/f`);
  });

  test("an old-style NUL type flag is a regular file", () => {
    expect(unpackTar(tar(file("a", "x", { type: "\0" })))).toEqual([{ path: "a", type: "file", mode: 0o644, data: Buffer.from("x") }]);
  });

  test("data of every size lands whole and the next header is found", () => {
    const sizes = [0, 1, 511, 512, 513, 1024, 1025];
    const parts = sizes.map((n) => file(`f${n}`, Buffer.alloc(n, n % 251)));
    const got = unpackTar(tar(...parts, file("last", "end")));
    expect(got.map((e) => e.data?.length)).toEqual([...sizes, 3]);
    for (const [i, n] of sizes.entries()) expect(got[i]?.data).toEqual(Buffer.alloc(n, n % 251));
  });

  test("octal fields with spaces, or with no terminator, are read the way tar writes them", () => {
    const got = unpackTar(tar(file("a", "x", { mode: "   755 \0" }), file("b", "y", { mode: "00000644" }), file("c", "z", { size: "000000000001" })));
    expect(got.map((e) => [e.mode, e.data?.toString()])).toEqual([[0o755, "x"], [0o644, "y"], [0o644, "z"]]);
  });

  test("a long name or link applies to the next entry only", () => {
    const n = "n".repeat(120);
    const t = "t".repeat(120);
    const got = unpackTar(tar(long("L", n), long("K", t), sym("x", ""), sym("short", "own"), file("plain", "p")));
    expect(got).toEqual([
      { path: n, type: "link", mode: 0o777, linkname: t },
      { path: "short", type: "link", mode: 0o777, linkname: "own" },
      { path: "plain", type: "file", mode: 0o644, data: Buffer.from("p") },
    ]);
  });

  test("a long link before the skipped root does not leak to the next entry", () => {
    expect(unpackTar(tar(long("K", "/etc/passwd"), dir("./"), sym("l", "own")))).toEqual([{ path: "l", type: "link", mode: 0o777, linkname: "own" }]);
  });

  test("a root named by a long-name record is skipped", () => {
    expect(unpackTar(tar(long("L", "./"), dir("placeholder"), file("./a", "x"))).map((e) => e.path)).toEqual(["a"]);
  });

  test("duplicates are all returned, and a hard link copies the latest", () => {
    const got = unpackTar(tar(file("a", "old"), file("a", "new"), hard("b", "a")));
    expect(got.map((e) => `${e.path}=${e.data?.toString()}`)).toEqual(["a=old", "a=new", "b=new"]);
  });

  test("reading stops at the two end blocks, and nothing after them is read", () => {
    const after = file("b", "y", { sum: "zzzzzz\0 " });
    expect(unpackTar(Buffer.concat([file("a", "x"), Buffer.alloc(1024), after])).map((e) => e.path)).toEqual(["a"]);
  });

  test("a hard link to ./a, as GNU tar writes one for a tree archived as `.`, is the file a", () => {
    expect(unpackTar(tar(dir("./"), file("./a", "shared"), hard("./b", "./a")))).toEqual([
      { path: "a", type: "file", mode: 0o644, data: Buffer.from("shared") },
      { path: "b", type: "file", mode: 0o644, data: Buffer.from("shared") },
    ]);
  });

  test.each([["3", "a character device"], ["4", "a block device"], ["6", "a FIFO"]])("type %j (%s) is skipped, as copyTree skips it", (type) => {
    const got = unpackTar(tar(long("L", "n".repeat(120)), header({ name: "placeholder", type }), long("K", "t".repeat(120)), header({ name: "dev", type }), file("a", "x")));
    expect(got).toEqual([{ path: "a", type: "file", mode: 0o644, data: Buffer.from("x") }]);
  });

  test("a skipped FIFO still has its path checked", () => {
    expect(() => unpackTar(tar(header({ name: "../fifo", type: "6" })))).toThrow(/unsafe path/);
  });
});

describe("unpackTar refuses an archive that is not whole", () => {
  test.each([
    ["negative", "-1000\0"], ["negative after spaces", "   -1\0"], ["empty", "\0".repeat(12)], ["blank", " ".repeat(11) + "\0"],
    ["not octal", "00000000008\0"], ["octal then junk", "0000000001x\0"], ["a sign", "+0000000001\0"], ["base-256", "\x80" + "\0".repeat(10) + "\x01"],
    ["junk after the terminator", "1\0zzzzzzzzz\0"], ["a space inside", "00000 00001\0"],
  ])("a size that is %s is refused", (_, size) => {
    expect(() => unpackTar(tar(header({ name: "a", size }), Buffer.alloc(512)))).toThrow(/size field is not octal/);
  });

  test.each([["mode", { mode: "-0000644" }], ["empty mode", { mode: "\0".repeat(8) }], ["checksum", { sum: "-1\0     " }]])("a %s that is not octal is refused", (_, f) => {
    expect(() => unpackTar(tar(header({ name: "a", ...f })))).toThrow(/field is not octal/);
  });

  test("a 1,000-byte file cut to 600 bytes is refused, never returned short", () => {
    const whole = file("a", Buffer.alloc(1000, 0x61));
    expect(() => unpackTar(whole.subarray(0, 512 + 600))).toThrow(/runs past the end/);
  });

  test("data that is whole but whose padding is cut is refused", () => {
    expect(() => unpackTar(file("a", "x").subarray(0, 513))).toThrow(/runs past the end/);
  });

  test("a size larger than the archive is refused", () => {
    expect(() => unpackTar(tar(header({ name: "a", size: "77777777777\0" })))).toThrow(/runs past the end/);
  });

  test("data that ends exactly at the archive's end is whole, but the archive has no end blocks", () => {
    expect(() => unpackTar(file("a", Buffer.alloc(1024, 1)))).toThrow(/does not end in two zero blocks/);
  });

  test("data that runs one block into where the end blocks should be is refused", () => {
    expect(() => unpackTar(Buffer.concat([header({ name: "a", size: 1025 }), Buffer.alloc(1024, 1), Buffer.alloc(1024)]))).toThrow(/runs past the end|does not end/);
  });

  test("data that eats both end blocks leaves an archive with no end", () => {
    expect(() => unpackTar(tar(header({ name: "a", size: 1024 })))).toThrow(/does not end in two zero blocks/);
  });

  test.each([
    ["no end blocks", (b: Buffer) => b.subarray(0, b.length - 1024)],
    ["one end block", (b: Buffer) => b.subarray(0, b.length - 512)],
    ["one byte short", (b: Buffer) => b.subarray(0, b.length - 1)],
    ["an empty buffer", () => Buffer.alloc(0)],
    ["a lone zero block before another header", (b: Buffer) => Buffer.concat([b.subarray(0, 1024), Buffer.alloc(512), file("b", "y"), Buffer.alloc(1024)])],
    ["a lone zero block and then a short block", (b: Buffer) => Buffer.concat([b.subarray(0, 1536), Buffer.alloc(511)])],
  ])("an archive with %s is refused", (_, cut) => {
    expect(() => unpackTar(cut(tar(file("a", "x"))))).toThrow(/does not end in two zero blocks/);
  });

  test("an archive that is only its two end blocks is empty", () => {
    expect(unpackTar(Buffer.alloc(1024))).toEqual([]);
  });

  test("a header repeated without end is refused in one pass", async () => {
    const h = header({ name: "a" });
    const archive = Buffer.concat(Array.from({ length: 20_000 }, () => h));
    expect(await cpuMs(() => expect(() => unpackTar(archive)).toThrow(/does not end/))).toBeLessThan(5_000);
  });
});

describe("unpackTar bounds what an archive can make it hold", () => {
  test.each([["L", "name"], ["K", "link target"]] as const)("an %s record of PATH_MAX bytes is read, and one byte more is refused", (type, _) => {
    expect(PATH_MAX).toBe(4096); // Linux's
    const at = "a/".repeat(2047) + "b"; // 4095 bytes, and the NUL
    const entry = type === "L" ? sym("x", "t") : sym("x", "");
    const got = unpackTar(tar(long(type, at), entry))[0]!;
    expect(type === "L" ? got.path : got.linkname).toBe(at);
    expect(() => unpackTar(tar(long(type, `${at}c`), entry))).toThrow(/longer than PATH_MAX/);
  });

  test("hard links may unpack to MAX_DATA bytes in all, and not one link more", () => {
    expect(MAX_DATA).toBe(1 << 28); // the archive's own bound, MAX_ARCHIVE
    const n = 256;
    const big = file("a", Buffer.alloc(1 << 20));
    const links = (k: number) => Array.from({ length: k }, (_, i) => hard(`l${i}`, "a"));
    expect(unpackTar(tar(big, ...links(n - 1)))).toHaveLength(n);
    expect(() => unpackTar(tar(big, ...links(n)))).toThrow(/more than MAX_DATA/);
  });

  test("a hard link keeps the data of the file it names, not a copy", () => {
    const [a, b] = unpackTar(tar(file("a", "x"), hard("b", "a")));
    expect(b!.data).toBe(a!.data);
  });

  test("every field at its full width, with no terminator, is read whole", () => {
    const name = "n".repeat(100);
    const prefix = "p".repeat(155);
    const target = "t".repeat(100);
    const h = header({ name, prefix, mode: "00000777", type: "2", linkname: target });
    h.write(`${cksum(h).toString(8).padStart(7, "0")} `, 148, "latin1");
    expect(unpackTar(tar(h))).toEqual([{ path: `${prefix}/${name}`, type: "link", mode: 0o777, linkname: target }]);
  });

  test("a hundred thousand entries unpack in one pass", async () => {
    const n = 100_000;
    const parts = Array.from({ length: n }, (_, i) => header({ name: `f${i}` }));
    const archive = tar(...parts);
    let entries: TarEntry[] = [];
    expect(await cpuMs(() => void (entries = unpackTar(archive)))).toBeLessThan(10_000);
    expect(entries).toHaveLength(n);
  }, 30_000); // building the archive is most of the time, and slow under a loaded machine
});

describe("unpackTar reads what GNU tar writes", () => {
  const made: string[] = [];
  afterEach(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  // The guest's command shape: copyOut archives a tree as `.`.
  function archive(build: (root: string) => void): Buffer {
    const root = mkdtempSync(join(tmpdir(), "tar-test-"));
    made.push(root);
    build(root);
    return execFileSync("tar", ["-cf", "-", "-C", root, "."], { maxBuffer: 1 << 24 });
  }

  test("a hard link in the tree is the file it links", () => {
    const got = unpackTar(archive((root) => {
      writeFileSync(join(root, "a"), "shared");
      execFileSync("ln", [join(root, "a"), join(root, "b")]);
    }));
    expect(got.map((e) => [e.path, e.data?.toString()]).sort()).toEqual([["a", "shared"], ["b", "shared"]]);
  });

  test("a FIFO in the tree is skipped", () => {
    const got = unpackTar(archive((root) => {
      writeFileSync(join(root, "a"), "x");
      execFileSync("mkfifo", [join(root, "fifo")]);
    }));
    expect(got.map((e) => e.path)).toEqual(["a"]);
  });
});

describe("writeTree on hostile entries", () => {
  const made: string[] = [];
  afterEach(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  // A destination and, beside it, a directory standing for everything
  // outside the tree: a test fails if anything appears there.
  function dirs(): { dest: string; outside: string } {
    const base = mkdtempSync(join(tmpdir(), "tar-test-"));
    made.push(base);
    const dest = join(base, "dest");
    const outside = join(base, "outside");
    mkdirSync(dest);
    mkdirSync(outside);
    return { dest, outside };
  }
  const f = (path: string, data = "x", mode = 0o644): TarEntry => ({ path, type: "file", mode, data: Buffer.from(data) });
  const d = (path: string): TarEntry => ({ path, type: "dir", mode: 0o755 });
  const l = (path: string, linkname: string): TarEntry => ({ path, type: "link", mode: 0o777, linkname });

  test.each([
    ["a file", f("out/planted")],
    ["a directory", d("out/planted")],
    ["a symlink", l("out/planted", "/etc/passwd")],
    ["a nested file", f("out/sub/planted")],
  ])("%s beneath a symlink to outside the tree is refused", async (_, entry) => {
    const { dest, outside } = dirs();
    await expect(writeTree([l("out", outside), entry], dest, () => true)).rejects.toThrow(/non-directory/);
    expect(readdirSync(outside)).toEqual([]);
  });

  test("an archive whose symlink escapes cannot carry a later file through it", async () => {
    const { dest, outside } = dirs();
    const entries = unpackTar(tar(sym("out", outside), file("out/planted", "x")));
    await expect(writeTree(entries, dest, () => true)).rejects.toThrow(/non-directory/);
    expect(readdirSync(outside)).toEqual([]);
  });

  test("a symlink cannot replace an earlier directory", async () => {
    const { dest, outside } = dirs();
    await expect(writeTree([d("a"), l("a", outside), f("a/planted")], dest, () => true)).rejects.toThrow(/EEXIST/);
    expect(lstatSync(join(dest, "a")).isDirectory()).toBe(true);
    expect(readdirSync(outside)).toEqual([]);
  });

  test("a directory cannot replace an earlier symlink", async () => {
    const { dest, outside } = dirs();
    await expect(writeTree([l("a", outside), d("a")], dest, () => true)).rejects.toThrow(/non-directory/);
    expect(readlinkSync(join(dest, "a"))).toBe(outside);
  });

  test("a duplicate file is refused and the first one kept", async () => {
    const { dest } = dirs();
    await expect(writeTree([f("a", "first one"), f("a", "2nd")], dest, () => true)).rejects.toThrow(/EEXIST/);
    expect(readFileSync(join(dest, "a"), "utf8")).toBe("first one");
  });

  test("a file is not written through a symlink of the same name", async () => {
    const { dest, outside } = dirs();
    await expect(writeTree([l("a", join(outside, "target")), f("a")], dest, () => true)).rejects.toThrow(/EEXIST/);
    expect(readdirSync(outside)).toEqual([]);
  });

  test("a symlink is not created over an existing file", async () => {
    const { dest, outside } = dirs();
    await expect(writeTree([f("a", "kept"), l("a", outside)], dest, () => true)).rejects.toThrow(/EEXIST/);
    expect(readFileSync(join(dest, "a"), "utf8")).toBe("kept");
  });

  test("a file's mode is 0o755 or 0o644 by any execute bit, never setuid", async () => {
    const { dest } = dirs();
    const modes = { suid: 0o6777, plain: 0o6666, other: 0o001, group: 0o010, owner: 0o100, none: 0o7666 };
    await writeTree(Object.entries(modes).map(([p, m]) => f(p, "x", m)), dest, () => true);
    // The umask may clear group and other bits, never the owner's execute bit.
    const got = Object.fromEntries(Object.keys(modes).map((p) => [p, lstatSync(join(dest, p)).mode]));
    expect(Object.fromEntries(Object.entries(got).map(([p, m]) => [p, (m & 0o100) !== 0]))).toEqual({
      suid: true, plain: false, other: true, group: true, owner: true, none: false,
    });
    expect(Object.values(got).map((m) => m & 0o7000)).toEqual(Object.keys(modes).map(() => 0));
  });

  test("an entry keep refuses is not written, and the rest are", async () => {
    const { dest } = dirs();
    await writeTree([f("secret"), d("skip"), l("lnk", "x"), f("kept")], dest, (p) => p === "kept");
    expect(readdirSync(dest)).toEqual(["kept"]);
  });

  test("a destination root that is itself a symlink is the caller's, and is written into", async () => {
    const { dest, outside } = dirs();
    const root = join(dest, "via-link");
    symlinkSync(outside, root);
    await writeTree([f("top"), d("sub"), f("sub/nested")], root, () => true);
    expect(readdirSync(outside).sort()).toEqual(["sub", "top"]);
    expect(readFileSync(join(outside, "sub", "nested"), "utf8")).toBe("x");
  });
});

describe("listTree", () => {
  const made: string[] = [];
  afterEach(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test("entries come out sorted, whatever order the directory holds them in", async () => {
    const root = mkdtempSync(join(tmpdir(), "tar-test-"));
    made.push(root);
    const names = ["m", "b", "z", "a", "q", "c", "y", "d", "x", "e"];
    for (const n of names) writeFileSync(join(root, n), n);
    expect((await listTree(root, () => true)).map((e) => e.path)).toEqual([...names].sort());
  });
});

describe("packTar writes headers GNU tar reads", () => {
  // Field by field, read back without unpackTar.
  const field = (h: Buffer, at: number, len: number): string => h.toString("latin1", at, at + len);
  const headersOf = (buf: Buffer): Buffer[] => {
    const out: Buffer[] = [];
    for (let at = 0; at + 512 <= buf.length; ) {
      const h = buf.subarray(at, at + 512);
      if (h.every((b) => b === 0)) break;
      out.push(h);
      at += 512 + Math.ceil(parseInt(field(h, 124, 12), 8) / 512) * 512;
    }
    return out;
  };

  test("a file's header, field by field", () => {
    const buf = packTar([{ path: "a", type: "file", mode: 0o104755, data: Buffer.from("x") }]);
    expect(buf.length).toBe(512 * 4);
    const h = buf.subarray(0, 512);
    expect(field(h, 0, 100)).toBe("a".padEnd(100, "\0"));
    expect(field(h, 100, 8)).toBe("0004755\0");
    expect(field(h, 108, 8)).toBe("0000000\0");
    expect(field(h, 116, 8)).toBe("0000000\0");
    expect(field(h, 124, 12)).toBe("00000000001\0");
    expect(field(h, 136, 12)).toBe("00000000000\0");
    expect(field(h, 148, 8)).toBe(`${cksum(h).toString(8).padStart(6, "0")}\0 `);
    expect(field(h, 156, 1)).toBe("0");
    expect(field(h, 157, 100)).toBe("\0".repeat(100));
    expect(field(h, 257, 8)).toBe("ustar\x0000");
    expect(field(h, 345, 155)).toBe("\0".repeat(155));
    expect(buf.subarray(512, 513).toString()).toBe("x");
    expect(buf.subarray(513).every((b) => b === 0)).toBe(true);
  });

  test("data is padded to whole blocks, and the archive ends in two zero blocks", () => {
    const sizes = { 0: 0, 1: 1, 512: 1, 513: 2 };
    for (const [n, blocks] of Object.entries(sizes)) {
      const buf = packTar([{ path: "a", type: "file", mode: 0o644, data: Buffer.alloc(Number(n), 1) }]);
      expect(buf.length).toBe(512 * (1 + blocks + 2));
      expect(buf.subarray(buf.length - 1024).every((b) => b === 0)).toBe(true);
    }
  });

  test("directories and symlinks carry no size", () => {
    const [d, l] = headersOf(packTar([{ path: "d", type: "dir", mode: 0o40755 }, { path: "l", type: "link", mode: 0o120777, linkname: "d" }]));
    expect([field(d!, 156, 1), field(d!, 124, 12), field(d!, 100, 8)]).toEqual(["5", "00000000000\0", "0000755\0"]);
    expect([field(l!, 156, 1), field(l!, 124, 12), field(l!, 157, 2)]).toEqual(["2", "00000000000\0", "d\0"]);
  });

  test.each([
    ["a name of exactly 100 bytes", "n".repeat(100), ["0"]],
    ["a name of 100 bytes in two-byte characters", "é".repeat(50), ["0"]],
    ["a name of 101 bytes in two-byte characters", `a${"é".repeat(50)}`, ["L", "0"]],
    ["a name of 101 bytes, split at a slash", `${"p".repeat(50)}/${"n".repeat(50)}`, ["0"]],
    ["a prefix of exactly 155 bytes", `${"p".repeat(155)}/n`, ["0"]],
    ["a prefix of 156 bytes", `${"p".repeat(156)}/n`, ["L", "0"]],
    ["a final component of 101 bytes", `p/${"n".repeat(101)}`, ["L", "0"]],
    ["a final component of exactly 100 bytes", `p/${"n".repeat(100)}`, ["0"]],
  ])("%s takes the right records", (_, path, types) => {
    const hs = headersOf(packTar([{ path, type: "file", mode: 0o644, data: Buffer.from("x") }]));
    expect(hs.map((h) => field(h, 156, 1))).toEqual(types);
    const last = hs.at(-1)!;
    if (types.length === 1) {
      const prefix = last.toString("utf8", 345, 500).replace(/\0+$/, "");
      const name = last.toString("utf8", 0, 100).replace(/\0+$/, "");
      expect(prefix === "" ? name : `${prefix}/${name}`).toBe(path);
    }
  });

  test("a long name travels in an L record under a placeholder name", () => {
    const path = `p/${"n".repeat(101)}`;
    const buf = packTar([{ path, type: "file", mode: 0o644, data: Buffer.from("x") }]);
    const [rec, h] = headersOf(buf);
    expect(field(rec!, 0, 14)).toBe("././@LongLink\0");
    expect(field(rec!, 124, 12)).toBe(`${(Buffer.byteLength(path) + 1).toString(8).padStart(11, "0")}\0`);
    expect(buf.toString("utf8", 512, 512 + Buffer.byteLength(path) + 1)).toBe(`${path}\0`);
    expect(field(h!, 0, 14)).toBe("././@LongLink\0");
  });

  test.each([
    [100, ["2"]],
    [101, ["K", "2"]],
  ])("a link target of %i bytes takes the right records", (n, types) => {
    const linkname = "t".repeat(n);
    const hs = headersOf(packTar([{ path: "l", type: "link", mode: 0o777, linkname }]));
    expect(hs.map((h) => field(h, 156, 1))).toEqual(types);
    expect(field(hs.at(-1)!, 157, 100)).toBe(types.length === 1 ? linkname : "\0".repeat(100));
  });
});
