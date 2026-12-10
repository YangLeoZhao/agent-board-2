// The part of TOML that wrangler.toml and wrangler.health.toml use: tables, arrays of
// tables, and keys whose values are strings, numbers, booleans or arrays of strings.
// Anything else throws, so a config this cannot read fails the test that reads it.
export type Toml = Record<string, unknown>;

export function parseToml(text: string): Toml {
  const root: Toml = {};
  let at: Toml = root;
  for (const [i, raw] of text.split("\n").entries()) {
    const line = raw.replace(/\s+#[^"]*$|^#.*$/, "").trim();
    if (line === "") continue;
    let m: RegExpExecArray | null;
    if ((m = /^\[\[([\w.]+)\]\]$/.exec(line))) {
      const list = ((root[m[1]!] as Toml[] | undefined) ?? (root[m[1]!] = [])) as Toml[];
      list.push((at = {}));
    } else if ((m = /^\[([\w.]+)\]$/.exec(line))) {
      at = (root[m[1]!] as Toml | undefined) ?? (root[m[1]!] = {}) as Toml;
    } else if ((m = /^(\w+) = (.+)$/.exec(line))) {
      at[m[1]!] = JSON.parse(m[2]!);
    } else {
      throw new Error(`line ${i + 1}: not read: ${raw}`);
    }
  }
  return root;
}
