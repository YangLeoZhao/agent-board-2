import { describe, expect, test } from "vitest";
import { isOwnIssue, nextRepeatAt, normalizeMention, splitRepo, type GitHubIssue } from "./alert-helpers.ts";

describe("server/github/alert-helpers", () => {
  describe("splitRepo", () => {
    test("returns the owner and repo of owner/repo", () => {
      expect(splitRepo("octo/widgets")).toEqual(["octo", "widgets"]);
    });

    test.each([
      ["no slash", "octowidgets"],
      ["two slashes", "octo/widgets/extra"],
      ["an empty owner", "/widgets"],
      ["an empty repo", "octo/"],
    ])("throws naming alerts.repo by default for %s", (_case, repo) => {
      expect(() => splitRepo(repo)).toThrow(
        `alerts.repo must be "owner/repo", got ${JSON.stringify(repo)}`,
      );
    });

    test("names the given label in the error", () => {
      expect(() => splitRepo("octowidgets", "health.repo")).toThrow(
        'health.repo must be "owner/repo", got "octowidgets"',
      );
    });
  });

  describe("normalizeMention", () => {
    test("trims surrounding whitespace", () => {
      expect(normalizeMention("  @octocat  ")).toBe("@octocat");
    });

    test.each(["", "   ", "\t\n"])("returns an empty string for blank input %j", (mention) => {
      expect(normalizeMention(mention)).toBe("");
    });

    test("adds a leading at-sign when missing", () => {
      expect(normalizeMention("octocat")).toBe("@octocat");
      expect(normalizeMention("  octocat ")).toBe("@octocat");
    });

    test("does not double an existing at-sign", () => {
      expect(normalizeMention("@octocat")).toBe("@octocat");
    });
  });

  describe("isOwnIssue", () => {
    const title = "Health check failing";
    const bot = "alert-bot[bot]";
    const own: GitHubIssue = { number: 1, title, user: { login: bot } };

    test("true for a non-PR issue whose title and author login both match", () => {
      expect(isOwnIssue(own, title, bot)).toBe(true);
    });

    test("false for a pull request", () => {
      expect(isOwnIssue({ ...own, pull_request: {} }, title, bot)).toBe(false);
    });

    test("false when the title differs", () => {
      expect(isOwnIssue({ ...own, title: "Something else" }, title, bot)).toBe(false);
    });

    test("false when the author login differs or is missing", () => {
      expect(isOwnIssue({ ...own, user: { login: "someone" } }, title, bot)).toBe(false);
      expect(isOwnIssue({ ...own, user: {} }, title, bot)).toBe(false);
      expect(isOwnIssue({ ...own, user: null }, title, bot)).toBe(false);
      expect(isOwnIssue({ number: 1, title }, title, bot)).toBe(false);
    });
  });

  describe("nextRepeatAt", () => {
    const raisedAt = 1_000;
    const repeatS = [60, 300];

    test.each([
      ["at the raise", raisedAt, raisedAt + 60_000],
      ["at the first offset", raisedAt + 60_000, raisedAt + 300_000],
      ["exactly at the last offset", raisedAt + 300_000, raisedAt + 600_000],
      ["between multiples of the last offset", raisedAt + 700_000, raisedAt + 900_000],
    ])("returns the next due time when last notified %s", (_case, lastNotifiedAt, expected) => {
      expect(nextRepeatAt(raisedAt, lastNotifiedAt, repeatS)).toBe(expected);
    });
  });
});
