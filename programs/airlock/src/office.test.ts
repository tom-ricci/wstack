// airlock's client against the post office's real API for programs (parts/post-office/people.ts),
// with the test office bot posting into a fake server: what airlock sends is what people see,
// and what people answer is what airlock reads.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { FakeServer } from "@wstack/common/fake.ts";
import { People } from "@wstack/post-office/people.ts";
import { FakeOfficeChat } from "@wstack/post-office/test/office.ts";
import { cardBody, HttpOffice, type Ask } from "./office";

const ADMIN = { id: "1", name: "Sam" };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

function office() {
  const server = new FakeServer();
  server.addUser("1", "Sam");
  server.addChannel({ id: "500", kind: "text", name: "ops" });
  const chat = new FakeOfficeChat(server);
  const people = new People({
    db: join(mkdtempSync(join(tmpdir(), "airlock-office-")), "people.sqlite"),
    admins: ["1"],
    opsChannel: "500",
    dmPrograms: ["airlock"],
    program: r => ((r.headers.get("authorization") ?? "") === "Bearer tok" ? "airlock" : null),
    // a DM's attachments, as the CDN would hand them over
    fetcher: (async () => new Response(PNG, { headers: { "content-type": "image/png" } })) as unknown as typeof fetch,
  });
  people.attach(chat);
  const said: unknown[] = [];
  // the post office's port: People answers its paths, /say is the post office's own
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname === "/say") {
      said.push(await request.json());
      return Response.json({ seq: 1, delivered: true });
    }
    return (await people.fetch(request)) ?? Response.json({ error: "no such endpoint" }, { status: 404 });
  }) as typeof fetch;
  return { server, chat, people, said, client: new HttpOffice("http://manager:8765", "tok", fetcher, 1) };
}

const ask: Ask = {
  key: "airlock:p1:abcd",
  title: "Run this for someone on GitHub?",
  facts: "**someone** on o/r #5",
  untrusted: { label: "The intake's summary", text: "Fix the test. ```@everyone``` <@1>" },
  review: { label: "Review", text: "Fix the failing test in parts/x.", maxLength: 4000 },
  link: { label: "Open on GitHub", url: "https://github.com/o/r/issues/5" },
};

describe("HttpOffice against the post office's API for programs", () => {
  test("a card: Deny, Open and Review, the untrusted text fenced; asking again gives the same card", async () => {
    const { chat, client } = office();
    const id = await client.ask(ask);
    expect(await client.ask(ask)).toBe(id);
    const shown = chat.last("500")!;
    expect(shown).toContain("[Deny] [Open on GitHub ↗] [Review…]");
    expect(shown).toContain("```\nFix the test. ʼʼʼ@everyoneʼʼʼ <@1>\n```");
  });

  test("no answer while open; the Review text once an admin approves; deny has no text", async () => {
    const { people, client } = office();
    const id = await client.ask(ask);
    expect(await client.answer(id)).toBeNull();
    expect(await people.press(id, "approve", ADMIN, "Fix only the failing test.")).toBeNull();
    expect(await client.answer(id)).toMatchObject({ choice: "approve", text: "Fix only the failing test.", by: "1" });

    const other = await client.ask({ ...ask, key: "airlock:p2:ef01" });
    expect(await people.press(other, "deny", ADMIN)).toBeNull();
    expect(await client.answer(other)).toMatchObject({ choice: "deny", text: null, by: "1" });
  });

  test("an admin's DM comes in with its images; airlock answers in the same DM", async () => {
    const { server, people, client } = office();
    let { dms, cursor } = await client.dms(null);
    expect(dms).toEqual([]);
    people.dmIn({
      user: ADMIN,
      channel: "dm-1",
      message: "m1",
      text: "what came in today?",
      attachments: [
        { name: "shot.png", type: "image/png", size: 4, url: "https://cdn.example/shot.png" },
        { name: "notes.txt", type: "text/plain", size: 3, url: "https://cdn.example/notes.txt" },
      ],
      at: Date.parse("2026-12-06T12:00:00Z"),
    });
    ({ dms, cursor } = await client.dms(cursor));
    expect(dms).toEqual([
      { id: "m1", from: "1", text: "what came in today?", images: [{ type: "image/png", data: Buffer.from(PNG).toString("base64") }], at: "2026-12-06T12:00:00.000Z" },
    ]);
    expect((await client.dms(cursor)).dms).toEqual([]);

    await client.dm("1", "Two things: a review on o/r #5, and a mention.", "m1");
    expect(server.messages.at(-1)?.content).toBe("Two things: a review on o/r #5, and a mention.");
  });

  test("say goes to the post office's /say", async () => {
    const { said, client } = office();
    await client.say("ada", "Approved: fix the test.");
    expect(said).toEqual([{ agent: "ada", text: "Approved: fix the test." }]);
  });

  test("a refused token is an error", async () => {
    const { people } = office();
    const client = new HttpOffice("http://manager:8765", "wrong", (async (i: any, init: any) => (await people.fetch(new Request(i, init)))!) as typeof fetch, 1);
    await expect(client.ask(ask)).rejects.toThrow(/HTTP 401/);
  });
});

describe("cardBody", () => {
  test("facts as they are; untrusted text fenced, its own fences broken", () => {
    expect(cardBody({ ...ask, untrusted: undefined })).toBe("**someone** on o/r #5");
    expect(cardBody(ask)).toBe("**someone** on o/r #5\n\n**The intake's summary**\n```\nFix the test. ʼʼʼ@everyoneʼʼʼ <@1>\n```");
  });
});
