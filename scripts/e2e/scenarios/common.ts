// What the scenarios share: a ticket created and approved, and the spec actions its log holds.
import type { Owner, Ticket } from "../owner.ts";
import type { Plan, World } from "../world.ts";

let n = 0;
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;

// A file no earlier ticket or round made: a build asked for one already on main changes nothing,
// opens no PR, and spends rework (BuildNoChange). `dir` is "owned" for the owner's paths.
export function fresh(name: string, dir = "e2e"): { path: string; text: string; words: string } {
  const path = `${dir}/${name}-${RUN}-${++n}.txt`;
  return { path, text: `${name}\n`, words: `Add a file \`${path}\` containing exactly the line \`${name}\`. Change nothing else.` };
}

// A ticket for one scenario: its words, the scripted agent's plan, approved at once.
// How many tickets the scenarios have made: the replay must give back every one of them.
export const made = { tickets: 0 };

export async function approved(w: World, scenario: string, words: string, plan: Plan): Promise<number> {
  made.tickets++;
  const id = await w.owner.create(`e2e ${scenario}.${++n}: ${words.split(".")[0]!.slice(0, 60)}`, w.body(words, plan));
  await w.owner.approve(id);
  return id;
}

// Every spec action the ticket's taken events carry, in order.
export async function actions(o: Owner, id: number): Promise<string[]> {
  return (await o.events(id)).filter((e) => e.rejected === null).flatMap((e) => [...e.actions]);
}

export const waitingOn = (o: Owner, id: number, on: string, ms: number): Promise<Ticket> => o.until(id, `waiting on ${on}`, (t) => t.waiting.on === on, ms);

export async function eventually(what: string, holds: () => Promise<boolean>, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!(await holds())) {
    if (Date.now() > end) throw new Error(`not seen after ${ms} ms: ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

// A branch's CI rule file, as the agent writes it (scripts/e2e/agent.ts).
export const ciRuleFile = (ticket: number) => `.e2e/ci/T${ticket}`;
