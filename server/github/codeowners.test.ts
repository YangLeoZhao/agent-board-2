import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { isOwnerLane, normalizeOwner, ownersForFile, parseCodeowners } from "./codeowners.ts";

describe("server/github/codeowners", () => {
  test("matches probe 11 paths for /owned/ @YangLeoZhao", () => {
    const rules = parseCodeowners("# Probe 11\n/owned/ @YangLeoZhao\n");
    expect(ownersForFile(rules, "owned/probe-11.txt")).toEqual(["@YangLeoZhao"]);
    expect(ownersForFile(rules, "owned/deep/probe-11.txt")).toEqual(["@YangLeoZhao"]);
    expect(ownersForFile(rules, "Owned/probe-11.txt")).toEqual([]);
    expect(ownersForFile(rules, "owned-not/probe-11.txt")).toEqual([]);
    expect(ownersForFile(rules, "probes/owned/probe-11.txt")).toEqual([]);
    expect(ownersForFile(rules, "probes/probe-11.txt")).toEqual([]);
  });

  test("last matching rule wins and ownerless rule clears ownership", () => {
    const rules = parseCodeowners([
      "* @default-owner",
      "/docs/ @docs-team # inline comment",
      "/docs/public/",
      "*.ts @ts-owner",
    ].join("\n"));

    expect(ownersForFile(rules, "README.md")).toEqual(["@default-owner"]);
    expect(ownersForFile(rules, "docs/guide.md")).toEqual(["@docs-team"]);
    expect(ownersForFile(rules, "docs/public/faq.md")).toEqual([]);
    expect(ownersForFile(rules, "docs/public/example.ts")).toEqual(["@ts-owner"]);
  });

  test("unanchored directory and glob patterns match at any depth, anchored patterns only at root", () => {
    const rules = parseCodeowners([
      "logs/ @ops",
      "docs/* @docs",
      "a/**/b @deep",
      "file\\ with\\ space.txt @space",
    ].join("\n"));

    expect(ownersForFile(rules, "logs/app.log")).toEqual(["@ops"]);
    expect(ownersForFile(rules, "sub/logs/app.log")).toEqual(["@ops"]);
    expect(ownersForFile(rules, "docs/index.md")).toEqual(["@docs"]);
    expect(ownersForFile(rules, "docs/nested/index.md")).toEqual([]);
    expect(ownersForFile(rules, "sub/docs/index.md")).toEqual([]);
    expect(ownersForFile(rules, "a/b")).toEqual(["@deep"]);
    expect(ownersForFile(rules, "a/x/y/b")).toEqual(["@deep"]);
    expect(ownersForFile(rules, "file with space.txt")).toEqual(["@space"]);
  });

  test("negation patterns are skipped", () => {
    expect(parseCodeowners("!docs/x @a")).toEqual([]);
  });

  test("dots in patterns are literal", () => {
    const rules = parseCodeowners("*.md @a");
    expect(ownersForFile(rules, "bin/cmd")).toEqual([]);
    expect(ownersForFile(rules, "bin/c.md")).toEqual(["@a"]);
  });

  test("isOwnerLane and normalizeOwner", () => {
    const rules = parseCodeowners("/.github/ @YangLeoZhao\n/owned/ @YangLeoZhao\n");
    expect(isOwnerLane(rules, ["src/a.ts", "README.md"])).toBe(false);
    expect(isOwnerLane(rules, ["src/a.ts", ".github/workflows/ci.yml"])).toBe(true);
    expect(isOwnerLane(rules, ["owned/x.txt"])).toBe(true);
    expect(normalizeOwner("@YangLeoZhao")).toBe("yangleozhao");
    expect(normalizeOwner("yangleozhao")).toBe("yangleozhao");
  });

  test("the repository's CODEOWNERS gives the owner every guarded path", () => {
    const rules = parseCodeowners(readFileSync(new URL("../../.github/CODEOWNERS", import.meta.url), "utf8"));
    const owned = [
      ".github/CODEOWNERS",
      ".github/workflows/ci.yml",
      "spec/Ticket.tla",
      "core/ticket.ts",
      "scripts/test.sh",
      "prompts/build.md",
      "factory.config.json",
      "factory.deploy.json",
      "wrangler.toml",
      "wrangler.health.toml",
      "server/schema.sql",
      "package.json",
      "package-lock.json",
      "tsconfig.json",
      "vitest.conformance.config.ts",
      "vitest.config.ts",
      "vite.config.ts",
      "CLAUDE.md",
      "server/CLAUDE.md",
      "DESIGN.md",
      "runner/devin.ts",
      "runner/check-prompt.ts",
    ];
    for (const path of owned) expect(ownersForFile(rules, path), path).toEqual(["@YangLeoZhao"]);
    const unowned = [
      "README.md",
      "server/do.ts",
      "server/migrations.ts",
      "server/package.json",
      "server/vitest.config.ts",
      "runner/job.ts",
      "runner/check.ts",
    ];
    for (const path of unowned) expect(ownersForFile(rules, path), path).toEqual([]);
    for (const rule of rules) expect(owned.some((path) => rule.match(path)), rule.pattern).toBe(true);
  });
});
