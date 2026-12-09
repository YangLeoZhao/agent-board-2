// The one place that decides which browser the page's test drives: the Chromium bundled
// with playwright-core, if it is installed and launches, else the machine's Chrome (CI's
// runner image has one). With CI set, no browser is a failure that names each attempt;
// elsewhere it is one line on stderr, and the reason is the page's tests' skip.
import { existsSync } from "node:fs";
import { chromium, type Browser, type LaunchOptions } from "playwright-core";

export interface Finder {
  readonly ci: boolean;
  readonly bundled: string; // where playwright-core's Chromium would be
  readonly has: (path: string) => boolean;
  readonly launch: (o: LaunchOptions) => Promise<Browser>;
  readonly say: (line: string) => void;
}

// GitHub sets CI=true.
export const ciSet = (v: string | undefined): boolean => v !== undefined && !["", "0", "false"].includes(v.toLowerCase());

export const here: Finder = {
  ci: ciSet(process.env.CI),
  bundled: chromium.executablePath(),
  has: existsSync,
  launch: (o) => chromium.launch(o),
  say: (line) => void process.stderr.write(`${line}\n`),
};

// The browser, or why there is none.
export async function launchBrowser(f: Finder = here): Promise<Browser | string> {
  const failed: string[] = [];
  const tries: [string, LaunchOptions | null][] = [
    [`playwright-core's Chromium at ${f.bundled}`, f.has(f.bundled) ? {} : null],
    ["the installed Google Chrome (channel \"chrome\")", { channel: "chrome" }],
  ];
  for (const [what, options] of tries) {
    if (options === null) {
      failed.push(`${what}: not installed`);
      continue;
    }
    try {
      return await f.launch(options);
    } catch (e) {
      failed.push(`${what}: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  const line = `no browser for the status page's test. ${failed.join("; ")}`;
  if (f.ci) throw new Error(line);
  f.say(`SKIPPED server/page.test.ts: ${line}`);
  return line;
}
