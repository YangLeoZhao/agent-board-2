// The drill (T319): `scripts/deploy/deploy.sh drill` proves the way back (scripts/deploy/rollback.ts) on the real
// platform, once, on a Worker of its own: agent-board-2-drill (scripts/deploy/drill-worker.ts), the server's own code
// with an empty database, no GitHub, no runner, no bucket and no secret. Only the platform can put a database back to
// a bookmark: the tests of the way back use a stand-in (server/test/platform.ts).
//
// Eight steps, twelve checks; each prints `drill: PASS`, or the drill stops and leaves its Worker to be looked at:
//   1/8 the older code, one ticket, halted: the factory gives a point to go back to
//   2/8 the newer code, one migration more, a second ticket: it migrated
//   3/8 the older code again: the database is too new and left whole; every other address answers 503
//   4/8 the way back, from there             5/8 its undo
//   6/8 a newer Worker that answers nothing, on the newer database: the way back takes it for dead
//   7/8 a rollout that left the database; somebody resumes the factory while its way back deploys: halted again
//   8/8 a fresh start: the log is new; the way back past it
// At the end the Worker is deleted (`deploy.sh drill --delete` deletes it by hand).
//
// It cannot reach the live factory: it reads neither FACTORY_URL nor the owner's token, and sets its own. It sends no
// command until the address Wrangler names answers with the drill's own made-up commit, and each Wrangler call runs
// in a directory of its own with the drill's own wrangler.toml (`drillToml`).
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RecoveryStatus } from "../../server/recovery.ts";
import { call, pointOf, recovery, silent, writePoint, type Point } from "./point.ts";
import { deployedBy, goBack, readUndo, undoFile, until, type Hands } from "./rollback.ts";

export const NAME = "agent-board-2-drill";
const USAGE = "usage: scripts/deploy/deploy.sh drill [--delete]";
const MAIN = fileURLToPath(new URL("./drill-worker.ts", import.meta.url));
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const ADDRESS = new RegExp(`https://${NAME}\\.[a-z0-9-]+\\.workers\\.dev(?![\\w.-])`);
const CHECKS = 12;

// One Wrangler command, run in `dir`: its exit status and what it printed on its standard output.
export type Wrangler = (args: readonly string[], dir: string) => { readonly status: number | null; readonly out: string };

// Wrangler takes a Worker's name and environment from the shell before the drill's own file: WRANGLER_CI_OVERRIDE_NAME
// (set by Cloudflare's own builds) would deploy the drill over the live Worker, and CLOUDFLARE_ENV picks an
// environment. So neither reaches it; all else does, for Wrangler's sign-in needs it.
export const npxWrangler: Wrangler = (args, dir) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("WRANGLER_CI_") && k !== "CLOUDFLARE_ENV"));
  const child = spawnSync("npx", ["--yes", "wrangler@4.116.0", ...args], { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 600_000 });
  return { status: child.status, out: child.stdout ?? "" };
};

type Table = { readonly head: string; readonly keys: Map<string, string> };

// wrangler.toml's tables, each key with the text of its value (JSON, as wrangler.toml writes it). The first is the root.
function tables(text: string): Table[] {
  const out: Table[] = [{ head: "", keys: new Map() }];
  for (const [i, raw] of text.split("\n").entries()) {
    const line = raw.replace(/\s+#[^"]*$|^\s*#.*$/, "").trim();
    if (line === "") continue;
    if (/^\[\[?[\w.]+\]\]?$/.test(line)) {
      out.push({ head: line, keys: new Map() });
      continue;
    }
    const m = /^(\w+) = (.+)$/.exec(line);
    if (m === null) throw new Error(`wrangler.toml line ${i + 1}: not read: ${raw}`);
    JSON.parse(m[2]!);
    out.at(-1)!.keys.set(m[1]!, m[2]!);
  }
  return out;
}

// The live wrangler.toml cut down to the date, the flags, the Text rule, the object and its class, under the drill's name.
export function drillToml(live: string, main = MAIN): string {
  const all = tables(live);
  const root = all[0]!.keys;
  const date = root.get("compatibility_date");
  const flags = root.get("compatibility_flags");
  const text = all.filter((t) => t.head === "[[rules]]" && t.keys.get("type") === '"Text"');
  const objects = all.filter((t) => t.head === "[[durable_objects.bindings]]");
  const migrations = all.filter((t) => t.head === "[[migrations]]");
  if (date === undefined || flags === undefined || text.length !== 1 || objects.length !== 1 || migrations.length === 0) {
    throw new Error("wrangler.toml: no date, flags, Text rule, object or migration of its class to cut it down to");
  }
  const table = (t: Table): string[] => [t.head, ...[...t.keys].map(([k, v]) => `${k} = ${v}`), ""];
  return [
    `name = ${JSON.stringify(NAME)}`, `main = ${JSON.stringify(main)}`, `compatibility_date = ${date}`, `compatibility_flags = ${flags}`, "",
    ...[...text, ...objects, ...migrations].flatMap(table),
  ].join("\n");
}

// A Wrangler command in a directory of its own, which holds the drill's file and nothing else.
function inOwnDir(w: Wrangler, toml: string, args: readonly string[]): ReturnType<Wrangler> {
  const dir = mkdtempSync(join(tmpdir(), "drill-wrangler-"));
  try {
    const file = join(dir, "wrangler.toml");
    writeFileSync(file, toml);
    return w([...args, "--config", file], dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function remove(w: Wrangler, live: string): boolean {
  const r = inOwnDir(w, drillToml(live), ["delete"]);
  if (r.out !== "") console.log(r.out.trimEnd());
  return r.status === 0;
}

const seconds = (name: string, fallback: number): number => {
  const v = process.env[name];
  return v !== undefined && /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(v) ? Number(v) * 1000 : fallback * 1000;
};
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const made = (): string => randomBytes(20).toString("hex");
const short = (c: string): string => c.slice(0, 7);

// The drill, against Wrangler `w` and the live wrangler.toml: true when every check passed and its Worker is deleted.
export async function drill(w: Wrangler, live: string): Promise<boolean> {
  const toml = drillToml(live);
  const dir = mkdtempSync(join(tmpdir(), "drill-"));
  const token = randomBytes(32).toString("hex");
  const hash = sha256(token);
  const tokenFile = join(dir, "token");
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  // Set, never read: no request goes anywhere until the drill's own address is known.
  process.env.FACTORY_URL = "";
  process.env.FACTORY_TOKEN_FILE = tokenFile;
  process.env.FACTORY_RECOVERY_DIR = join(dir, "points");
  const older = made();
  const newer = made();
  const third = made(); // the older code under another commit: a rollout that leaves the database
  const wait = seconds("DEPLOY_WAIT_S", 600);
  let address: string | null = null;
  let step = "0/8";
  let passed = 0;

  const run = (args: readonly string[]) => inOwnDir(w, toml, args);
  const ask = (...args: string[]): unknown => {
    const r = run([...args, "--json"]);
    if (r.status !== 0) return null;
    try {
      return JSON.parse(r.out);
    } catch {
      return null;
    }
  };
  const deploy = (commit: string, dead = false): void => {
    if (![older, newer, third].includes(commit)) throw new Error(`the way back would deploy ${commit}, which is not one of the drill's`);
    const vars = [`BUILD_COMMIT:${commit}`, `DRILL_TOKEN_HASH:${hash}`, ...(commit === newer ? ["DRILL_NEXT:1"] : []), ...(dead ? ["DRILL_DEAD:1"] : [])];
    const r = run(["deploy", ...vars.flatMap((v) => ["--var", v])]);
    if (r.out !== "") console.log(r.out.trimEnd());
    if (r.status !== 0) throw new Error(`wrangler deploy of ${short(commit)} failed (exit ${r.status})`);
    if (address === null) {
      const named = ADDRESS.exec(r.out)?.[0];
      if (named === undefined) throw new Error(`wrangler named no address of ${NAME} (https://${NAME}.<subdomain>.workers.dev): nothing was sent`);
      address = named;
      process.env.FACTORY_URL = named;
    }
  };
  const pass = (what: string, why: string | null): void => {
    if (why !== null) throw new Error(`${what}: no: ${why}`);
    passed++;
    console.log(`drill: PASS ${step} ${what}`);
  };
  const read = async (): Promise<RecoveryStatus> => {
    let last = "no answer";
    const s = await until(Math.min(60_000, wait), async () => {
      const r = await recovery();
      if (typeof r !== "string") return r;
      last = r;
      return null;
    });
    if (s === null) throw new Error(last);
    return s;
  };
  // Until it answers with this commit, nothing but this read is sent.
  const arrive = async (commit: string): Promise<RecoveryStatus> => {
    let last = "no answer";
    const s = await until(wait, async () => {
      const r = await recovery();
      last = typeof r === "string" ? r : `commit ${r.commit ?? "unknown"}`;
      return typeof r !== "string" && r.commit === commit ? r : null;
    });
    if (s === null) throw new Error(`${address} does not answer with the drill's commit ${short(commit)} (last: ${last}): no command was sent to it`);
    return s;
  };
  const send = async (method: string, path: string, body: unknown = {}): Promise<unknown> => {
    const r = await call(method, path, body);
    if (r.status !== 200) throw new Error(`${method} ${path} answered HTTP ${r.status}: ${JSON.stringify(r.body)}`);
    return r.body;
  };
  const sql = async (query: string, params: (string | number)[] = []): Promise<Record<string, unknown>[]> =>
    ((await send("POST", "/factory/sql", { sql: query, params })) as { rows: Record<string, unknown>[] }).rows;
  const save = (name: string, p: Point): string => {
    const file = join(dir, "points", `${name}.json`);
    writePoint(file, p);
    return file;
  };
  const pointTo = async (to: string): Promise<Point> => {
    const p = pointOf(await read(), to);
    if (typeof p === "string") throw new Error(`no point to go back to: ${p}`);
    return p;
  };
  // Where the database stands: at `p`, under `commit`, halted.
  const at = (s: RecoveryStatus, p: Pick<Point, "migration" | "seq" | "ts">, commit: string): string | null =>
    s.commit === commit && s.migration === p.migration && !s.too_new && s.last_seq === p.seq && s.after.ts === p.ts && s.halted ? null
      : `commit ${s.commit ?? "unknown"}, migration ${s.migration}${s.too_new ? " (too new)" : ""}, seq ${s.last_seq}${s.halted ? "" : ", not halted"}; `
        + `not ${short(commit)}, migration ${p.migration}, seq ${p.seq}, halted`;

  // The phrases the way back asked for, each with the commit that answered as it was asked (null: none).
  const asked: { phrase: string; answers: string | null }[] = [];
  const hands = (o: { named?: string; resume?: boolean } = {}): Hands => ({
    async confirm(phrase) {
      const s = await recovery();
      asked.push({ phrase, answers: typeof s === "string" ? null : s.commit });
      console.log(`drill: types "${phrase}"`);
      return true;
    },
    deployed() {
      const named = deployedBy(ask);
      if (o.named !== undefined && named !== o.named) {
        throw new Error(`Wrangler names ${named ?? "no commit"} as deployed, not the drill's ${o.named}: the dead Worker was not replaced`);
      }
      return named;
    },
    async deploy(commit) {
      deploy(commit);
      if (!o.resume) return;
      const resumed = await until(wait, async () => {
        try {
          return (await call("POST", "/factory/resume", {})).status === 200 ? true : null;
        } catch {
          return null;
        }
      });
      if (resumed === null) throw new Error("the factory could not be resumed while the way back deployed");
      console.log("drill: resumed the factory while the way back deploys");
    },
    async runners() {
      throw new Error("the way back would install runners: the drill has none");
    },
    merged: () => [],
  });
  const back = async (what: string, file: string, p: Point, h: Hands, options?: Parameters<typeof goBack>[3]): Promise<void> => {
    asked.length = 0;
    const start = performance.now();
    await goBack(file, p, h, options);
    console.log(`drill: ${step} ${what} took ${((performance.now() - start) / 1000).toFixed(1)} s`);
  };

  try {
    step = "1/8";
    deploy(older);
    const empty = await arrive(older);
    if (empty.last_seq !== 0) {
      throw new Error(`a database left by an earlier drill (its log ends at seq ${empty.last_seq}): delete ${NAME} with scripts/deploy/deploy.sh drill --delete, then run the drill again`);
    }
    await send("POST", "/factory/halt", { note: "drill" });
    await send("POST", "/tickets", { title: "drill: the first ticket", body: "made by scripts/deploy/drill.ts" });
    const s1 = pointOf(await read(), newer);
    pass("the factory gives a point to go back to", typeof s1 === "string" ? s1 : null);
    const p1 = s1 as Point;
    const file1 = save("1-older", p1);

    step = "2/8";
    deploy(newer);
    await arrive(newer);
    await send("POST", "/tickets", { title: "drill: the second ticket", body: "made by scripts/deploy/drill.ts" });
    const s2 = await read();
    pass("it migrated", s2.migration === p1.migration + 1 && s2.code_migration === s2.migration && !s2.too_new ? null
      : `the database is at migration ${s2.migration}, the code's ${s2.code_migration}, the point's ${p1.migration}`);

    step = "3/8";
    deploy(older);
    const s3 = await arrive(older);
    pass("it says that the database is too new and leaves it whole", s3.too_new && s3.migration === s2.migration && s3.last_seq === s2.last_seq ? null
      : `too new: ${s3.too_new}, migration ${s3.migration}, seq ${s3.last_seq}`);
    const others: [string, string][] = [["GET", "/healthz"], ["GET", "/factory"], ["POST", "/runner/lease"], ["GET", "/doctor/parked"], ["POST", "/github/webhook"]];
    const answered: string[] = [];
    for (const [method, path] of others) {
      const r = await call(method, path, method === "POST" ? {} : undefined);
      if (r.status !== 503) answered.push(`${method} ${path} answered HTTP ${r.status}`);
    }
    pass("every other address answers 503", answered.length ? answered.join("; ") : null);

    step = "4/8";
    await back("the way back", file1, p1, hands());
    pass("the database is back at the point, under the older code", at(await read(), p1, older));

    step = "5/8";
    const u = readUndo(undoFile(file1));
    if (u === null || u.point === null || u.commit === null) throw new Error("the way back left no undo with a point to go back to");
    const p5: Point = { commit: u.commit, migration: u.migration, seq: u.seq, ts: u.ts, bookmark: u.point.bookmark, point: u.point, to: u.to };
    await back("its undo", save("5-undo", p5), p5, hands(), { database: true });
    pass("the newer database is back, under the newer code", at(await read(), { migration: s2.migration, seq: s2.last_seq, ts: s2.after.ts }, newer));

    step = "6/8";
    deploy(newer, true);
    let row = 0;
    const dead = await until(wait, async () => {
      const r = await recovery();
      row = typeof r === "string" && silent(r) ? row + 1 : 0;
      return row >= 5 ? true : null;
    });
    if (dead === null) throw new Error("the dead Worker did not answer nothing five times in a row");
    await back("the way back from a dead Worker", save("6-dead", p1), p1, hands({ named: newer }));
    const [first, second] = asked;
    pass("it is taken for dead", first?.phrase === `the Worker is dead, go back to commit ${short(older)}` && first.answers === null ? null
      : `it asked first ${JSON.stringify(first)}`);
    pass("the loss is asked for once the older code can say it", asked.length === 2 && second?.phrase === `go back to seq ${p1.seq}` && second.answers === older ? null
      : `it asked ${JSON.stringify(asked.slice(1))}`);
    pass("the database is as it was at the point", at(await read(), p1, older));

    step = "7/8";
    const p7 = await pointTo(third);
    const file7 = save("7-rollout", p7);
    deploy(third);
    await arrive(third);
    await back("the way back of a rollout that left the database", file7, p7, hands({ resume: true }));
    const kinds = (await sql("SELECT kind FROM events WHERE seq > ? ORDER BY seq", [p7.seq])).map((r) => r.kind as string);
    const resumed = kinds.indexOf("Resumed");
    const s7 = await read();
    pass("it is halted again", resumed >= 0 && kinds.indexOf("Halted", resumed) > resumed && s7.halted && s7.commit === older ? null
      : `the log since holds ${kinds.join(", ") || "nothing"}; commit ${s7.commit ?? "unknown"}, halted: ${s7.halted}`);

    step = "8/8";
    const p8 = await pointTo(third);
    const file8 = save("8-fresh", p8);
    let refused = "no answer";
    const plan = await until(wait, async () => {
      const r = await call("GET", "/factory/fresh-start");
      const b = r.body as { confirm?: unknown; refusals?: string[] } | null;
      refused = r.status === 200 ? (b?.refusals ?? []).join("; ") : `HTTP ${r.status}`;
      return r.status === 200 && typeof b?.confirm === "string" && b.refusals?.length === 0 ? b.confirm : null;
    });
    if (plan === null) throw new Error(`the fresh start is refused: ${refused}`);
    await send("POST", "/factory/fresh-start", { confirm: plan });
    const log = (await sql("SELECT kind FROM events ORDER BY seq")).map((r) => r.kind as string);
    const tickets = (await sql("SELECT COUNT(*) AS n FROM tickets"))[0]?.n;
    pass("the log is new", log.join() === "HistoryStarted" && tickets === 0 ? null : `the log holds ${log.join(", ")}; ${String(tickets)} tickets`);
    await back("the way back past the fresh start", file8, p8, hands(), { database: true });
    const s8 = await read();
    const titles = (await sql("SELECT title FROM tickets ORDER BY id")).map((r) => r.title as string);
    pass("the way back past it", at(s8, p8, older) ?? (titles.join() === "drill: the first ticket" ? null : `the tickets are ${titles.join(", ") || "none"}`));

    step = "the end";
    if (passed !== CHECKS) throw new Error(`${passed} checks passed, not ${CHECKS}`);
    if (!remove(w, live)) throw new Error(`every check passed, but wrangler delete failed: delete ${NAME} with scripts/deploy/deploy.sh drill --delete`);
    rmSync(dir, { recursive: true, force: true });
    console.log(`drill: all ${CHECKS} checks passed; ${NAME} is deleted`);
    return true;
  } catch (err) {
    console.error([
      `drill: stopped at ${step}: ${(err as Error).message}`,
      `drill: ${NAME} is left to be looked at${address === null ? "" : ` at ${address}`}, with its token in ${tokenFile} and its points in ${join(dir, "points")}.`,
      "drill: do not use rollback on the live factory until you know why the drill stopped.",
      `drill: delete it with scripts/deploy/deploy.sh drill --delete`,
    ].join("\n"));
    return false;
  }
}

async function main(args: readonly string[]): Promise<number> {
  const live = readFileSync(join(ROOT, "wrangler.toml"), "utf8");
  if (args.length === 1 && args[0] === "--delete") {
    if (remove(npxWrangler, live)) return (console.log(`drill: ${NAME} is deleted`), 0);
    return (console.error(`drill: wrangler delete of ${NAME} failed`), 1);
  }
  if (args.length !== 0) return (console.error(USAGE), 2);
  return (await drill(npxWrangler, live)) ? 0 : 1;
}

function started(): boolean {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (started()) process.exitCode = await main(process.argv.slice(2));
