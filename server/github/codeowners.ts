// GitHub CODEOWNERS parser and path matcher.
// Always evaluated against CODEOWNERS read from `main`, never from a PR branch.

export const CODEOWNERS_PATHS = [
  ".github/CODEOWNERS",
  "CODEOWNERS",
  "docs/CODEOWNERS",
] as const;

export interface CodeownersRule {
  readonly pattern: string;
  readonly owners: readonly string[];
  readonly match: (path: string) => boolean;
}

function escapeRegex(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

// Convert a single gitignore/CODEOWNERS glob fragment to regex source.
// `*` matches any non-`/` sequence; `?` matches one non-`/`; `**` crosses `/`.
function globToRegexSource(glob: string): string {
  let out = "";
  let i = 0;
  while (i < glob.length) {
    if (glob[i] === "\\" && i + 1 < glob.length) {
      out += escapeRegex(glob[i + 1]!);
      i += 2;
      continue;
    }
    if (glob[i] === "*" && glob[i + 1] === "*") {
      const prevSlash = i === 0 || glob[i - 1] === "/";
      const nextSlash = i + 2 === glob.length || glob[i + 2] === "/";
      if (prevSlash && nextSlash) {
        if (i + 2 < glob.length && glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
        continue;
      }
      out += "[^/]*";
      i += 2;
      continue;
    }
    if (glob[i] === "*") {
      out += "[^/]*";
      i++;
      continue;
    }
    if (glob[i] === "?") {
      out += "[^/]";
      i++;
      continue;
    }
    out += escapeRegex(glob[i]!);
    i++;
  }
  return out;
}

// Compile one CODEOWNERS pattern (case-sensitive, matching GitHub's behavior).
function compilePattern(raw: string): (path: string) => boolean {
  const dirOnly = raw.endsWith("/");
  const stripped = dirOnly ? raw.slice(0, -1) : raw;
  const anchored = stripped.includes("/");
  const body = stripped.startsWith("/") ? stripped.slice(1) : stripped;
  if (body === "") return () => false;

  const src = globToRegexSource(body);
  // Directory-only patterns match files inside the directory at any depth.
  // Patterns whose final segment has a wildcard (e.g. `docs/*`, `*.ts`) match
  // files only, not subdirectories under them (per GitHub CODEOWNERS docs).
  // Literal path patterns (e.g. `/owned`, `a/**/b`) match the file or anything under it.
  const lastSegment = body.slice(body.lastIndexOf("/") + 1);
  const suffix = dirOnly
    ? "/.+"
    : lastSegment === "**" || lastSegment.includes("*") || lastSegment.includes("?")
      ? ""
      : "(?:/.*)?";
  const prefix = anchored ? "^" : "^(?:.*/)?";
  const re = new RegExp(`${prefix}${src}${suffix}$`);
  return (path: string) => re.test(path.replace(/^\/+/, ""));
}

// Split a non-comment CODEOWNERS line into [pattern, ...owners], honoring
// backslash-escaped spaces in the pattern and stopping at inline `#` comments.
function splitLine(line: string): { pattern: string; owners: string[] } | null {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return null;

  let i = 0;
  let pattern = "";
  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (ch === "\\" && i + 1 < trimmed.length) {
      pattern += ch + trimmed[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === " " || ch === "\t") break;
    pattern += ch;
    i++;
  }
  // GitHub CODEOWNERS does not support negation patterns.
  if (pattern === "" || pattern.startsWith("!")) return null;

  const rest = trimmed.slice(i).trim();
  const owners: string[] = [];
  if (rest !== "") {
    for (const tok of rest.split(/\s+/)) {
      if (tok.startsWith("#")) break;
      if (tok !== "") owners.push(tok);
    }
  }
  return { pattern, owners };
}

export function parseCodeowners(text: string): readonly CodeownersRule[] {
  const rules: CodeownersRule[] = [];
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const parsed = splitLine(line);
    if (parsed === null) continue;
    rules.push({
      pattern: parsed.pattern,
      owners: parsed.owners,
      match: compilePattern(parsed.pattern),
    });
  }
  return rules;
}

// Owners for a single repo-relative path; last matching rule wins.
// A matching rule with no owners clears ownership.
export function ownersForFile(rules: readonly CodeownersRule[], filePath: string): readonly string[] {
  const normalized = filePath.replace(/^\/+/, "");
  let matched: readonly string[] = [];
  for (const rule of rules) {
    if (rule.match(normalized)) matched = rule.owners;
  }
  return matched;
}

// True if any changed file has at least one code owner.
export function isOwnerLane(rules: readonly CodeownersRule[], files: readonly string[]): boolean {
  return files.some((f) => ownersForFile(rules, f).length > 0);
}

// Normalize a GitHub handle (`@User` or `User`) for case-insensitive comparison.
export function normalizeOwner(handle: string): string {
  return handle.replace(/^@/, "").toLowerCase();
}
