// The scenarios against the deployment, run by Leo on the Mac from his own account:
//
//   FACTORY_URL=https://agent-board-2.<subdomain>.workers.dev FACTORY_TOKEN_FILE=~/.factory/owner-token \
//   E2E_SANDBOX_CLONE=~/factory-sandbox node scripts/e2e/main.ts all --times 3
//
// `all` or scenario ids (6.1 6.3 ...). Each run's log and snapshots go to ~/.factory/e2e/.
// Every round ends by replaying the run's events to the same end state (replay.ts). It needs
// `gh` signed in as Leo, push access in the sandbox clone, sudo for launchctl (6.3: the password
// is asked for once, at the start), and `npx wrangler@4.116.0 login` in this checkout (6.8).
// Each scenario starts only with a runner online. Exit 0 only if every run passed.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDeployedRepo, checkRehearsalRepo, RealWorld } from "./real.ts";
import { runnerOnline } from "./scenarios/common.ts";
import { SCENARIOS } from "./scenarios/index.ts";
import { counted } from "./world.ts";

export function checkDependencies(root: string): string | null {
  return existsSync(join(root, "node_modules")) ? null : "e2e: node_modules is missing; run `npm ci` first";
}

export function parseArgs(args: readonly string[]): { ids: string[]; times: number } {
  const t = args.indexOf("--times");
  const times = t === -1 ? 1 : Number(args[t + 1]);
  const ids = t === -1 ? [...args] : args.filter((_, i) => i !== t && i !== t + 1);
  const known = SCENARIOS.map((s) => s.id);
  const chosen = ids.length === 0 || ids.includes("all") ? known : ids;
  const bad = ids.filter((id) => id !== "all" && !known.includes(id));
  if (bad.length > 0 || !Number.isInteger(times) || times < 1) throw new Error(`usage: main.ts [all | ${known.join(" ")}] [--times n]; unknown: ${bad.join(" ")}`);
  return { ids: chosen, times };
}

async function main(): Promise<number> {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const missing = checkDependencies(root);
  if (missing !== null) {
    console.error(missing);
    return 1;
  }
  const configText = readFileSync(join(root, "factory.deploy.json"), "utf8");
  const repo = JSON.parse(configText).repo?.name;
  const refused = checkRehearsalRepo(typeof repo === "string" ? repo : "");
  if (refused !== null) {
    console.error(refused);
    return 1;
  }
  const { envFor, replays, snapshotOf } = await import("./replay.ts");
  const { ids, times } = parseArgs(process.argv.slice(2));
  const need = (k: string) => process.env[k] ?? (() => { throw new Error(`${k} must be set`); })();
  const dir = join(homedir(), ".factory", "e2e", new Date().toISOString().replace(/[:.]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const logFile = join(dir, "run.log");
  const w = new RealWorld({
    url: need("FACTORY_URL").replace(/\/+$/, ""), token: readFileSync(need("FACTORY_TOKEN_FILE"), "utf8").trim(),
    repo: JSON.parse(configText).repo.name, clone: need("E2E_SANDBOX_CLONE"), checkout: root, configText,
    log: (l) => (console.log(l), appendFileSync(logFile, `${l}\n`)),
  });
  const remote = await checkDeployedRepo(w.owner);
  if (remote.refuse !== null) {
    w.log(remote.refuse);
    return 1;
  }
  const probes = w.probesRunning();
  if (probes.stale !== null) w.log(probes.stale);
  if (probes.refuse !== null) {
    w.log(probes.refuse);
    return 1;
  }
  // The timer behind `sudo` never keeps the process alive; every scenario's and replay's failure is caught below.
  let sudo = { stop() {} };
  try {
    if (ids.includes("6.3")) sudo = w.holdSudo();
  } catch (e) {
    w.log(`e2e: sudo -v failed, and §6.3 needs it to kill the runner: ${(e as Error).message}`);
    return 1;
  }
  const rules = w.reviewRules();
  w.log(`main's review rules: ${rules}`);
  const deployed = remote.commit;
  const head = w.checkoutCommit();
  w.log(`commits: deployed ${deployed ?? "unknown"}, checkout HEAD ${head}${deployed !== null && deployed !== head ? " (differs — §6.8 will upgrade the server)" : ""}`);
  // The replay check starts from the factory as this run finds it: the events after are the deployed code's.
  const start = await snapshotOf(w.owner);
  writeFileSync(join(dir, "snapshot-start.json"), JSON.stringify(start));
  let failed = 0;
  for (let round = 1; round <= times; round++) {
    for (const s of SCENARIOS.filter((x) => ids.includes(x.id))) {
      counted.asserts = 0;
      try {
        await runnerOnline(w);
        await s.run(w);
        if (counted.asserts !== s.asserts) throw new Error(`made ${counted.asserts} assertions, the scenario declares ${s.asserts}`);
        w.log(`PASS §${s.id} ${s.title} (round ${round})`);
      } catch (e) {
        failed++;
        w.log(`FAIL §${s.id} ${s.title} (round ${round}): ${(e as Error).message}`);
      }
    }
    // The snapshots replayed are the ones saved, to replay again later. A failure to read or
    // replay them is this round's, and the next round still runs.
    try {
      const end = await snapshotOf(w.owner);
      writeFileSync(join(dir, `snapshot-round-${round}.json`), JSON.stringify(end));
      const x = replays(envFor(configText), start, end);
      w.log(`replays: ${x.events} events since seq ${start.seq}, ${x.tickets} tickets, the same end state`);
    } catch (e) {
      failed++;
      w.log(`REPLAY FAILED (round ${round}): ${(e as Error).message}`);
    }
  }
  sudo.stop();
  const after = w.reviewRules();
  if (after !== rules) {
    failed++;
    w.log(`MAIN'S REVIEW RULES CHANGED during the run: ${rules} before, ${after} after`);
  }
  w.log(`${failed === 0 ? "all passed" : `${failed} failed`}; logs in ${dir}`);
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main();
