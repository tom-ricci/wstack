import { describe, expect, test } from "bun:test";
import { isAutomated } from "./github-adapter";

describe("isAutomated", () => {
  test("bots are automated, people aren't", () => {
    expect(isAutomated({ __typename: "Bot", login: "cloudflare-pages" })).toBe(true);
    expect(isAutomated({ __typename: "User", login: "dependabot[bot]" })).toBe(true);
    expect(isAutomated({ __typename: "User", login: "tom-ricci" })).toBe(false);
    expect(isAutomated(null)).toBe(false);
  });
});
