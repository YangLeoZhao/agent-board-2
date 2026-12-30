import { expect, test, vi } from "vitest";
import { hold } from "./load.ts";

// A real wait of another delay: what a held wait has not done by its end, it has not done at all.
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 30));

test("two holds of one delay", async () => {
  const first = hold(7);
  const second = hold(7);
  const ended: string[] = [];
  setTimeout(() => ended.push("a"), 7);
  setTimeout(() => ended.push("b"), 7);
  await pause();
  expect(ended).toEqual([]);

  first();
  await vi.waitFor(() => expect(ended).not.toEqual([]));
  await pause();
  expect(ended).toEqual(["a"]);

  setTimeout(() => ended.push("c"), 7);
  await pause();
  expect(ended).toEqual(["a"]);

  second();
  await vi.waitFor(() => expect([...ended].sort()).toEqual(["a", "b", "c"]));
});

test("one hold takes every wait of its delay, and once let go such a wait is as it was", async () => {
  const release = hold(7);
  const ended: string[] = [];
  setTimeout(() => ended.push("a"), 7);
  setTimeout(() => ended.push("b"), 7);
  await pause();
  expect(ended).toEqual([]);

  release();
  await vi.waitFor(() => expect([...ended].sort()).toEqual(["a", "b"]));
  setTimeout(() => ended.push("c"), 7);
  await vi.waitFor(() => expect(ended).toHaveLength(3));
  expect(ended[2]).toBe("c");

  const cleared = setTimeout(() => ended.push("d"), 7);
  clearTimeout(cleared);
  await pause();
  expect(ended).toHaveLength(3);
});
