// §6.9's merge around the factory approves and merges only the update it asked for (#207): a green head that
// is not that update (a merge of the freed head and main) stops it before any approval.
import { expect, test } from "vitest";
import type { Ticket } from "./owner.ts";
import { mergeAround } from "./scenarios/s9-outside.ts";
import type { World } from "./world.ts";

function world(parents: string[]) {
  const calls: string[] = [];
  const tickets = [
    { id: 4, head_sha: "freed", ci: "pass", up_to_date: false },
    { id: 4, head_sha: "next", ci: "pass", up_to_date: true },
  ];
  const owner = {
    halt: async () => void calls.push("halt"),
    resume: async () => void calls.push("resume"),
    until: async (_id: number, _what: string, done: (t: Ticket) => boolean) => tickets.find((t) => done(t as unknown as Ticket)) as unknown as Ticket,
  };
  const w = {
    owner, patienceMs: 1000, log: () => {},
    push: async () => "freed",
    mainSha: async () => "main",
    updatePr: async (_pr: number, head: string) => void calls.push(`update ${head}`),
    parents: async () => parents,
    approvePr: async (_pr: number, sha: string) => void calls.push(`approve ${sha}`),
    mergePr: async (_pr: number, sha: string) => (calls.push(`merge ${sha}`), "m"),
  } as unknown as World;
  return { w, calls };
}
const held = { id: 4, branch: "factory/T4-1", pr_number: 9 } as unknown as Ticket;

test("the update's own result is approved and merged", async () => {
  const { w, calls } = world(["freed", "main"]);
  expect(await mergeAround(w, held)).toBe(true);
  expect(calls).toEqual(["halt", "update freed", "approve next", "merge next", "resume"]);
});

test("a green head that is not the update is neither approved nor merged", async () => {
  const { w, calls } = world(["someone-else", "freed"]);
  await expect(mergeAround(w, held)).rejects.toThrow("T4: next is not the update of freed with main main (parents someone-else, freed); nothing approved");
  expect(calls).toEqual(["halt", "update freed", "resume"]);
});
