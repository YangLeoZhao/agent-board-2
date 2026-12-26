// The local stack binds the port it names, with no moment for another process to take it (#378),
// and a restart of the server keeps that address, which the runner's settings name.
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { Server } from "node:net";
import { Miniflare } from "miniflare";
import { expect, test, vi } from "vitest";
import { LocalStack } from "./local.ts";

test("another process that takes each port closed on 127.0.0.1 does not stop the stack, and a restart keeps its address", async () => {
  const close = Server.prototype.close;
  const taken: Server[] = [];
  // The other process: as soon as a server on 127.0.0.1 lets its port go, it listens there itself.
  const spy = vi.spyOn(Server.prototype, "close").mockImplementation(function (this: Server, cb?: (err?: Error) => void) {
    const a = this.address();
    if (a === null || typeof a === "string" || a.address !== "127.0.0.1") return close.call(this, cb);
    return close.call(this, (err?: Error) => {
      const s = new Server();
      taken.push(s);
      s.once("error", () => cb?.(err));
      s.listen(a.port, "127.0.0.1", () => cb?.(err));
    });
  });
  let stack: LocalStack | null = null;
  try {
    stack = await LocalStack.start();
    spy.mockRestore();
    expect((await fetch(`${stack.url}/healthz`)).status).toBe(200);
    const url = stack.url;
    await stack.restartServer();
    expect(stack.url).toBe(url);
    expect((await fetch(`${stack.url}/healthz`)).status).toBe(200);
  } finally {
    spy.mockRestore();
    await stack?.close();
    await Promise.all(taken.map((s) => new Promise<void>((r) => s.close(() => r()))));
  }
}, 60_000);

test("a close whose server stop throws still ends the fake GitHub and removes the directory, and rejects with that error", async () => {
  const stack = await LocalStack.start();
  const dispose = Miniflare.prototype.dispose;
  const spy = vi.spyOn(Miniflare.prototype, "dispose").mockImplementation(async function (this: Miniflare) {
    await dispose.call(this);
    throw new Error("cannot stop");
  });
  try {
    await fetch(stack.gh.url);
    await expect(stack.close()).rejects.toThrow("cannot stop");
    expect(existsSync(stack.dir)).toBe(false);
    await expect(fetch(stack.gh.url)).rejects.toThrow();
  } finally {
    spy.mockRestore();
  }
}, 60_000);

type Runners = { runner: ChildProcess | null; second: ChildProcess | null };

test("a close after the runner died of a signal returns and removes the directory", async () => {
  const stack = await LocalStack.start();
  const runner = (stack as unknown as Runners).runner!;
  const exit = new Promise((r) => runner.once("exit", r));
  runner.kill("SIGKILL");
  await exit;
  await stack.close();
  expect(existsSync(stack.dir)).toBe(false);
}, 60_000);

test("a close with a second runner stops both runners", async () => {
  const stack = await LocalStack.start();
  await stack.startSecondRunner();
  const { runner, second } = stack as unknown as Runners;
  try {
    await stack.close();
    expect(runner!.signalCode).toBe("SIGKILL");
    expect(second!.signalCode).toBe("SIGKILL");
  } finally {
    second!.kill("SIGKILL");
  }
}, 60_000);
