// Runs the GitHub probes against the sandbox:
//   node scripts/github-probes/main.ts [all | <probe name>]
// The two App keys come from the environment, set by .github/workflows/probes.yml.
// The ids are not secret; they are in research/setup-record.md.
import { fileURLToPath } from "node:url";
import { PROBES } from "./probes/index.ts";
import { runProbes, select } from "./run.ts";

const key = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const results = await runProbes(
  {
    api: "https://api.github.com",
    repo: "YangLeoZhao/factory-sandbox",
    run: Date.now().toString(36),
    apps: {
      builder: { name: "builder", id: "6086318", installation: "189734175", key: key("PROBE_BUILDER_APP_KEY") },
      reviewer: { name: "reviewer", id: "6086491", installation: "189738916", key: key("PROBE_REVIEWER_APP_KEY") },
    },
    out: fileURLToPath(new URL(".", import.meta.url)),
    log: (line) => console.log(line),
    mask: (secret) => console.log(`::add-mask::${secret}`),
  },
  select(PROBES, process.argv[2] ?? "all"),
);
process.exitCode = results.every((r) => r.status === "pass" || r.status === "answered") ? 0 : 1;
