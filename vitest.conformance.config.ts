// The conformance tests read TLC's state graphs, which scripts/tlc-graph.sh writes.
import { defineConfig } from "vitest/config";

export default defineConfig({ test: { include: ["core/test/*.conformance.ts"], testTimeout: 600_000 } });
