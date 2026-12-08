// A minimal ustar reader and writer, so the Lima sandbox can move trees
// over ssh without depending on which tar the host happens to have. The
// guest has GNU tar; the host side is this file, and it keeps copyTree's
// rules exactly: a link is copied as a link, a FIFO or device is skipped,
// a write into an existing link fails, and a file's mode on the host is
// 0o755 or 0o644 by its execute bit alone — never setuid or anything else
// the archive claims.

import { constants as C } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, readlink, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Keep } from "./sandbox.ts";

export interface TarEntry {
  path: string; // relative, `/` separators, no leading `./`
  type: "file" | "dir" | "link";
  mode: number;
  data?: Buffer; // files only
  linkname?: string; // links only
}

const BLOCK = 512;

const bytes = (s: string): number => Buffer.byteLength(s, "utf8");

// The ustar name and prefix for a path, measured in UTF-8 bytes (the
// fields' unit, not string length): the whole path as the name if it fits
// in 100, else a split at the latest `/` leaving a prefix of at most 155
// and a name of at most 100. Null when no split fits.
function ustarName(path: string): { name: string; prefix: string } | null {
  if (bytes(path) <= 100) return { name: path, prefix: "" };
  for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
    const name = path.slice(i + 1);
    if (bytes(name) > 100) return null; // an earlier slash only makes it longer
    if (bytes(path.slice(0, i)) <= 155) return { name, prefix: path.slice(0, i) };
  }
  return null;
}

function block(typeflag: string, mode: number, size: number, name: string, prefix = "", linkname = ""): Buffer {
  const h = Buffer.alloc(BLOCK);
  h.write(name, 0, 100);
  h.write((mode & 0o7777).toString(8).padStart(7, "0") + "\0", 100);
  h.write("0000000\0", 108); // uid
  h.write("0000000\0", 116); // gid
  h.write(size.toString(8).padStart(11, "0") + "\0", 124);
  h.write("00000000000\0", 136); // mtime: the archive carries no times
  h.write(typeflag, 156);
  h.write(linkname, 157, 100);
  h.write("ustar\0" + "00", 257);
  h.write(prefix, 345, 155);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return h;
}

function body(data: Buffer): Buffer[] {
  const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
  return data.length === 0 ? [] : pad === 0 ? [data] : [data, Buffer.alloc(pad)];
}

// A GNU long-name ("L") or long-link ("K") record: the full value as the
// data of a pseudo-entry the next header inherits. GNU tar (the guest's),
// bsdtar and unpackTar all read it.
function longRecord(type: "L" | "K", value: string): Buffer[] {
  const data = Buffer.from(`${value}\0`, "utf8");
  return [block(type, 0, data.length, "././@LongLink"), ...body(data)];
}

// One entry's headers. Every field write above is guarded here: a name or
// link target that does not fit its field travels in a long record, never
// truncated — Buffer.write drops the bytes that do not fit, and a
// shortened name comes back out of the sandbox as an edit nobody made.
function headers(e: TarEntry): Buffer[] {
  const out: Buffer[] = [];
  const ustar = ustarName(e.path);
  if (ustar === null) out.push(...longRecord("L", e.path));
  const link = e.type === "link" ? (e.linkname ?? "") : "";
  const longLink = bytes(link) > 100;
  if (longLink) out.push(...longRecord("K", link));
  const type = e.type === "dir" ? "5" : e.type === "link" ? "2" : "0";
  const size = e.type === "file" ? (e.data?.length ?? 0) : 0;
  // Under a long name the header's own name is a placeholder the record overrides.
  out.push(block(type, e.mode, size, ustar?.name ?? "././@LongLink", ustar?.prefix ?? "", longLink ? "" : link));
  return out;
}

export function packTar(entries: readonly TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    parts.push(...headers(e));
    if (e.type === "file" && e.data !== undefined) parts.push(...body(e.data));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}

function octal(h: Buffer, at: number, len: number): number {
  const s = h.toString("latin1", at, at + len).replace(/[\0 ]+$/, "").trim();
  return s === "" ? 0 : parseInt(s, 8);
}

function text(h: Buffer, at: number, len: number): string {
  const end = h.indexOf(0, at);
  return h.toString("utf8", at, end < 0 || end > at + len ? at + len : end);
}

export function unpackTar(buf: Buffer): TarEntry[] {
  const out: TarEntry[] = [];
  const byPath = new Map<string, TarEntry>();
  let longName: string | null = null;
  let longLink: string | null = null;
  for (let at = 0; at + BLOCK <= buf.length; ) {
    const h = buf.subarray(at, at + BLOCK);
    if (h.every((b) => b === 0)) break;
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
    if (sum !== octal(h, 148, 8)) throw new Error("tar: a header's checksum does not match");
    const size = octal(h, 124, 12);
    const type = String.fromCharCode(h[156]!);
    const data = buf.subarray(at + BLOCK, at + BLOCK + size);
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (type === "L") { longName = data.toString("utf8").replace(/\0+$/, ""); continue; }
    if (type === "K") { longLink = data.toString("utf8").replace(/\0+$/, ""); continue; }
    if (type === "x" || type === "g") throw new Error("tar: pax headers are not supported");
    const prefix = text(h, 345, 155);
    const raw = longName ?? (prefix === "" ? text(h, 0, 100) : `${prefix}/${text(h, 0, 100)}`);
    longName = null;
    // An archive of `.` — copyOut's form, `tar -cf - -C <dir> .` — carries
    // a root entry named "." or "./": the tree itself, not an entry in
    // it (listTree never emits one). Skip it; clean() below rightly
    // refuses an empty path, which is what the root would reduce to.
    // Found by lima-check (Dec 7, 2026): every Lima job that finished
    // its session died here, in what the runner reports as the model
    // step, the first time unpackTar met a real tar archive.
    if (raw === "." || raw === "./") { longLink = null; continue; }
    const path = clean(raw);
    const mode = octal(h, 100, 8);
    const linkname = longLink ?? text(h, 157, 100);
    longLink = null;
    if (type === "5") out.push({ path, type: "dir", mode });
    else if (type === "2") out.push({ path, type: "link", mode, linkname });
    else if (type === "1") {
      const target = byPath.get(linkname);
      if (target?.data === undefined) throw new Error(`tar: hard link ${path} names ${linkname}, which is not in the archive`);
      out.push({ path, type: "file", mode, data: target.data });
    } else if (type === "0" || type === "\0") {
      const e: TarEntry = { path, type: "file", mode, data: Buffer.from(data) };
      out.push(e);
      byPath.set(path, e);
    } else throw new Error(`tar: unsupported entry type ${JSON.stringify(type)}`);
  }
  return out;
}

// An archive path must stay inside the tree it is unpacked into.
function clean(path: string): string {
  const p = path.replace(/^\.\//, "").replace(/\/$/, "");
  if (p === "" || p.startsWith("/") || p.split("/").includes("..")) throw new Error(`tar: unsafe path ${JSON.stringify(path)}`);
  return p;
}

// The entries of a host tree, in copyTree's order and under its rules: the
// root itself is not an entry, `keep` is asked about each child before it
// is entered, and anything that is not a file, directory or link is left out.
export async function listTree(root: string, keep: Keep, rel = "", out: TarEntry[] = []): Promise<TarEntry[]> {
  for (const name of (await readdir(join(root, rel))).sort()) {
    const r = rel === "" ? name : `${rel}/${name}`;
    if (!keep(r)) continue;
    const p = join(root, r);
    const st = await lstat(p);
    if (st.isSymbolicLink()) out.push({ path: r, type: "link", mode: st.mode, linkname: await readlink(p) });
    else if (st.isDirectory()) {
      out.push({ path: r, type: "dir", mode: st.mode });
      await listTree(root, keep, r, out);
    } else if (st.isFile()) out.push({ path: r, type: "file", mode: st.mode, data: await readFile(p) });
  }
  return out;
}

// Writes entries under `destRoot`, asking `keep` about each, with
// copyTree's protections: directories are merged into only when they are
// real directories, never links, and a file is created exclusively.
export async function writeTree(entries: readonly TarEntry[], destRoot: string, keep: Keep): Promise<void> {
  // The root itself is the caller's own path, never archive data, and it
  // may not exist yet — a job's copyOut target is a fresh directory.
  // ensureDir only creates components UNDER the root, so without this
  // the first nested entry's mkdir failed ENOENT (found by lima-check,
  // Dec 7, 2026: every Lima job died in copyOut, reported as the model
  // step; the local sandbox's copyOut is copyTree, which creates its
  // directories, so no local test ever met it).
  await mkdir(destRoot, { recursive: true });
  for (const e of entries) {
    if (!keep(e.path)) continue;
    const dest = join(destRoot, e.path);
    if (e.type === "dir") {
      await ensureDir(destRoot, e.path);
    } else if (e.type === "link") {
      await ensureDir(destRoot, dirname(e.path));
      await symlink(e.linkname ?? "", dest);
    } else {
      await ensureDir(destRoot, dirname(e.path));
      const f = await open(dest, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, e.mode & 0o111 ? 0o755 : 0o644);
      try {
        await f.writeFile(e.data ?? Buffer.alloc(0));
      } finally {
        await f.close();
      }
    }
  }
}

// Creates `rel` under `root`, component by component: an existing component
// must be a real directory, so a link planted by an earlier entry cannot
// redirect a later write outside the tree.
async function ensureDir(root: string, rel: string): Promise<void> {
  if (rel === "" || rel === ".") return;
  let cur = root;
  for (const part of rel.split("/")) {
    cur = join(cur, part);
    try {
      if (!(await lstat(cur)).isDirectory()) throw new Error(`tar: ${rel} passes through a non-directory`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      await mkdir(cur);
    }
  }
}
