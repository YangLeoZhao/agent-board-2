// vi.waitFor waits 60 s unless a test says otherwise, as expect.poll does in vitest.config.ts.
import { vi } from "vitest";

const waitFor = vi.waitFor;
vi.waitFor = ((callback, options) =>
  waitFor(callback, typeof options === "number" ? options : { timeout: 60_000, ...options })) as typeof vi.waitFor;
