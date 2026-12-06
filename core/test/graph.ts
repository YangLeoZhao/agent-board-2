// A streaming reader of the state graph TLC writes with -dump dot,actionlabels.
// It reads one line at a time and never holds the file.
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { parseState, type TlaState } from "./tla.ts";

export type GraphItem =
  | { readonly kind: "state"; readonly id: string; readonly vars: TlaState; readonly initial: boolean }
  | { readonly kind: "edge"; readonly from: string; readonly to: string; readonly action: string };

const STATE = /^(-?\d+) \[label="(.*)"(,style = filled)?\];?$/;
const EDGE = /^(-?\d+) -> (-?\d+) \[label="([^"]*)",color="[^"]*",fontcolor="[^"]*"\];$/;
// TLC draws one dashed self-loop per state: the stuttering step [Next]_vars
// allows. It is not an action, and the reader drops it.
const STUTTER = /^(-?\d+) -> (-?\d+) \[style="dashed"\];$/;
const FRAME = /^(strict digraph DiskGraph \{|nodesep=[\d.]+;|subgraph cluster_graph \{|color="white";|\{rank = same; [-\d;]*\}|\})$/;

function undot(label: string): string {
  return label.replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c));
}

export interface ReadOptions {
  // false: yield states with empty vars, without parsing their labels.
  readonly parse?: boolean;
}

export async function* readGraph(path: string, opts: ReadOptions = {}): AsyncGenerator<GraphItem> {
  const parse = opts.parse ?? true;
  const lines = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  let n = 0;
  for await (const line of lines) {
    n++;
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
}
