// Runs the GitHub probes against the sandbox. The two App keys come from the
// environment, set by .github/workflows/probes.yml.
import { fileURLToPath } from "node:url";
import { cli } from "./cli.ts";
import { PROBES } from "./probes/index.ts";

process.exitCode = await cli(process.argv.slice(2), process.env, PROBES, {
  api: "https://api.github.com",
  out: fileURLToPath(new URL(".", import.meta.url)),
  log: (line) => console.log(line),
  mask: (secret) => console.log(`::add-mask::${secret}`),
});
