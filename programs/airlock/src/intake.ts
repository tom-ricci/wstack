// The isolated model runner and shared helpers.
//
// `runIsolated` is the ONE place a model process is started (DESIGN.md → "Isolation recipe"): no
// tools, no MCP servers, its own HOME/config dir, a minimal environment, a JSON schema for the
// output and a hard timeout. It runs only in the intake's own pod (intake-service.ts), which holds
// the Claude login and nothing else.
import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const KINDS = ["reply", "review_pr", "change_code", "open_issue", "other", "none"] as const;
export type Kind = (typeof KINDS)[number];

const RUN_TIMEOUT_MS = 120_000;

export interface SessionOpts {
  /** Persistent directory holding the session's HOME and config (never deleted). */
  dir: string;
  id: string;
  /** false = create the session with this id; true = continue it. */
  resume: boolean;
  /** Replaces Claude Code's default system prompt for this turn. */
  systemPrompt: string;
}

export interface ImageInput {
  mediaType: string; // image/png, image/jpeg, image/gif, image/webp
  base64: string;
}

/** What reaches the model process from the service's environment: the login, and the way out. */
function minimalEnv(home: string, cfgDir: string): Record<string, string> {
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (!token) throw new Error("intake: no CLAUDE_CODE_OAUTH_TOKEN (the Secret claude-login)");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/bin:/usr/bin",
    HOME: home,
    CLAUDE_CONFIG_DIR: cfgDir,
    CLAUDE_CODE_OAUTH_TOKEN: token,
    CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1",
  };
  // the egress proxy, when the office puts the intake behind one; Claude Code's own switches for
  // running as root in a container (IS_SANDBOX) and for asking nothing but the API
  for (const k of ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy", "IS_SANDBOX", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"]) {
    const v = process.env[k];
    if (v) env[k] = v;
  }
  return env;
}

/**
 * The ONE place an isolated model process is started. Returns the raw structured output —
 * callers must validate it.
 */
export async function runIsolated(
  prompt: string,
  schema: object,
  model = "haiku",
  session?: SessionOpts,
  images: ImageInput[] = [],
): Promise<unknown> {
  // One-shot runs get a throwaway sandbox; session runs keep theirs so the conversation persists.
  const sandbox = session?.dir ?? join(tmpdir(), `intake-${crypto.randomUUID()}`);
  const home = join(sandbox, "home");
  const cfgDir = join(sandbox, "cfg");
  mkdirSync(home, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  try {
    const sessionArgs = session
      ? [session.resume ? "--resume" : "--session-id", session.id, "--system-prompt", session.systemPrompt]
      : ["--no-session-persistence"];
    // The prompt (plus any images) always goes in as one stream-json user message on stdin.
    // With --json-schema this shows up as a single "StructuredOutput" tool, which only
    // returns the turn's output.
    const message = {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: prompt },
          ...images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mediaType, data: i.base64 } })),
        ],
      },
    };
    const proc = Bun.spawn(
      [
        "claude", "-p",
        "--input-format", "stream-json",
        "--output-format", "stream-json", "--verbose",
        "--model", model,
        "--tools", "",
        "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
        ...sessionArgs,
        "--json-schema", JSON.stringify(schema),
      ],
      {
        cwd: home,
        // A minimal environment: nothing of the pod's reaches the model process but the login.
        env: minimalEnv(home, cfgDir),
        stdin: new Blob([JSON.stringify(message) + "\n"]),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, RUN_TIMEOUT_MS);
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]).finally(() => clearTimeout(timer));
    if (timedOut) throw new Error(`intake timed out after ${RUN_TIMEOUT_MS / 1000}s`);
    return readRun(out, code, err);
  } finally {
    if (!session) rmSync(sandbox, { recursive: true, force: true });
  }
}

/**
 * The structured output of one run, from its stream-json output. The run's own init report must
 * be there and show nothing beyond the schema tool: a run that doesn't prove its isolation is
 * refused, whatever it answered.
 */
export function readRun(out: string, code: number, err = ""): unknown {
  let result: any = null;
  let checked = false;
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === "system" && ev.subtype === "init") {
      assertLockedDown(ev);
      checked = true;
    }
    if (ev.type === "result") result = ev;
  }
  if (code !== 0 && !result) throw new Error(`intake exited ${code}: ${(err || out).slice(0, 300)}`);
  if (!result) throw new Error("intake produced no result");
  if (!checked) throw new LockdownError("intake isolation unproven: the run sent no init report");
  if (result.is_error) throw new Error(`intake error: ${String(result.result).slice(0, 300)}`);
  return result.structured_output;
}

export class LockdownError extends Error {}

/** Refuse to use a run whose own init report shows anything beyond the schema tool. */
export function assertLockedDown(init: any): void {
  const tools: unknown = init.tools;
  const mcp: unknown = init.mcp_servers ?? [];
  if (!Array.isArray(tools) || !Array.isArray(mcp)) {
    throw new LockdownError("intake isolation unproven: the init report lists no tools");
  }
  const extra = tools.filter((t) => t !== "StructuredOutput");
  if (extra.length || mcp.length) {
    throw new LockdownError(`intake isolation violated: tools=${JSON.stringify(tools)} mcp=${JSON.stringify(mcp)}`);
  }
}

/** Canonical JSON (sorted keys) so the same proposal always hashes the same. */
export function canonical(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(canonical).join(",")}]`;
  if (x && typeof x === "object") {
    const o = x as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(x);
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
