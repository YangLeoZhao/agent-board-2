// normalizeSql and parseSchemaObjects: the text verifySchema compares schema.sql
// and sqlite_master by. Expected values are what the code returns today; the
// cases marked "current behaviour" document a defect without fixing it.
import { describe, expect, test } from "vitest";
import { normalizeSql, parseSchemaObjects } from "./migrations.ts";

describe("normalizeSql", () => {
  test("empty, whitespace-only and comment-only input give the empty string", () => {
    expect(normalizeSql("")).toBe("");
    expect(normalizeSql("  \n\t  \n")).toBe("");
    expect(normalizeSql("-- only a comment\n  -- and another\n")).toBe("");
  });

  test("drops comments, collapses whitespace, evens out parentheses and commas, drops the trailing semicolon", () => {
    const sql = "CREATE TABLE t (\n  a   INTEGER NOT NULL ,  -- the key\n  b TEXT CHECK ( b IN ('x','y') )\n) ;\n";
    expect(normalizeSql(sql)).toBe("CREATE TABLE t(a INTEGER NOT NULL, b TEXT CHECK(b IN('x', 'y')))");
  });

  test.each([
    ["TABLE", "CREATE TABLE t(a INTEGER)", [
      "CREATE TABLE IF NOT EXISTS t (a INTEGER)",
      'CREATE TABLE "t" (a INTEGER)',
      "CREATE TABLE `t`(a INTEGER);",
      "CREATE TABLE IF NOT EXISTS [t] ( a  INTEGER )",
    ]],
    ["INDEX", "CREATE UNIQUE INDEX i ON t(a)", [
      "CREATE UNIQUE INDEX IF NOT EXISTS i ON t (a)",
      'CREATE UNIQUE INDEX "i" ON t (a)',
      "CREATE UNIQUE INDEX `i` ON t(a)",
      "CREATE UNIQUE INDEX IF NOT EXISTS [i] ON t ( a )",
    ]],
    ["TRIGGER", "CREATE TRIGGER tr BEFORE INSERT ON t BEGIN SELECT 1; END", [
      "CREATE TRIGGER IF NOT EXISTS tr BEFORE INSERT ON t BEGIN SELECT 1; END",
      'CREATE TRIGGER "tr" BEFORE INSERT ON t\n  BEGIN SELECT 1; END;',
      "CREATE TRIGGER `tr` BEFORE INSERT ON t BEGIN SELECT 1; END",
      "CREATE TRIGGER IF NOT EXISTS [tr] BEFORE INSERT ON t BEGIN SELECT 1; END",
    ]],
  ])("drops IF NOT EXISTS and name quoting for %s", (_, plain, spellings) => {
    expect(normalizeSql(plain)).toBe(plain);
    for (const s of spellings) expect(normalizeSql(s)).toBe(plain);
  });

  // Current behaviour: comment stripping does not know string literals, so `--`
  // inside one cuts the rest of the line, including the closing quote.
  test("-- inside a string literal cuts the rest of the line (current behaviour)", () => {
    expect(normalizeSql("CREATE TABLE t (a TEXT DEFAULT '--x', b INTEGER)")).toBe("CREATE TABLE t(a TEXT DEFAULT '");
    expect(normalizeSql("CREATE TABLE t (\n  a TEXT DEFAULT 'a -- b',\n  b INTEGER\n)")).toBe(
      "CREATE TABLE t(a TEXT DEFAULT 'a b INTEGER)",
    );
  });
});

describe("parseSchemaObjects", () => {
  test("empty input gives an empty map", () => {
    expect(parseSchemaObjects("")).toEqual(new Map());
  });

  test("keys a table, a unique index and a trigger by type and name, and ignores other statements", () => {
    const schema = [
      "PRAGMA foreign_keys = ON;",
      "CREATE TABLE a (\n  x INTEGER NOT NULL\n);",
      "CREATE UNIQUE INDEX a_x ON a (x);",
      "CREATE TRIGGER a_x_insert BEFORE INSERT ON a\n  WHEN NEW.x < 0\n  BEGIN SELECT RAISE(ABORT, 'invalid a.x'); END;",
      "INSERT INTO a (x) VALUES (1);",
      "",
    ].join("\n");
    expect([...parseSchemaObjects(schema)]).toEqual([
      ["table:a", { type: "table", name: "a", sql: "CREATE TABLE a(x INTEGER NOT NULL)" }],
      ["index:a_x", { type: "index", name: "a_x", sql: "CREATE UNIQUE INDEX a_x ON a(x)" }],
      [
        "trigger:a_x_insert",
        {
          type: "trigger",
          name: "a_x_insert",
          sql: "CREATE TRIGGER a_x_insert BEFORE INSERT ON a WHEN NEW.x < 0 BEGIN SELECT RAISE(ABORT, 'invalid a.x'); END",
        },
      ],
    ]);
  });

  // Current behaviour: the split is on ";\n" only, so a second statement on the
  // same line stays inside the first object's SQL and gets no key of its own.
  test("two statements on one line become one object (current behaviour)", () => {
    expect([...parseSchemaObjects("CREATE TABLE a (x INTEGER); CREATE TABLE b (y INTEGER);\n")]).toEqual([
      ["table:a", { type: "table", name: "a", sql: "CREATE TABLE a(x INTEGER); CREATE TABLE b(y INTEGER)" }],
    ]);
  });

  // Current behaviour: inner statements ending in ";\n" split the trigger, so its
  // SQL stops at the first one and the rest of the body is dropped as non-CREATE.
  test("a multi-line trigger body is cut at its first inner statement (current behaviour)", () => {
    const schema =
      "CREATE TRIGGER a_log AFTER INSERT ON a BEGIN\n" +
      "  INSERT INTO b VALUES (1);\n" +
      "  INSERT INTO b VALUES (2);\n" +
      "END;\n" +
      "CREATE TABLE c (z INTEGER);\n";
    expect([...parseSchemaObjects(schema)]).toEqual([
      ["trigger:a_log", { type: "trigger", name: "a_log", sql: "CREATE TRIGGER a_log AFTER INSERT ON a BEGIN INSERT INTO b VALUES(1)" }],
      ["table:c", { type: "table", name: "c", sql: "CREATE TABLE c(z INTEGER)" }],
    ]);
  });
});
