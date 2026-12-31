// The modules `npm test -- --changed` model-checks (T407): those whose files under spec/ changed and
// those that use one of them by EXTENDS or INSTANCE, also through others. spec/<M>.tla, spec/<M>.cfg
// and spec/<M>.*.cfg are files of module <M>, whether changed, new or deleted. Any other path under
// spec/, or a spec with EXTENDS or INSTANCE and no name after it, and it cannot tell: every config.
// A module that is there and that no config checks, neither its own nor a user's, is an error.
//
//   node scripts/spec-modules.ts < paths, each ended by a NUL
//
// prints one module to a line, sorted, or `all`; an error is one line on stderr and exit code 1.
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { blank } from "./configs.ts";

const NAME = "[A-Za-z0-9_]+";
const LIST = new RegExp(`^\\s*${NAME}(?:\\s*,\\s*${NAME})*`);
const ONE = new RegExp(`^\\s*${NAME}`);
const FILE = new RegExp(`^spec/(${NAME})(?:\\.tla|\\.cfg|\\.[^/]+\\.cfg)$`);
const SPEC = new RegExp(`^${NAME}\\.tla$`);

// The modules a spec names after EXTENDS (a list, which may run over lines) and INSTANCE, sorted,
// comments and strings apart; null if an EXTENDS or an INSTANCE has no name after it.
export function used(text: string): string[] | null {
  const code = blank(text, true);
  const names = new Set<string>();
  for (const [word, after] of [["EXTENDS", LIST], ["INSTANCE", ONE]] as const) {
    for (const m of code.matchAll(new RegExp(`\\b${word}\\b`, "g"))) {
      const rest = code.slice(m.index + word.length);
      const found = after.exec(rest)?.[0];
      if (found === undefined || /^\s*,/.test(rest.slice(found.length))) return null;
      for (const n of found.split(",")) names.add(n.trim());
    }
  }
  return [...names].sort();
}

// What to check for these changed paths under root: the modules, sorted, each with a config, or "all".
export function modulesToCheck(changed: readonly string[], root: string): string[] | "all" {
  const seeds = new Set<string>();
  for (const p of changed) {
    if (!p.startsWith("spec/")) continue;
    const m = FILE.exec(p);
    if (m === null) return "all";
    seeds.add(m[1]!);
  }
  if (seeds.size === 0) return [];
  const files = readdirSync(join(root, "spec"));
  const specs = new Set(files.filter((f) => SPEC.test(f)).map((f) => f.slice(0, -".tla".length)));
  const configs = new Set(files.filter((f) => f.endsWith(".cfg")).map((f) => f.split(".")[0]!));
  const users = new Map<string, Set<string>>();
  for (const s of specs) {
    const names = used(readFileSync(join(root, "spec", `${s}.tla`), "utf8"));
    if (names === null) return "all";
    for (const n of names) users.set(n, (users.get(n) ?? new Set()).add(s));
  }
  // The modules that use these, directly or through others.
  const usersOf = (from: Iterable<string>): Set<string> => {
    const found = new Set<string>();
    const queue = [...from];
    while (queue.length > 0) {
      for (const u of users.get(queue.pop()!) ?? []) {
        if (!found.has(u)) {
          found.add(u);
          queue.push(u);
        }
      }
    }
    return found;
  };
  const chosen = new Set([...seeds, ...usersOf(seeds)]);
  for (const m of [...chosen].sort()) {
    if (specs.has(m) && !configs.has(m) && ![...usersOf([m])].some((u) => configs.has(u))) {
      throw new Error(`spec/${m}.tla: no config checks it: give it a spec/${m}.cfg`);
    }
  }
  return [...chosen].filter((m) => configs.has(m)).sort();
}

// Compared as real file URLs, so a path through a symbolic link or with a space still runs.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    if (process.argv.length > 2) throw new Error("usage: node scripts/spec-modules.ts < paths, each ended by a NUL");
    const paths = readFileSync(0, "utf8").split("\0");
    if (paths.pop() !== "") throw new Error("spec-modules.ts: a path not ended by a NUL");
    const out = modulesToCheck(paths, process.cwd());
    process.stdout.write(out === "all" ? "all\n" : out.map((m) => `${m}\n`).join(""));
  } catch (e) {
    console.error((e instanceof Error ? e.message : String(e)).replace(/\s*\n\s*/g, " "));
    process.exit(1);
  }
}
