// The status page's one script. It holds no state: it reads the owner's door
// (server/owner.ts) and draws what it read, and reads again after every command.
// Every text from the server is put in the page as text, never as markup. Cloudflare
// Access in front of the Worker signs each request in: the page holds no credential.
"use strict";

const EVENTS_SHOWN = 5;

// An element with these properties and children; a string child is a text node.
function el(tag, props, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (k === "class") e.className = v;
    else if (k === "data") for (const [d, dv] of Object.entries(v)) e.dataset[d] = dv;
    else e[k] = v;
  }
  for (const c of children) if (c !== null && c !== undefined) e.append(typeof c === "string" ? document.createTextNode(c) : c);
  return e;
}

const say = (kind, text) => {
  const a = document.getElementById("answer");
  a.className = kind;
  a.textContent = text;
};

async function read(path) {
  const res = await fetch(path, { headers: { accept: "application/json" }, cache: "no-store" });
  if (res.status === 401) throw new Error("not signed in");
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json();
}

const plainId = (v) => (Number.isSafeInteger(v) && v > 0 ? String(v) : null);

// ------------------------------------------------------------------ commands

// Whether a command is out. While one is, every command button and Refresh are
// disabled, and a button drawn meanwhile is drawn disabled: one command at a time.
const sending = () => document.body.dataset.sending === "yes";
function setSending(on) {
  document.body.dataset.sending = on ? "yes" : "no";
  for (const b of document.querySelectorAll("button.command, #refresh")) b.disabled = on;
}

// A button that sends one command. Its Idempotency-Key is made when it is drawn, so
// whatever happens the server takes at most one command from it.
function commandButton(label, what, method, path, body) {
  const key = crypto.randomUUID();
  const b = el("button", { type: "button", class: "command", disabled: sending(), data: { command: what } }, label);
  b.addEventListener("click", () => {
    if (b.disabled || sending()) return;
    setSending(true);
    void send(what, key, method, path, body).finally(() => setSending(false));
  });
  return b;
}

// The answer is drawn, then the page is read again, before the next command may go.
async function send(what, key, method, path, body) {
  say("sending", `Sending: ${what}…`);
  let res;
  try {
    res = await fetch(path, {
      method, cache: "no-store",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body),
    });
  } catch (e) {
    say("failed", `No answer to ${what}: ${e.message}. Nothing is known to be done.`);
    return load();
  }
  const answer = await res.json().catch(() => null);
  if (res.status === 200 && answer !== null) say("done", `Done: ${what} (event ${answer.seq}).`);
  else if (res.status === 409 && answer !== null) say("refused", `Refused: ${what}. rejected: ${answer.rejected}; why: ${answer.why ?? "-"}.`);
  else say("failed", `Failed: ${what}: ${res.status} ${answer?.error ?? ""}`);
  return load();
}

// ------------------------------------------------------------------ drawing

function factoryPart(factory, faults) {
  const f = factory.factory;
  const open = faults.faults.filter((x) => x.resolved_seq === null);
  return el("section", { id: "factory" },
    el("h2", {}, "Factory"),
    el("p", { class: "state" }, f.halted ? `Halted: ${f.halt_reason}` : "Running"),
    el("p", { class: "muted" },
      `main ${f.main_sha === null ? "unknown" : f.main_sha.slice(0, 10)}, baseline ${f.baseline}, commit ${typeof factory.commit === "string" ? factory.commit.slice(0, 10) : "unknown"}`),
    Array.isArray(factory.runners) && factory.runners.length > 0
      ? el("p", { class: "runners" }, `runners: ${factory.runners.map((r) => `R${r.id} ${r.name} (${typeof r.version === "string" ? r.version.slice(0, 10) : "unknown"})`).join(", ")}`)
      : null,
    el("div", { class: "actions" },
      f.halted ? commandButton("Resume", "resume", "POST", "/factory/resume", {}) : commandButton("Halt", "halt", "POST", "/factory/halt", {})),
    el("h2", {}, `Faults open: ${open.length}`),
    el("ul", { id: "faults" }, ...open.map((x) => el("li", { class: "fault", data: { fault: String(x.id) } },
      `${x.class} ${x.subject}${x.acked_seq === null ? "" : " (acknowledged)"} `,
      x.detail && typeof x.detail.note === "string" && x.detail.note !== "" ? el("span", { class: "note" }, `${x.detail.note} `) : null,
      typeof x.action === "string" ? el("span", { class: "action" }, `${x.action} `) : null,
      x.acked_seq === null && plainId(x.id) !== null
        ? commandButton("Acknowledge", `acknowledge fault ${x.id}`, "POST", `/faults/${plainId(x.id)}/ack`, {})
        : null))),
  );
}

function prLink(repo, t) {
  if (t.pr_number === null) return "no PR";
  const n = plainId(t.pr_number);
  if (n === null || typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return `PR #${t.pr_number}`;
  return el("a", { href: `https://github.com/${repo}/pull/${n}`, rel: "noreferrer" }, `PR #${n}`);
}

function eventLine(e) {
  const actions = e.actions.length === 0 ? "no actions" : e.actions.join(", ");
  return el("li", {}, `#${e.seq} ${e.kind} by ${e.actor}: ${e.rejected === null ? actions : `rejected (${e.rejected})`}`);
}

const BUSY = ["build", "ci", "review", "owner", "queued", "merge", "merging"];

// What main must hold before the ticket is built, each as text: a line in a file, or the file alone.
function expectsPart(expects) {
  if (!Array.isArray(expects) || expects.length === 0) return [];
  return [
    el("p", { class: "expects-head" }, "Before it is built, main must hold:"),
    el("ul", { class: "expects" }, ...expects.map((x) => el("li", {}, x.text === null ? `the file ${x.path}` : `"${x.text}" in ${x.path}`))),
  ];
}

function ticketPart(repo, read) {
  const t = read.ticket;
  const id = plainId(t.id);
  const w = t.waiting;
  // The hash sent is the one read with the title, body, lane, hard mark and lists drawn here: approve approves exactly what is shown.
  const actions = [];
  if (id !== null && w.on === "owner:approve") actions.push(commandButton("Approve", `approve T${id}`, "POST", `/tickets/${id}/approve`, { spec_hash: t.spec_hash }));
  if (id !== null && BUSY.includes(t.phase)) actions.push(commandButton("Stop", `stop T${id}`, "POST", `/tickets/${id}/stop`, {}));
  return el("li", { class: "ticket", data: { ticket: String(t.id) } },
    el("h2", {}, `T${t.id} `, el("span", { class: "title" }, t.title)),
    el("p", {},
      el("span", { class: "phase" }, t.phase), " · waiting on ",
      el("span", { class: "waiting" }, w.detail === null ? w.on : `${w.on} (${w.detail})`),
      " · ", el("span", { class: "lane" }, `lane ${t.lane}`),
      ...(t.hard === true ? [" · ", el("span", { class: "hard" }, "hard")] : []),
      ...(t.after.length > 0 ? [" · ", el("span", { class: "after" }, `comes after ${t.after.map((d) => `T${d}`).join(", ")}`)] : [])),
    el("p", { class: "muted budgets" }, `rework ${t.work_used}/${t.max_work}, retries ${t.env_used}/${t.max_env} · `, prLink(repo, t)),
    el("pre", { class: "body" }, t.body),
    ...expectsPart(t.expects),
    el("ul", { class: "events" }, ...read.events.slice(-EVENTS_SHOWN).reverse().map(eventLine)),
    el("div", { class: "actions" }, ...actions),
  );
}

// ------------------------------------------------------------------ reading

let reading = 0; // only the newest read is drawn

async function load() {
  const mine = ++reading;
  const main = document.getElementById("main");
  try {
    const [factory, faults, list] = await Promise.all([read("/factory"), read("/faults?open=1"), read("/tickets")]);
    const ids = list.tickets.map((t) => plainId(t.id)).filter((x) => x !== null);
    const tickets = await Promise.all(ids.map((id) => read(`/tickets/${id}?events=${EVENTS_SHOWN}`)));
    if (mine !== reading) return;
    main.replaceChildren(
      factoryPart(factory, faults),
      el("section", {}, el("h2", {}, `Tickets: ${tickets.length}`), el("ul", { id: "tickets" }, ...tickets.map((r) => ticketPart(factory.repo, r)))),
    );
  } catch (e) {
    if (mine !== reading) return;
    main.replaceChildren(el("p", { class: "failed" }, `Could not read the factory: ${e.message}`));
  }
}

document.getElementById("refresh").addEventListener("click", () => {
  if (!sending()) void load();
});
void load();
