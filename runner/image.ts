// What the Lima image every job starts from was built from, and whether that is
// what this commit's runner/lima would build. build-image records the mark in
// ~/.factory/lima/factory-base.json; the runner compares it at its start and
// says so if the image is older, then starts all the same. By hand:
//   node runner/image.ts        says which it is; exit code 1 if older
//   node runner/image.ts mark   prints this commit's mark (build-image's)

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const LIMA_DIR = fileURLToPath(new URL("./lima/", import.meta.url));

// The files build-image builds from: its template, and what it stages in the machine.
export const IMAGE_FILES = ["build-template.yaml", "provision-image.sh", "allowed-hosts.txt", "factory-net.sh", "factory-net.service", "sshd-agent.conf"] as const;

// Blank lines and comments are words about the image: they ask for no rebuild.
function meaningful(text: string): string[] {
  return text.split("\n").filter((l) => l.trim() !== "" && !l.trimStart().startsWith("#"));
}

// The SHA-256 of build-image's PIN line and of each image file, with its name.
export async function imageMark(dir: string = LIMA_DIR): Promise<string> {
  const pin = (await readFile(join(dir, "build-image"), "utf8")).split("\n").filter((l) => l.startsWith("PIN="));
  if (pin.length !== 1) throw new Error(`${join(dir, "build-image")}: has ${pin.length} PIN= lines, not 1`);
  const parts: [string, string[]][] = [["build-image", pin]];
  for (const f of IMAGE_FILES) parts.push([f, meaningful(await readFile(join(dir, f), "utf8"))]);
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// The time build-image writes, and nothing else: the line is the runner's log's.
const BUILT_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

// Null if the image's record holds this commit's mark, else the line that says it is older.
export async function oldImage(home: string = userInfo().homedir, dir: string = LIMA_DIR): Promise<string | null> {
  const mark = await imageMark(dir);
  let record: unknown = null;
  try {
    record = JSON.parse(await readFile(join(home, ".factory", "lima", "factory-base.json"), "utf8"));
  } catch {
    // No record, or a broken one: an image of unknown build.
  }
  const r = typeof record === "object" && record !== null ? (record as Record<string, unknown>) : {};
  if (r["mark"] === mark) return null;
  const built = typeof r["built_at"] === "string" && BUILT_AT.test(r["built_at"]) ? `built ${r["built_at"]}` : "with no record of its build";
  return `the Lima image (${built}) is not the one this commit's runner/lima makes: a job may lack a tool. Rebuild it, as this user: runner/lima/build-image`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "mark") {
    console.log(await imageMark());
  } else if (args.length === 0) {
    const old = await oldImage();
    console.log(old ?? "the Lima image is the one this commit's runner/lima makes");
    if (old !== null) process.exitCode = 1;
  } else {
    console.error("usage: node runner/image.ts [mark]");
    process.exitCode = 2;
  }
}
