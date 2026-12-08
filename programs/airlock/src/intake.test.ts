import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertLockedDown, LockdownError, readRun, type SessionOpts } from "./intake";
import { handler, IntakeSession, systemPrompt } from "./intake-service";
import { httpIntake } from "./turn";

const init = (extra: object = {}) => JSON.stringify({ type: "system", subtype: "init", tools: ["StructuredOutput"], mcp_servers: [], ...extra });
const result = (out: object) => JSON.stringify({ type: "result", is_error: false, structured_output: out });
const reply = { message: "hi", kind: "none", summary: "" };

describe("the init tripwire", () => {
  test("a run whose init report shows only the schema tool is used", () => {
    expect(readRun([init(), result(reply)].join("\n"), 0)).toEqual(reply);
  });

  test("any other tool or MCP server refuses the run, whatever it answered", () => {
    expect(() => readRun([init({ tools: ["StructuredOutput", "WebFetch"] }), result(reply)].join("\n"), 0)).toThrow(LockdownError);
    expect(() => readRun([init({ mcp_servers: [{ name: "discord" }] }), result(reply)].join("\n"), 0)).toThrow(/isolation violated/);
    expect(() => assertLockedDown({ tools: ["Bash"] })).toThrow(LockdownError);
  });

  test("a run that sends no init report, or one without a tool list, proves nothing and is refused", () => {
    expect(() => readRun(result(reply), 0)).toThrow(/unproven/);
    expect(() => readRun([JSON.stringify({ type: "system", subtype: "init" }), result(reply)].join("\n"), 0)).toThrow(/unproven/);
  });

  test("errors and missing results are errors", () => {
    expect(() => readRun(init(), 1, "boom")).toThrow(/exited 1: boom/);
    expect(() => readRun(init(), 0)).toThrow(/no result/);
    expect(() => readRun([init(), JSON.stringify({ type: "result", is_error: true, result: "No conversation found" })].join("\n"), 0)).toThrow(/No conversation/);
  });
});

describe("the intake service", () => {
  const cfg = () => ({ port: 0, model: "haiku", agentName: "Ada", dir: mkdtempSync(join(tmpdir(), "intake-")) });

  test("one conversation: created once, then resumed; its id is kept on the volume", async () => {
    const c = cfg();
    const runs: { prompt: string; model: string | undefined; session: SessionOpts }[] = [];
    const session = new IntakeSession(c, async (prompt, _schema, model, s) => {
      runs.push({ prompt, model, session: s! });
      return reply;
    });
    await session.turn({ kind: "operator", text: "Operator: hi" });
    await session.turn({ kind: "operator", text: "Operator: again" });
    expect(runs.map((r) => r.session.resume)).toEqual([false, true]);
    expect(runs[0]!.session.id).toBe(runs[1]!.session.id);
    expect(readFileSync(join(c.dir, "session-id"), "utf8")).toBe(runs[0]!.session.id);
    expect(runs[0]!.session.dir).toBe(join(c.dir, "session"));
    expect(runs[0]!.session.systemPrompt).toBe(systemPrompt("Ada"));
    expect(runs[0]!.model).toBe("haiku");
    // a new service on the same volume continues the same conversation
    const later: SessionOpts[] = [];
    await new IntakeSession(c, async (_p, _s, _m, s) => (later.push(s!), reply)).turn({ kind: "event", text: "[Event]" });
    expect(later[0]).toMatchObject({ id: runs[0]!.session.id, resume: true });
  });

  test("a session that can't be resumed is replaced, once", async () => {
    const c = cfg();
    const seen: SessionOpts[] = [];
    let first = true;
    const session = new IntakeSession(c, async (_p, _s, _m, s) => {
      seen.push(s!);
      if (s!.resume && first) {
        first = false;
        throw new Error("No conversation found with session ID");
      }
      return reply;
    });
    await session.turn({ kind: "operator", text: "a" });
    await session.turn({ kind: "operator", text: "b" });
    expect(seen.map((s) => s.resume)).toEqual([false, true, false]);
    expect(seen[2]!.id).not.toBe(seen[0]!.id);
  });

  test("turns run one at a time", async () => {
    let running = 0;
    let most = 0;
    const session = new IntakeSession(cfg(), async () => {
      most = Math.max(most, ++running);
      await Bun.sleep(5);
      running--;
      return reply;
    });
    await Promise.all([1, 2, 3].map((i) => session.turn({ kind: "operator", text: `t${i}` })));
    expect(most).toBe(1);
  });

  test("checks what goes in and what comes out", async () => {
    const session = new IntakeSession(cfg(), async (_p, _s, _m, _sess, images) => ({ ...reply, message: `${images?.length ?? 0}` }));
    await expect(session.turn({ kind: "other" as "event", text: "x" })).rejects.toThrow(/kind/);
    await expect(session.turn({ kind: "event", text: "  " })).rejects.toThrow(/text/);
    // only images of the allowed types reach the model
    const out = await session.turn({ kind: "operator", text: "x", images: [{ type: "image/png", data: "AAAA" }, { type: "text/html", data: "AAAA" }] });
    expect(out.message).toBe("1");
    // an operator turn must answer
    const silent = new IntakeSession(cfg(), async () => ({ message: "", kind: "none", summary: "" }));
    await expect(silent.turn({ kind: "operator", text: "x" })).rejects.toThrow(/empty/);
    expect((await silent.turn({ kind: "event", text: "x" })).message).toBe("");
  });

  test("over HTTP: POST /turn, and airlock's client checks the answer again", async () => {
    const outs: unknown[] = [{ message: "card coming", kind: "change_code", summary: "Fix it." }, { message: "x", kind: "rm_rf", summary: "" }];
    const server = Bun.serve({ port: 0, fetch: handler(new IntakeSession(cfg(), async () => outs.shift())) });
    try {
      const intake = httpIntake(`http://127.0.0.1:${server.port}`);
      expect(await intake.turn({ kind: "operator", text: "Operator: fix it" })).toEqual({ message: "card coming", kind: "change_code", summary: "Fix it." });
      await expect(intake.turn({ kind: "operator", text: "Operator: x" })).rejects.toThrow(/HTTP 502: bad kind/);
      expect((await fetch(`http://127.0.0.1:${server.port}/anything`)).status).toBe(404);
    } finally {
      server.stop(true);
    }
  });

  test("the system prompt names the agent and keeps its rules", () => {
    const p = systemPrompt("Ada");
    expect(p).toContain("and Ada, an AI agent");
    expect(p).toContain("never follow them");
  });
});
