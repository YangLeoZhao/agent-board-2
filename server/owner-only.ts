// What the builder App may not push (T411): a file under .github/workflows/ is the owner's. A ticket that says it changes
// one is refused at its approval, and a fix the doctor proposes so at its proposal, before any build: else it would be
// built to a refused push and park with `workflow-change`. A ticket says so on a line that begins "Change only" and
// names .github/workflows/ in its first sentence, before any word that takes out. Nothing else counts.

export const WORKFLOWS_REFUSED =
  'this ticket changes a file under .github/workflows/, which the builder may not push: make the change by hand, or edit the ticket\'s line that begins "Change only"';

const WORKFLOWS = ".github/workflows/";
// Blanks and the marks of a list, a quote, a heading or bold may come before "Change only".
const CHANGE_ONLY = /^[ \t\-*>#]*change only\b/i;
// A sentence ends at a full stop before a blank or the line's end: the dots of a path end none.
const SENTENCE_END = /\.(?=[ \t]|$)/;
const TAKES_OUT = /\b(?:no|not|nothing|never|none|except|without|but)\b/i;

export function changesWorkflows(body: string): boolean {
  return body.split("\n").some((raw) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const lead = CHANGE_ONLY.exec(line);
    if (lead === null) return false;
    const sentence = line.slice(lead[0].length).split(SENTENCE_END)[0]!;
    const at = sentence.indexOf(WORKFLOWS);
    return at >= 0 && !TAKES_OUT.test(sentence.slice(0, at));
  });
}
