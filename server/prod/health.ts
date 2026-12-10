// The health Worker's main module (wrangler.health.toml). workerd takes every named export
// of a Worker's main module as an entrypoint and refuses one that is not a handler, so the
// Worker is this default export alone, not server/health-worker.ts with its constants.
import healthWorker from "../health-worker.ts";

export default healthWorker;
