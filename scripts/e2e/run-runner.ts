// The runner of the local e2e runs: runner/main.ts as a process, on Linux. runner/mac.ts's
// two calls are macOS's (caffeinate, launchctl), so this gives it a host with neither.
import { main, type Os } from "../../runner/main.ts";

const linux: Os = { keepAwake: async () => ({ stop() {} }), launchdLoaded: async () => false };
const stop = new AbortController();
for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => stop.abort());
process.exitCode = await main(process.argv.slice(2), process.env, linux, stop.signal);
