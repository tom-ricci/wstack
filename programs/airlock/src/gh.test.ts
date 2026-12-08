import { describe, expect, test } from "bun:test";
import { GHError, GitHub } from "./gh";

function fakeFetch(respond: (url: string, init: RequestInit) => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return respond(String(url), init);
  }) as typeof fetch;
  return { f, calls };
}

describe("the GitHub client", () => {
  test("sends the token only to api.github.com, with paths or the API's own URLs", async () => {
    const { f, calls } = fakeFetch(() => Response.json({ ok: 1 }, { headers: { "X-Poll-Interval": "90" } }));
    const gh = new GitHub("t0ken", f);
    const r = await gh.api("notifications", { headers: { "If-Modified-Since": "x" } });
    expect(r.headers["x-poll-interval"]).toBe("90");
    await gh.api("https://api.github.com/repos/o/r/issues/comments/1");
    expect(calls.map((c) => c.url)).toEqual(["https://api.github.com/notifications", "https://api.github.com/repos/o/r/issues/comments/1"]);
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer t0ken");
    expect((calls[0]!.init.headers as Record<string, string>)["If-Modified-Since"]).toBe("x");
    // a URL anywhere else is never fetched with the token
    await expect(gh.api("https://evil.example/steal")).rejects.toThrow(GHError);
    expect(calls).toHaveLength(2);
  });

  test("304 is no news; errors carry their status", async () => {
    const gh = new GitHub("t", fakeFetch((url) => (url.endsWith("notifications") ? new Response(null, { status: 304 }) : Response.json({ message: "Not Found" }, { status: 404 }))).f);
    expect((await gh.api("notifications")).status).toBe(304);
    const err = await gh.api("repos/x").catch((e) => e);
    expect(err).toBeInstanceOf(GHError);
    expect(err.status).toBe(404);
  });

  test("graphql and whoami", async () => {
    const gh = new GitHub("t", fakeFetch((url, init) => (url.endsWith("graphql") ? Response.json({ data: { node: JSON.parse(String(init.body)).variables } }) : Response.json({ login: "bot", id: 5 }))).f);
    expect(await gh.graphql("query", { id: "N1" })).toEqual({ node: { id: "N1" } });
    expect(await gh.whoami()).toEqual({ login: "bot", id: 5 });
    const bad = new GitHub("t", fakeFetch(() => Response.json({ errors: [{ message: "nope" }] })).f);
    await expect(bad.graphql("q", {})).rejects.toThrow(/nope/);
    expect(() => new GitHub("")).toThrow(/no GitHub token/);
  });
});
