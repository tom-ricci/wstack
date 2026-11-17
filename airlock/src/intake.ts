// The isolated model runner and shared helpers.
//
// `runIsolated` is the ONE place a model process is started (DESIGN.md → "Isolation
// recipe"): no tools, no MCP servers, its own HOME/config dir, a minimal environment,
// a JSON schema for the output and a hard timeout. The intake agent (agent.ts) uses it
// with a persistent session.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { configPath, stateDir } from "./config";

export const KINDS = ["reply", "review_pr", "change_code", "open_issue", "other", "none"] as const;
export type Kind = (typeof KINDS)[number];
/** Credentials for the intake. Production: a dedicated long-lived token from
 *  `claude setup-token`, stored outside the repo. Never the main credentials file. */
export function hasIntakeToken(): boolean {
  try {
    intakeToken();
    return true;
  } catch {
    return false;
  }
}

function intakeToken(): string {
  const file = join(configPath(), "..", "intake.token");
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  const env = process.env.AIRLOCK_INTAKE_TOKEN;
  if (env) return env;
  throw new Error(`airlock: no intake token (create ${file} with \`claude setup-token\`)`);
}

const RUN_TIMEOUT_MS = 120_000;

/**
 * The ONE place an isolated model process is started (DESIGN.md → "Isolation recipe").
 * No tools, no MCP servers, empty HOME/config dir, minimal environment, a JSON schema
 * for the output, and a hard timeout that kills the process. Returns the raw
 * structured output — callers must validate it.
 */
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

export async function runIsolated(
  prompt: string,
  schema: object,
  model = "haiku",
  session?: SessionOpts,
  images: ImageInput[] = [],
): Promise<unknown> {
  // One-shot runs get a throwaway sandbox; session runs keep theirs so the conversation persists.
  const sandbox = session?.dir ?? join(stateDir(), "intake-sandbox", crypto.randomUUID());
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
        // A minimal environment: no gh/Discord/SSH credentials reachable even via env.
        env: {
          PATH: process.env.PATH ?? "/bin:/usr/bin",
          HOME: home,
          CLAUDE_CONFIG_DIR: cfgDir,
          CLAUDE_CODE_OAUTH_TOKEN: intakeToken(),
          CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1",
        },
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
    let result: any = null;
    for (const line of out.split("\n")) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (ev.type === "system" && ev.subtype === "init") assertLockedDown(ev);
        if (ev.type === "result") result = ev;
      } catch (e) {
        if (e instanceof LockdownError) throw e;
      }
    }
    if (code !== 0 && !result) throw new Error(`intake exited ${code}: ${(err || out).slice(0, 300)}`);
    if (!result) throw new Error("intake produced no result");
    if (result.is_error) throw new Error(`intake error: ${String(result.result).slice(0, 300)}`);
    return result.structured_output;
  } finally {
    if (!session) rmSync(sandbox, { recursive: true, force: true });
  }
}

class LockdownError extends Error {}

/** Refuse to use a run whose own init report shows anything beyond the schema tool. */
function assertLockedDown(init: any): void {
  const tools: string[] = init.tools ?? [];
  const extra = tools.filter((t) => t !== "StructuredOutput");
  if (extra.length || (init.mcp_servers ?? []).length) {
    throw new LockdownError(`intake isolation violated: tools=${JSON.stringify(tools)} mcp=${JSON.stringify(init.mcp_servers)}`);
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
