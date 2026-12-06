// airlock's side of the office: the post office and its bot, reached with airlock's program token.
//
// Everything airlock says to people or to its agent goes through here:
//   - ask:    a card from the office bot to the admins (facts, a fenced untrusted text, Review /
//             Deny / Open), where Review opens a modal with the text editable and submitting it
//             approves. The office bot answers with who decided, what, and the final text.
//   - dms:    the admins' direct messages to the office bot, relayed to airlock, and airlock's
//             answers back.
//   - say:    a message to an agent, which the post office hands its session as a local message
//             from "airlock" (the program token decides the name; nobody else can use it).
//
// The office bot itself is built elsewhere (parts/post-office); the wire format below is what
// airlock assumes of it. FakeOffice is the same interface in memory, for tests.

export interface Ask {
  /** The same key asks once: asking again with it returns the first ask's id. */
  key: string;
  /** The card's heading. */
  title: string;
  /** Markdown written by airlock's code from verified facts: shown as is. */
  facts: string;
  /** Text nobody trusted wrote (a model's summary): shown fenced, inert (no mentions, no markdown). */
  untrusted?: { label: string; text: string };
  /** Review opens a modal with `text` in an editable box; submitting it approves with what is there. */
  review: { label: string; text: string; maxLength: number };
  /** A link button, e.g. Open on GitHub. */
  link?: { label: string; url: string };
}

export interface Answer {
  choice: "approve" | "deny";
  /** For approve: what the admin submitted in the Review modal. null for deny. */
  text: string | null;
  /** The Discord user id of who clicked, as Discord reported it to the office bot. */
  by: string;
  /** When, ISO 8601. */
  at: string;
}

/** An admin's direct message to the office bot, relayed to airlock. */
export interface Dm {
  id: string;
  /** The sender's Discord user id. */
  from: string;
  text: string;
  /** Images that came with it, base64 (the post office's ImageIn shape). */
  images?: { type: string; data: string }[];
  at: string;
}

export interface Office {
  /** Post a card to the admins. Returns the ask's id. */
  ask(a: Ask): Promise<string>;
  /** The answer to an ask, or null while nobody has decided. */
  answer(id: string): Promise<Answer | null>;
  /** The admins' DMs after `cursor` (null: from the start), and the cursor to ask from next. */
  dms(cursor: string | null): Promise<{ dms: Dm[]; cursor: string | null }>;
  /** A direct message from the office bot to one admin, optionally as a reply to one of theirs. */
  dm(to: string, text: string, replyTo?: string): Promise<void>;
  /** A message to an agent, kept by the post office until the agent takes it. */
  say(agent: string, text: string): Promise<void>;
}

/**
 * The office over HTTP, with airlock's program token:
 *   POST /ask {Ask}                → { id }
 *   GET  /ask/<id>                 → { status: "pending" } | { status: "answered", answer: Answer }
 *   GET  /dms?after=<cursor>&wait=<s> → { dms: Dm[], cursor }   (long poll: waits up to s seconds)
 *   POST /dms { to, text, replyTo? } → {}
 *   POST /say { agent, text }      → { seq, delivered }   (parts/post-office/postoffice.ts)
 */
export class HttpOffice implements Office {
  constructor(
    private base: string,
    private token: string,
    private fetcher: typeof fetch = fetch,
    private waitSeconds = 25,
  ) {
    if (!token) throw new Error("airlock: no program token (WSTACK_PROGRAM_TOKEN)");
  }

  private async call(method: string, path: string, body?: unknown, timeoutMs = 15_000): Promise<any> {
    const res = await this.fetcher(new URL(path, this.base), {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data: any = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`post office ${method} ${path.split("?")[0]}: HTTP ${res.status}: ${String(data?.error ?? "").slice(0, 200)}`);
    return data;
  }

  async ask(a: Ask): Promise<string> {
    const r = await this.call("POST", "/ask", a);
    if (typeof r?.id !== "string" || !r.id) throw new Error("post office: /ask gave no id");
    return r.id;
  }

  async answer(id: string): Promise<Answer | null> {
    const r = await this.call("GET", `/ask/${encodeURIComponent(id)}`);
    if (r?.status !== "answered") return null;
    const a = r.answer;
    if (!a || (a.choice !== "approve" && a.choice !== "deny") || typeof a.by !== "string") {
      throw new Error("post office: a malformed answer");
    }
    return { choice: a.choice, text: typeof a.text === "string" ? a.text : null, by: a.by, at: String(a.at ?? "") };
  }

  async dms(cursor: string | null): Promise<{ dms: Dm[]; cursor: string | null }> {
    const q = new URLSearchParams({ wait: String(this.waitSeconds) });
    if (cursor) q.set("after", cursor);
    const r = await this.call("GET", `/dms?${q}`, undefined, (this.waitSeconds + 15) * 1000);
    const dms = (Array.isArray(r?.dms) ? r.dms : []).filter(
      (d: any) => typeof d?.id === "string" && typeof d?.from === "string" && typeof (d?.text ?? "") === "string",
    );
    return { dms, cursor: typeof r?.cursor === "string" ? r.cursor : cursor };
  }

  async dm(to: string, text: string, replyTo?: string): Promise<void> {
    await this.call("POST", "/dms", { to, text, ...(replyTo ? { replyTo } : {}) });
  }

  async say(agent: string, text: string): Promise<void> {
    await this.call("POST", "/say", { agent, text });
  }
}

/** The office in memory: cards, answers, DMs both ways and messages to agents, for tests. */
export class FakeOffice implements Office {
  asks = new Map<string, { ask: Ask; answer: Answer | null }>();
  inbox: Dm[] = [];
  sentDms: { to: string; text: string; replyTo?: string }[] = [];
  said: { agent: string; text: string }[] = [];
  /** Make the next call of a method fail, to test retries. */
  failNext = new Set<keyof Office>();
  private n = 0;

  private maybeFail(m: keyof Office): void {
    if (this.failNext.delete(m)) throw new Error(`fake office: ${m} failed`);
  }

  async ask(a: Ask): Promise<string> {
    this.maybeFail("ask");
    for (const [id, x] of this.asks) if (x.ask.key === a.key) return id;
    const id = `ask-${++this.n}`;
    this.asks.set(id, { ask: a, answer: null });
    return id;
  }

  async answer(id: string): Promise<Answer | null> {
    this.maybeFail("answer");
    return this.asks.get(id)?.answer ?? null;
  }

  /** What the office bot would report after a click. */
  decide(id: string, answer: Answer): void {
    const x = this.asks.get(id);
    if (!x) throw new Error(`no ask ${id}`);
    x.answer = answer;
  }

  async dms(cursor: string | null): Promise<{ dms: Dm[]; cursor: string | null }> {
    this.maybeFail("dms");
    const from = cursor ? Number(cursor) : 0;
    return { dms: this.inbox.slice(from), cursor: String(this.inbox.length) };
  }

  async dm(to: string, text: string, replyTo?: string): Promise<void> {
    this.maybeFail("dm");
    this.sentDms.push({ to, text, replyTo });
  }

  async say(agent: string, text: string): Promise<void> {
    this.maybeFail("say");
    this.said.push({ agent, text });
  }
}
