// TLA+ values as TLC prints them, and a parser for a printed state.

export type TlaValue =
  | number
  | string
  | boolean
  | { readonly t: "mv"; readonly name: string } // a model value
  | { readonly t: "set"; readonly items: readonly TlaValue[] }
  | { readonly t: "seq"; readonly items: readonly TlaValue[] }
  | { readonly t: "rec"; readonly fields: ReadonlyMap<string, TlaValue> }
  | { readonly t: "fn"; readonly pairs: readonly (readonly [TlaValue, TlaValue])[] };

export type TlaState = ReadonlyMap<string, TlaValue>;

type Tok = { kind: "num"; v: number } | { kind: "str"; v: string } | { kind: "id"; v: string } | { kind: "op"; v: string };

const OPS2 = new Set(["/\\", "<<", ">>", ":>", "@@", ".."]);
const OPS1 = new Set(["{", "}", "(", ")", "[", "]", ",", "="]);
const isSpace = (c: number) => c === 32 || c === 10 || c === 9 || c === 13;
const isDigit = (c: number) => c >= 48 && c <= 57;
const isIdent = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || isDigit(c);

// A hand-written scanner: the conformance check runs it on every state twice.
function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  const n = src.length;
  let i = 0;
  while (i < n) {
    const c = src.charCodeAt(i);
    if (isSpace(c)) {
      i++;
    } else if (isDigit(c) || (c === 45 && isDigit(src.charCodeAt(i + 1)))) {
      let j = i + 1;
      while (isDigit(src.charCodeAt(j))) j++;
      out.push({ kind: "num", v: Number(src.slice(i, j)) });
      i = j;
    } else if (c === 34) {
      let j = i + 1, esc = false;
      for (; j < n && src.charCodeAt(j) !== 34; j++) if (src.charCodeAt(j) === 92) (esc = true), j++;
      if (j >= n) throw new Error(`TLA+: unterminated string at ${i}`);
      const body = src.slice(i + 1, j);
      out.push({ kind: "str", v: esc ? body.replace(/\\(.)/g, (_, x: string) => (x === "n" ? "\n" : x)) : body });
      i = j + 1;
    } else if (isIdent(c)) {
      let j = i + 1;
      while (isIdent(src.charCodeAt(j))) j++;
      out.push({ kind: "id", v: src.slice(i, j) });
      i = j;
    } else if (src.startsWith("|->", i)) {
      out.push({ kind: "op", v: "|->" });
      i += 3;
    } else if (OPS2.has(src.slice(i, i + 2))) {
      out.push({ kind: "op", v: src.slice(i, i + 2) });
      i += 2;
    } else if (OPS1.has(src[i]!)) {
      out.push({ kind: "op", v: src[i]! });
      i++;
    } else {
      throw new Error(`TLA+: cannot read at ${i}: ${src.slice(i, i + 40)}`);
    }
  }
  return out;
}

class Parser {
  private i = 0;
  private readonly toks: Tok[];
  constructor(toks: Tok[]) {
    this.toks = toks;
  }

  private peek(): Tok | undefined {
    return this.toks[this.i];
  }
  private isOp(v: string): boolean {
    const t = this.peek();
    return t !== undefined && t.kind === "op" && t.v === v;
  }
  private expect(v: string): void {
    if (!this.isOp(v)) throw new Error(`TLA+: expected '${v}' at token ${this.i}, got ${JSON.stringify(this.peek())}`);
    this.i++;
  }
  done(): boolean {
    return this.i === this.toks.length;
  }

  // A list of items separated by commas, up to the closing token.
  private list<T>(close: string, item: () => T): T[] {
    const out: T[] = [];
    if (this.isOp(close)) {
      this.i++;
      return out;
    }
    for (;;) {
      out.push(item());
      if (this.isOp(",")) this.i++;
      else break;
    }
    this.expect(close);
    return out;
  }

  value(): TlaValue {
    const t = this.peek();
    if (t === undefined) throw new Error("TLA+: unexpected end of value");
    this.i++;
    if (t.kind === "num") {
      if (this.isOp("..")) {
        this.i++;
        const hi = this.value();
        if (typeof hi !== "number") throw new Error("TLA+: bad interval");
        const items: number[] = [];
        for (let n = t.v; n <= hi; n++) items.push(n);
        return { t: "set", items };
      }
      return t.v;
    }
    if (t.kind === "str") return t.v;
    if (t.kind === "id") {
      if (t.v === "TRUE") return true;
      if (t.v === "FALSE") return false;
      return { t: "mv", name: t.v };
    }
    switch (t.v) {
      case "{":
        return { t: "set", items: this.list("}", () => this.value()) };
      case "<<":
        return { t: "seq", items: this.list(">>", () => this.value()) };
      case "[": {
        const fields = new Map<string, TlaValue>();
        this.list("]", () => {
          const k = this.peek();
          if (k?.kind !== "id") throw new Error("TLA+: expected a record field name");
          this.i++;
          this.expect("|->");
          fields.set(k.v, this.value());
        });
        return { t: "rec", fields };
      }
      case "(": {
        // (k1 :> v1 @@ k2 :> v2 @@ ...)
        const pairs: (readonly [TlaValue, TlaValue])[] = [];
        for (;;) {
          const k = this.value();
          this.expect(":>");
          pairs.push([k, this.value()]);
          if (this.isOp("@@")) this.i++;
          else break;
        }
        this.expect(")");
        return { t: "fn", pairs };
      }
    }
    throw new Error(`TLA+: unexpected '${t.v}'`);
  }

  // /\ x = v /\ y = w ...  (TLC leaves out the /\ when there is one variable)
  state(): Map<string, TlaValue> {
    const vars = new Map<string, TlaValue>();
    while (!this.done()) {
      if (this.isOp("/\\")) this.i++;
      const name = this.peek();
      if (name?.kind !== "id") throw new Error(`TLA+: expected a variable name, got ${JSON.stringify(name)}`);
      this.i++;
      this.expect("=");
      if (vars.has(name.v)) throw new Error(`TLA+: variable ${name.v} appears twice`);
      vars.set(name.v, this.value());
    }
    return vars;
  }
}

export function parseValue(src: string): TlaValue {
  const p = new Parser(tokenize(src));
  const v = p.value();
  if (!p.done()) throw new Error(`TLA+: trailing input after value: ${src}`);
  return v;
}

export function parseState(src: string): Map<string, TlaValue> {
  return new Parser(tokenize(src)).state();
}

// --- helpers for decoders ---

export function mvName(v: TlaValue | undefined): string {
  if (typeof v === "object" && v.t === "mv") return v.name;
  throw new Error(`TLA+: expected a model value, got ${JSON.stringify(v)}`);
}

export function num(v: TlaValue | undefined): number {
  if (typeof v === "number") return v;
  throw new Error(`TLA+: expected a number, got ${JSON.stringify(v)}`);
}

export function str(v: TlaValue | undefined): string {
  if (typeof v === "string") return v;
  throw new Error(`TLA+: expected a string, got ${JSON.stringify(v)}`);
}

export function bool(v: TlaValue | undefined): boolean {
  if (typeof v === "boolean") return v;
  throw new Error(`TLA+: expected a boolean, got ${JSON.stringify(v)}`);
}

export function setItems(v: TlaValue | undefined): readonly TlaValue[] {
  if (typeof v === "object" && v.t === "set") return v.items;
  throw new Error(`TLA+: expected a set, got ${JSON.stringify(v)}`);
}

export function seqItems(v: TlaValue | undefined): readonly TlaValue[] {
  if (typeof v === "object" && v.t === "seq") return v.items;
  throw new Error(`TLA+: expected a sequence, got ${JSON.stringify(v)}`);
}

export function recField(v: TlaValue | undefined, field: string): TlaValue {
  if (typeof v === "object" && v.t === "rec") {
    const f = v.fields.get(field);
    if (f !== undefined) return f;
  }
  throw new Error(`TLA+: expected a record with field ${field}, got ${JSON.stringify(v)}`);
}

// A function whose domain is model values, as a record keyed by their names.
export function fnByName<T>(v: TlaValue | undefined, value: (x: TlaValue) => T): Record<string, T> {
  if (typeof v === "object" && v.t === "fn") {
    const out: Record<string, T> = {};
    for (const [k, x] of v.pairs) out[mvName(k)] = value(x);
    return out;
  }
  throw new Error(`TLA+: expected a function, got ${JSON.stringify(v)}`);
}
