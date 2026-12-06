import { afterAll, describe, expect, test } from "bun:test";
import { HttpOffice } from "./office";

// A stand-in post office: records each request, answers what airlock assumes the real one answers.
const requests: { method: string; path: string; auth: string | null; body: any }[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const body = req.method === "POST" ? await req.json() : null;
    requests.push({ method: req.method, path: url.pathname + url.search, auth: req.headers.get("authorization"), body });
    if (req.headers.get("authorization") !== "Bearer tok") return Response.json({ error: "a valid program token is needed" }, { status: 401 });
    if (url.pathname === "/ask") return Response.json({ id: "ask-7" });
    if (url.pathname === "/ask/ask-7") return Response.json({ status: "answered", answer: { choice: "approve", text: "go", by: "1", at: "2026-12-06T12:00:00Z" } });
    if (url.pathname === "/ask/ask-8") return Response.json({ status: "pending" });
    if (url.pathname === "/ask/ask-9") return Response.json({ status: "answered", answer: { choice: "yes", by: "1" } });
    if (url.pathname === "/dms" && req.method === "GET") {
      return Response.json({ dms: [{ id: "m1", from: "1", text: "hi", at: "" }, { id: 5 }], cursor: "c2" });
    }
    if (url.pathname === "/dms") return Response.json({});
    if (url.pathname === "/say") return Response.json({ seq: 1, delivered: true });
    return Response.json({ error: "no" }, { status: 404 });
  },
});
afterAll(() => server.stop(true));
const base = `http://127.0.0.1:${server.port}`;

describe("HttpOffice: the wire format airlock assumes", () => {
  const office = new HttpOffice(base, "tok", fetch, 1);

  test("ask posts the card and returns its id", async () => {
    const card = { key: "k", title: "t", facts: "f", review: { label: "l", text: "x", maxLength: 4000 } };
    expect(await office.ask(card)).toBe("ask-7");
    expect(requests.at(-1)).toEqual({ method: "POST", path: "/ask", auth: "Bearer tok", body: card });
  });

  test("answer: null while pending, the decision once answered, an error when malformed", async () => {
    expect(await office.answer("ask-8")).toBeNull();
    expect(await office.answer("ask-7")).toEqual({ choice: "approve", text: "go", by: "1", at: "2026-12-06T12:00:00Z" });
    await expect(office.answer("ask-9")).rejects.toThrow(/malformed/);
  });

  test("dms long-polls after a cursor and drops what isn't a DM", async () => {
    expect(await office.dms("c1")).toEqual({ dms: [{ id: "m1", from: "1", text: "hi", at: "" }], cursor: "c2" });
    expect(requests.at(-1)!.path).toBe("/dms?wait=1&after=c1");
    await office.dms(null);
    expect(requests.at(-1)!.path).toBe("/dms?wait=1");
  });

  test("dm and say", async () => {
    await office.dm("1", "hello", "m1");
    expect(requests.at(-1)).toMatchObject({ method: "POST", path: "/dms", body: { to: "1", text: "hello", replyTo: "m1" } });
    await office.say("ada", "work");
    expect(requests.at(-1)).toMatchObject({ method: "POST", path: "/say", body: { agent: "ada", text: "work" } });
  });

  test("a refused token is an error", async () => {
    await expect(new HttpOffice(base, "wrong").say("ada", "x")).rejects.toThrow(/HTTP 401: a valid program token/);
    expect(() => new HttpOffice(base, "")).toThrow(/program token/);
  });
});
