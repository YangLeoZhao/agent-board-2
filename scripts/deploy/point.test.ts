// scripts/deploy/point.ts (T315), run as the rollout runs it, against the server's own code: the stand-in for the
// platform (server/test/platform.ts) behind a local address (test/serve.ts).
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { LATEST_MIGRATION } from "../../server/migrations.ts";
import { RECOVERY, proven, type RecoveryStatus } from "../../server/recovery.ts";
import { OWNER_TOKEN } from "../../server/test/access.ts";
import { MemoryBucket } from "../../server/test/bucket.ts";
import { Platform } from "../../server/test/platform.ts";
import { gate } from "../../server/test/world.ts";
import { pointOf, points, pointsDir, readPoint, type Point } from "./point.ts";
import { serve, type Served } from "./test/serve.ts";

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const POINT = new URL("point.ts", import.meta.url).pathname;
let key = 0;

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

function temp(): string {
  const d = mkdtempSync(join(tmpdir(), "point-"));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

async function served(bucket?: MemoryBucket): Promise<{ p: Platform; s: Served }> {
  const p = new Platform({ commit: OLD }, bucket);
  cleanup.push(() => p.close());
  const s = await serve(p);
  cleanup.push(() => s.close());
  return { p, s };
}

const BEARER = { authorization: `Bearer ${OWNER_TOKEN}` };
async function halt(p: Platform): Promise<void> {
  const res = await p.fetch(new Request("http://factory/factory/halt", {
    method: "POST", headers: { ...BEARER, "idempotency-key": `k${++key}`, "content-type": "application/json" }, body: "{}",
  }));
  expect(res.status).toBe(200);
}

// `node scripts/deploy/point.ts save <to>`, as the owner, into a directory of its own (or `dir`). `script`: the path
// it is started by; `fileBlocks`: the most it may write, as `ulimit -f`; `nodeArgs`: node's own, before the script.
async function save(
  s: { readonly url: string },
  to = NEW,
  opts: { dir?: string; token?: string; script?: string; fileBlocks?: number; nodeArgs?: readonly string[] } = {},
): Promise<{ status: number | null; stdout: string; stderr: string; dir: string }> {
  const dir = opts.dir ?? join(temp(), "recovery");
  const token = join(temp(), "owner-token");
  writeFileSync(token, `${opts.token ?? OWNER_TOKEN}\n`, { mode: 0o600 });
  const node = ["node", "--experimental-strip-types", "--no-warnings", ...(opts.nodeArgs ?? []), opts.script ?? POINT, "save", to];
  const env = { ...process.env, FACTORY_URL: s.url, FACTORY_TOKEN_FILE: token, FACTORY_RECOVERY_DIR: dir };
  const child = opts.fileBlocks === undefined ? spawn(node[0]!, node.slice(1), { env })
    : spawn("bash", ["-c", `ulimit -f ${opts.fileBlocks} && exec "$@"`, "bash", ...node], { env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => { stdout += String(d); });
  child.stderr.on("data", (d) => { stderr += String(d); });
  const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { status, stdout, stderr, dir };
}

const files = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);

// A Worker that gives fixed answers: `answer` writes each; `requests` counts them.
async function fixed(answer: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; requests: () => number }> {
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    answer(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, requests: () => requests };
}
const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

// A status of a halted factory at seq 12, its point given; its `now` is not its last event's time.
const STATUS: RecoveryStatus = {
  commit: OLD, code_migration: LATEST_MIGRATION, migration: LATEST_MIGRATION, too_new: false, halted: true, now: 1_800_000_000_000,
  last_seq: 12, after: { seq: 12, ts: 1_700_000_000_000, next_ts: null, events: 0, tickets: [] }, runners: [], refusals: [],
  point: { seq: 12, bookmark: "bookmark-1", proof: "c".repeat(64) }, confirm: "go back to seq 12",
};
const status = (point: Partial<NonNullable<RecoveryStatus["point"]>>): RecoveryStatus => ({ ...STATUS, point: { ...STATUS.point!, ...point } });
// The file a save of STATUS is: the status's time, the commit that ran.
const STATUS_FILE = "2027-01-15T08-00-00Z-aaaaaaa.json";

describe("node scripts/deploy/point.ts save", () => {
  test("saves the commit that ran, its migration, the last event and its time, the bookmark and the server's proof as given, and the commit next, for its owner alone", async () => {
    const { p, s } = await served();
    await halt(p);
    const r = await save(s);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const names = files(r.dir);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ-aaaaaaa\.json$/);
    const file = join(r.dir, names[0]!);

    const last = p.rows("SELECT seq, ts FROM events ORDER BY seq DESC LIMIT 1")[0]!;
    expect(r.stdout).toBe(`recovery point saved: ${file} (commit aaaaaaa, migration ${LATEST_MIGRATION}, seq ${last.seq})\n`);
    const saved = JSON.parse(readFileSync(file, "utf8")) as Point;
    expect(saved).toEqual({
      commit: OLD, migration: LATEST_MIGRATION, seq: last.seq, ts: last.ts, bookmark: expect.stringMatching(/^bookmark-\d+$/),
      point: { seq: last.seq, bookmark: saved.bookmark, proof: expect.stringMatching(/^[0-9a-f]{64}$/) }, to: NEW,
    });
    expect(proven(p.secret, saved.point)).toBe(true);
    expect(readPoint(file)).toEqual(saved);

    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(r.dir).mode & 0o777).toBe(0o700);
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain(OWNER_TOKEN);
    expect(text).not.toContain(p.secret);
  });

  const none: [string, (p: Platform, s: Served) => Promise<void> | void, string][] = [
    ["the factory is not halted", () => undefined, "the factory is not halted"],
    ["its database is too new", async (p) => {
      await halt(p);
      p.deploy({ commit: NEW, newer: true });
      await p.fetch(new Request(`http://factory${RECOVERY}`, { headers: BEARER }));
      p.deploy({ commit: OLD });
    }, "newer than the code's"],
    ["it gives no point", async (p) => {
      await halt(p);
      p.down = true;
    }, "the server gave no point"],
    ["it does not answer", async (p, s) => {
      await halt(p);
      s.dead = true;
    }, `GET ${RECOVERY} answered HTTP 500`],
  ];
  test.each(none)("no file when %s", async (_name, setup, why) => {
    const { p, s } = await served();
    await setup(p, s);
    const r = await save(s);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain(`recovery point not saved: `);
    expect(r.stderr).toContain(why);
    expect(files(r.dir)).toEqual([]);
  });

  test("with an export running, the factory halted and its point given, it saves none, and fails", async () => {
    const bucket = new MemoryBucket();
    const writes = gate();
    const put = bucket.put.bind(bucket);
    bucket.put = async (k, v) => {
      await writes.promise;
      return put(k, v);
    };
    const { p, s } = await served(bucket);
    await halt(p);
    await p.alarm(); // the first alarm after a start exports: its writes wait
    try {
      const r = await save(s);
      expect(r.status).toBe(1);
      expect(r.stderr).toBe("recovery point not saved: against going back: an export is running: run it again in a minute\n");
      expect(files(r.dir)).toEqual([]);
    } finally {
      writes.open();
      await p.running()?.settled();
    }
  });

  test("the commit that comes next must be a commit", async () => {
    const { p, s } = await served();
    await halt(p);
    const r = await save(s, "main");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('the commit that comes next is not a commit: "main"');
    expect(files(r.dir)).toEqual([]);
  });
});

describe("node scripts/deploy/point.ts save, against fixed answers", () => {
  const refused: [string, (req: IncomingMessage, res: ServerResponse) => void, string][] = [
    ["an empty bookmark", (_q, res) => send(res, 200, status({ bookmark: "" })), "recovery point not saved: what the server gave is no point: no bookmark"],
    ["a proof cut short", (_q, res) => send(res, 200, status({ proof: "c".repeat(63) })), "recovery point not saved: what the server gave is no point: no proof"],
    ["a proof in capitals", (_q, res) => send(res, 200, status({ proof: "C".repeat(64) })), "recovery point not saved: what the server gave is no point: no proof"],
    ["a point of another seq", (_q, res) => send(res, 200, status({ seq: 11 })), "recovery point not saved: the point is of seq 11, not of the log's end (12)"],
    ["a 404 with another body", (_q, res) => send(res, 404, { error: "not found" }), `recovery point not saved: GET ${RECOVERY} answered HTTP 404: not found`],
    ["a redirect to a no such read", (req, res) => (req.url === "/elsewhere" ? send(res, 404, { error: "no such read" }) : send(res, 302, {}, { location: "/elsewhere" })),
      `recovery point not saved: GET ${RECOVERY} answered HTTP 302`],
  ];
  test.each(refused)("%s: exit 1, says why, no file", async (_name, answer, why) => {
    const w = await fixed(answer);
    const r = await save(w);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain(why);
    expect(files(r.dir)).toEqual([]);
  });

  // The time limit of 2 s and not 15, and the garbage collector run while the answer is awaited: with it, Node 22 once
  // let an answer that stalls half way wait for ever (redirect: "error").
  const SHORT = `const timeout = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = () => timeout(2000);
setTimeout(() => globalThis.gc(), 700);`;
  const stalled: [string, (req: IncomingMessage, res: ServerResponse) => void][] = [
    ["an answer that never comes", () => undefined],
    ["an answer that stalls half way", (_q, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "999" });
      res.write("{");
    }],
  ];
  test.each(stalled)("%s ends at the time limit: exit 1, says why, no file", async (_name, answer) => {
    const w = await fixed(answer);
    const r = await save(w, NEW, { nodeArgs: ["--expose-gc", "--import", `data:text/javascript,${encodeURIComponent(SHORT)}`] });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe(`recovery point not saved: GET ${RECOVERY} did not answer (The operation was aborted due to timeout)\n`);
    expect(files(r.dir)).toEqual([]);
  }, 10_000);

  test("the 404 of a Worker older than recovery points, in its own words: no point, exit 0", async () => {
    const w = await fixed((_q, res) => send(res, 404, { error: "no such read" }));
    const r = await save(w);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`no recovery point: the Worker that runs answers 404 to GET ${RECOVERY}: it is older than recovery points\n`);
    expect(files(r.dir)).toEqual([]);
  });

  test("the time saved is the last event's, not the status's now", async () => {
    const w = await fixed((_q, res) => send(res, 200, STATUS));
    const r = await save(w);
    expect(r.status).toBe(0);
    expect(files(r.dir)).toEqual([STATUS_FILE]);
    const saved = JSON.parse(readFileSync(join(r.dir, STATUS_FILE), "utf8")) as Point;
    expect(saved.ts).toBe(STATUS.after.ts);
    expect(saved).toEqual({ commit: OLD, migration: LATEST_MIGRATION, seq: 12, ts: STATUS.after.ts, bookmark: "bookmark-1", point: STATUS.point, to: NEW });
  });

  test("started through a link, by its absolute path, it saves too", async () => {
    const w = await fixed((_q, res) => send(res, 200, STATUS));
    const link = join(temp(), "point.ts");
    symlinkSync(POINT, link);
    const r = await save(w, NEW, { script: link });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("recovery point saved: ");
    expect(files(r.dir)).toEqual([STATUS_FILE]);
  });

  test("a second save in the same second fails, and leaves the first file as it was", async () => {
    const w = await fixed((_q, res) => send(res, 200, STATUS));
    const first = await save(w);
    expect(first.status).toBe(0);
    const file = join(first.dir, STATUS_FILE);
    const text = readFileSync(file, "utf8");
    const second = await save(w, "c".repeat(40), { dir: first.dir });
    expect(second.status).toBe(1);
    expect(second.stdout).toBe("");
    expect(second.stderr).toContain(`recovery point not saved: ${file}: EEXIST`);
    expect(files(first.dir)).toEqual([STATUS_FILE]);
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("a write cut short (ulimit -f 1, a long bookmark): exit 1, no file", async () => {
    const w = await fixed((_q, res) => send(res, 200, status({ bookmark: "b".repeat(4096) })));
    const r = await save(w, NEW, { fileBlocks: 1 });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("recovery point not saved: ");
    expect(r.stderr).toContain("EFBIG");
    expect(files(r.dir)).toEqual([]);
  });

  test("a token with a line break is refused: nothing is sent, nothing of it printed", async () => {
    const w = await fixed((_q, res) => send(res, 200, STATUS));
    const r = await save(w, NEW, { token: `${OWNER_TOKEN}\nx-injected: 1` });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not a bearer token (printable ASCII, no spaces)");
    expect(w.requests()).toBe(0);
    expect(r.stdout + r.stderr).not.toContain(OWNER_TOKEN);
    expect(r.stdout + r.stderr).not.toContain("x-injected");
    expect(files(r.dir)).toEqual([]);
  });
});

describe("the points' files", () => {
  async function good(): Promise<Point> {
    const { p } = await served();
    await halt(p);
    const status = (await (await p.fetch(new Request(`http://factory${RECOVERY}`, { headers: BEARER }))).json()) as RecoveryStatus;
    const point = pointOf(status, NEW);
    if (typeof point === "string") throw new Error(point);
    return point;
  }

  const bad: [string, (p: Point) => string, string][] = [
    ["not JSON", (p) => JSON.stringify(p).slice(0, -1), "not a point ("],
    ["no bookmark", ({ bookmark: _, ...p }) => JSON.stringify(p), "not a point: no bookmark"],
    ["no proof", (p) => JSON.stringify({ ...p, point: { ...p.point, proof: null } }), "not a point: no proof"],
    ["a proof of another seq", (p) => JSON.stringify({ ...p, seq: p.seq + 1 }), "not a point: its proof is of another seq or bookmark"],
  ];
  test.each(bad)("a file with %s is no point", async (_name, text, why) => {
    const file = join(temp(), "2026-12-26T00-00-00Z-aaaaaaa.json");
    const p = await good();
    writeFileSync(file, JSON.stringify(p));
    expect(readPoint(file)).toEqual(p);
    writeFileSync(file, text(p));
    const read = readPoint(file);
    expect(typeof read).toBe("string");
    expect(read).toContain(`${file}: ${why}`);
  });

  test("points() reads every file of the directory, oldest first; the directory is ~/.factory/recovery unless FACTORY_RECOVERY_DIR names one", async () => {
    const was = process.env.FACTORY_RECOVERY_DIR;
    cleanup.push(() => (was === undefined ? delete process.env.FACTORY_RECOVERY_DIR : (process.env.FACTORY_RECOVERY_DIR = was)));
    delete process.env.FACTORY_RECOVERY_DIR;
    expect(pointsDir()).toBe(join(homedir(), ".factory", "recovery"));

    const dir = temp();
    process.env.FACTORY_RECOVERY_DIR = dir;
    expect(pointsDir()).toBe(dir);
    const p = await good();
    writeFileSync(join(dir, "2026-12-26T10-00-00Z-aaaaaaa.json"), JSON.stringify(p));
    writeFileSync(join(dir, "2026-12-25T10-00-00Z-aaaaaaa.json"), JSON.stringify({ ...p, to: OLD }));
    writeFileSync(join(dir, "2026-12-26T09-00-00Z-aaaaaaa.json"), "{}");
    writeFileSync(join(dir, "notes.txt"), "not a point");
    expect(points()).toEqual([
      { file: join(dir, "2026-12-25T10-00-00Z-aaaaaaa.json"), point: { ...p, to: OLD } },
      { file: join(dir, "2026-12-26T09-00-00Z-aaaaaaa.json"), point: `${join(dir, "2026-12-26T09-00-00Z-aaaaaaa.json")}: not a point: no commit that ran` },
      { file: join(dir, "2026-12-26T10-00-00Z-aaaaaaa.json"), point: p },
    ]);
  });
});
