import { parentPort, workerData } from "node:worker_threads";
import { runSeeds } from "./world.ts";

const { count, startSeed } = workerData as { readonly count: number; readonly startSeed: number };
const summary = await runSeeds(count, { startSeed });
parentPort!.postMessage(summary);
