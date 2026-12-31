// boundedLog against files opened for appending, as launchd opens the runner's log: on Linux an
// append descriptor behaves the same.
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { tempDir } from "../core/test/temp.ts";
import { boundedLog, LOG_MAX } from "./log-file.ts";

// A log at <dir>/runner.log holding `content`, its append descriptor, and a boundedLog writing to it.
function setup(content: string, max: number) {
  const path = join(tempDir("log-file-"), "runner.log");
  writeFileSync(path, content);
  const fd = openSync(path, "a");
  const said: string[] = [];
  const out = (l: string) => (said.push(l), writeSync(fd, `${l}\n`));
  return { path, fd, said, log: boundedLog(path, max, fd, out), read: () => readFileSync(path, "utf8"), old: () => readFileSync(`${path}.1`, "utf8") };
}

test("at max nothing happens; one byte over, .1 holds the old content's last max bytes and the log the new line alone", () => {
  const at = setup("x".repeat(99) + "\n", 100);
  at.log("next");
  expect(at.read()).toBe("x".repeat(99) + "\nnext\n");
  expect(existsSync(`${at.path}.1`)).toBe(false);
  closeSync(at.fd);

  const over = setup("x".repeat(100) + "\n", 100);
  over.log("next");
  expect(over.old()).toBe("x".repeat(99) + "\n");
  expect(over.read()).toBe("next\n");
  expect(statSync(over.path).size).toBe("next\n".length);
  closeSync(over.fd);
});

test("a thousand lines: the log stays under max and a line, and .1 then the log run unbroken to the last line", () => {
  const max = 200;
  const { fd, log, path, read, old } = setup("", max);
  for (let i = 1; i <= 1000; i++) {
    const line = `line ${i}`;
    log(line);
    expect(statSync(path).size).toBeLessThanOrEqual(max + line.length + 1);
  }
  closeSync(fd);
  const lines = (old() + read()).split("\n");
  expect(lines.pop()).toBe("");
  expect(old().length).toBeLessThanOrEqual(max);
  lines.shift(); // the copy may begin in the middle of a line
  const first = Number(lines[0]!.slice("line ".length));
  expect(first).toBeGreaterThan(1);
  expect(lines).toEqual(Array.from({ length: 1001 - first }, (_, i) => `line ${first + i}`));
});

test("a second cut replaces .1", () => {
  const { fd, log, read, old } = setup("a".repeat(20) + "\n", 10);
  log("b".repeat(20));
  expect(old()).toBe("a".repeat(9) + "\n");
  log("c");
  expect(old()).toBe("b".repeat(9) + "\n");
  expect(read()).toBe("c\n");
  closeSync(fd);
});

test("a second descriptor opened before the cut, as launchd's, writes to the new end after it", () => {
  const { fd, log, path, read } = setup("x".repeat(40) + "\n", 30);
  const launchd = openSync(path, "a");
  log("runner");
  writeSync(launchd, "launchd\n");
  log("runner again");
  expect(read()).toBe("runner\nlaunchd\nrunner again\n");
  closeSync(launchd);
  closeSync(fd);
});

test("a path that names another file than the descriptor's: neither is changed, and no .1 is made", () => {
  const { fd, read } = setup("x".repeat(20) + "\n", 10);
  const other = join(tempDir("log-file-"), "other.log");
  writeFileSync(other, "y".repeat(20) + "\n");
  const cut = boundedLog(other, 10, fd, (l) => writeSync(fd, `${l}\n`));
  cut("line");
  expect(read()).toBe("x".repeat(20) + "\nline\n");
  expect(readFileSync(other, "utf8")).toBe("y".repeat(20) + "\n");
  expect(existsSync(`${other}.1`)).toBe(false);
  closeSync(fd);
});

test("a .1 that cannot be written: the log keeps its content, the runner says so once and writes every line", () => {
  const { fd, log, path, read, said } = setup("x".repeat(20) + "\n", 10);
  mkdirSync(`${path}.1`);
  for (const l of ["one", "two", "three"]) log(l);
  expect(said).toEqual(["runner: the log could not be cut: EISDIR", "one", "two", "three"]);
  expect(read()).toBe("x".repeat(20) + "\n" + said.map((l) => `${l}\n`).join(""));
  closeSync(fd);
});

test.each(["runner/main.ts", "runner/devin-main.ts"])("%s, with RUNNER_LOG over LOG_MAX, cuts it and writes its refusal there", (program) => {
  const path = join(tempDir("log-file-"), "runner.log");
  const old = "x".repeat(LOG_MAX) + "\n";
  const tail = old.slice(old.length - LOG_MAX);
  writeFileSync(path, old);
  const fd = openSync(path, "a");
  try {
    const r = spawnSync(process.execPath, [new URL(`../${program}`, import.meta.url).pathname], {
      stdio: ["ignore", fd, fd], env: { PATH: process.env.PATH, HOME: process.env.HOME, RUNNER_LOG: path, NODE_NO_WARNINGS: "1" }, timeout: 240_000,
    });
    expect(r.status).toBe(1);
  } finally {
    closeSync(fd);
  }
  expect(readFileSync(path, "utf8")).toMatch(new RegExp(`^${program === "runner/main.ts" ? "runner" : "devin"}: refusing to start: .*\\n$`));
  const cut = readFileSync(`${path}.1`, "utf8");
  expect([cut.length, cut === tail]).toEqual([LOG_MAX, true]); // not toBe: a failure would print 10 MB
});

test("a sparse log of 3 GiB is cut by the first line: the log holds it alone and .1 is LOG_MAX bytes", () => {
  const path = join(tempDir("log-file-"), "runner.log");
  const fd = openSync(path, "a");
  ftruncateSync(fd, 3 * 1024 ** 3);
  const said: string[] = [];
  boundedLog(path, LOG_MAX, fd, (l) => (said.push(l), writeSync(fd, `${l}\n`)))("line");
  closeSync(fd);
  expect(said).toEqual(["line"]);
  expect(readFileSync(path, "utf8")).toBe("line\n");
  expect(statSync(`${path}.1`).size).toBe(LOG_MAX);
});

test("only the last max bytes are copied", () => {
  const max = 100;
  const { fd, log, read, old } = setup("a".repeat(150) + "b".repeat(max), max);
  log("next");
  closeSync(fd);
  expect(old()).toBe("b".repeat(max));
  expect(read()).toBe("next\n");
});

test("a log of exactly max bytes is not cut, and one of max + 1 is", () => {
  const at = setup("x".repeat(100), 100);
  at.log("next");
  closeSync(at.fd);
  expect(at.read()).toBe("x".repeat(100) + "next\n");
  expect(existsSync(`${at.path}.1`)).toBe(false);

  const over = setup("x".repeat(101), 100);
  over.log("next");
  closeSync(over.fd);
  expect(over.read()).toBe("next\n");
  expect(over.old()).toBe("x".repeat(100));
});

test("LOG_MAX is 10 MiB", () => {
  expect(LOG_MAX).toBe(10 * 1024 * 1024);
});

test("with no path the function is out itself, and no file is read or made", () => {
  const out = (_: string) => {};
  expect(boundedLog(undefined, 0, 1, out)).toBe(out);
});
