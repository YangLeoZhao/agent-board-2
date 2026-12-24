// The owner's page (server/page/board.html) in happy-dom, a DOM without a browser: its inline
// script runs against a fetch that answers the JSON of `reads` by path (a path left out is a
// 401), and a setInterval that keeps its callback, so that a test refreshes by calling it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window, type Element } from "happy-dom";
import { ROOT } from "./workerd.ts";

export const BOARD_HTML = readFileSync(join(ROOT, "server/page/board.html"), "utf8");
export const BOARD_SCRIPT = /<script>([\s\S]*?)<\/script>/.exec(BOARD_HTML)![1]!;
export const BOARD_STYLE = /<style>([^<]*)<\/style>/.exec(BOARD_HTML)![1]!;

export interface Board {
  readonly window: Window;
  readonly document: Window["document"];
  readonly board: Element;
  readonly paths: string[]; // every path the page asked for, in order
  readonly refresh: () => void;
}

export function openBoard(reads: Readonly<Record<string, unknown>>): Board {
  const window = new Window({ url: "http://factory/board" });
  const document = window.document;
  document.body.innerHTML = '<main id="board"></main>';
  const paths: string[] = [];
  const fetch = async (path: string) => {
    paths.push(path);
    return Object.hasOwn(reads, path)
      ? new Response(JSON.stringify(reads[path]), { status: 200, headers: { "content-type": "application/json" } })
      : new Response(JSON.stringify({ error: "not signed in" }), { status: 401, headers: { "content-type": "application/json" } });
  };
  const ticks: (() => void)[] = [];
  const setInterval = (f: () => void) => void ticks.push(f);
  new Function("window", "document", "fetch", "setInterval", BOARD_SCRIPT)(window, document, fetch, setInterval);
  const board = document.getElementById("board")!;
  return { window, document, board, paths, refresh: () => ticks.forEach((f) => f()) };
}
