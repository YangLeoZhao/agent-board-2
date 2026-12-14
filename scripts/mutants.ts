// The mutant set conformance must report (issue #169): every `name` in each `const MUTANTS = [...]`
// of core/test/*.conformance.ts, read by parsing the type-stripped source. scripts/conformance.sh
// fails unless the run passed a "the check reports a mutant: <name>" test for exactly these names.
import { readdirSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { parseAst } from "vitest/node";

type Node = { type: string; [k: string]: unknown };
const PREFIX = "the check reports a mutant: ";

function walk(node: unknown, visit: (n: Node) => void): void {
  if (Array.isArray(node)) node.forEach((n) => walk(n, visit));
  else if (node !== null && typeof node === "object" && typeof (node as Node).type === "string") {
    visit(node as Node);
    for (const v of Object.values(node)) if (v !== null && typeof v === "object") walk(v, visit);
  }
}

export function declaredMutants(src: string, file = "source"): string[] {
  const names: string[] = [];
  let arrays = 0;
  walk(parseAst(stripTypeScriptTypes(src)), (n) => {
    if (n.type !== "VariableDeclarator" || (n.id as Node).name !== "MUTANTS") return;
    const init = n.init as Node;
    if (init?.type !== "ArrayExpression") throw new Error(`${file}: MUTANTS is not an array literal`);
    arrays++;
    for (const el of init.elements as Node[]) {
      const prop = (el?.properties as Node[] | undefined)?.find((p) => (p.key as Node)?.name === "name");
      const value = prop?.value as Node | undefined;
      if (value?.type !== "Literal" || typeof value.value !== "string") throw new Error(`${file}: a mutant without a literal name`);
      names.push(value.value);
    }
  });
  if (arrays > 1) throw new Error(`${file}: more than one MUTANTS`);
  return names;
}

export function expectedMutants(root: string): string[] {
  const dir = join(root, "core/test");
  return readdirSync(dir).filter((f) => f.endsWith(".conformance.ts")).sort()
    .flatMap((f) => declaredMutants(readFileSync(join(dir, f), "utf8"), f));
}

// Problems with the run's mutant tests against the expected names; empty when every expected
// mutant has a passed test and no other mutant test exists.
export function mutantProblems(expected: readonly string[], tests: readonly { title: string; status: string }[]): string[] {
  const out: string[] = [];
  if (expected.length === 0) out.push("no mutants declared");
  if (new Set(expected).size !== expected.length) out.push("a mutant name is declared twice");
  const ran = tests.filter((t) => t.title.startsWith(PREFIX));
  for (const name of expected) {
    const mine = ran.filter((t) => t.title === PREFIX + name);
    if (mine.length === 0) out.push(`not collected: ${name}`);
    else if (mine.some((t) => t.status !== "passed")) out.push(`not passed: ${name}`);
  }
  for (const t of ran) if (!expected.includes(t.title.slice(PREFIX.length))) out.push(`not declared: ${t.title}`);
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const report = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as { testResults: { assertionResults: { title: string; status: string }[] }[] };
  const tests = report.testResults.flatMap((f) => f.assertionResults);
  const expected = expectedMutants(process.cwd());
  const problems = mutantProblems(expected, tests);
  console.log(`conformance: ${tests.length} tests, ${expected.length - problems.filter((p) => !p.startsWith("not declared")).length} of ${expected.length} declared mutants reported`);
  for (const p of problems) console.log(`conformance: ${p}`);
  process.exit(problems.length === 0 ? 0 : 1);
}
