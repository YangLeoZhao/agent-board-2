// A streaming reader of the state graph TLC writes with -dump dot,actionlabels.
// It reads one line at a time and never holds the file.
import { createReadStream, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { parseState, type TlaState } from "./tla.ts";

export const graphExists = (path: string): boolean => existsSync(path);

export type GraphItem =
  | { readonly kind: "state"; readonly id: string; readonly vars: TlaState; readonly initial: boolean }
  | { readonly kind: "edge"; readonly from: string; readonly to: string; readonly action: string };

const STATE = /^(-?\d+) \[label="(.*)"(,style = filled)?\];?$/;
const EDGE = /^(-?\d+) -> (-?\d+) \[label="([^"]*)",color="[^"]*",fontcolor="[^"]*"\];$/;
// With PROPERTIES in the config, TLC draws a dashed, unlabelled self-loop on
// every state: the stuttering step. It is not an action; the reader drops it.
const STUTTER = /^(-?\d+) -> (-?\d+) \[style="dashed"\];$/;
const FRAME = /^(strict digraph DiskGraph \{|nodesep=[\d.]+;|subgraph cluster_graph \{|color="white";|\{rank = same; [-\d;]*\}|\})$/;

// Undo the dot escapes: \\ \" and \n.
function undot(label: string): string {
  let out = "";
  let from = 0;
  for (let i = label.indexOf("\\"); i !== -1; i = label.indexOf("\\", from)) {
    const c = label[i + 1];
    out += label.slice(from, i) + (c === "n" ? "\n" : (c ?? ""));
    from = i + 2;
  }
  return out + label.slice(from);
}

export interface ReadOptions {
  // false: yield states with empty vars, without parsing their labels.
  readonly parse?: boolean;
}

export async function* readGraph(path: string, opts: ReadOptions = {}): AsyncGenerator<GraphItem> {
  const parse = opts.parse ?? true;
  const lines = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  let n = 0;
  let closed = false;
  for await (const line of lines) {
    n++;
    if (line === "}") closed = true;
    let m: RegExpExecArray | null;
    if ((m = STATE.exec(line))) {
      const vars = parse ? parseState(undot(m[2]!)) : new Map();
      yield { kind: "state", id: m[1]!, vars, initial: m[3] !== undefined };
    } else if ((m = EDGE.exec(line))) {
      yield { kind: "edge", from: m[1]!, to: m[2]!, action: m[3]! };
    } else if ((m = STUTTER.exec(line))) {
      if (m[1] !== m[2]) throw new Error(`${path}:${n}: an unlabelled edge that is not a self-loop: ${line}`);
    } else if (!FRAME.test(line)) {
      throw new Error(`${path}:${n}: not a line of TLC's state graph: ${line.slice(0, 200)}`);
    }
  }
  if (n > 0 && !closed) {
    throw new Error(`${path}: truncated graph (missing closing '}')`);
  }
}
