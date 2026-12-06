// Minimal Discord client for the Airlock bot: REST + gateway. No dependencies.
//
// Logging rule: log metadata only (ids, status codes, error bodies from Discord),
// never message or envelope text — this output may be read by an agent.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configPath } from "./config";

const API = "https://discord.com/api/v10";
const UA = "DiscordBot (airlock, 0.1)";

export function botToken(): string {
  const file = join(configPath(), "..", "intake-discord.token");
  if (!existsSync(file)) throw new Error(`airlock: missing Discord bot token ${file}`);
  return readFileSync(file, "utf8").trim();
}

export class DiscordError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message);
  }
}

export class Rest {
  constructor(private token: string) {}

  async request(method: string, path: string, body?: unknown): Promise<any> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(API + path, {
        method,
        headers: {
          Authorization: `Bot ${this.token}`,
          "User-Agent": UA,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (res.status === 429) {
        const j: any = await res.json().catch(() => ({}));
        await Bun.sleep(Math.ceil((j.retry_after ?? 1) * 1000));
        continue;
      }
      const text = await res.text();
      const parsed = text ? safeJson(text) : null;
      if (!res.ok) {
        throw new DiscordError(`${method} ${path} → ${res.status}: ${text.slice(0, 500)}`, res.status, parsed);
      }
      return parsed;
    }
    throw new DiscordError(`${method} ${path}: rate limited`, 429, null);
  }

  get = (p: string) => this.request("GET", p);
  post = (p: string, b?: unknown) => this.request("POST", p, b);
  patch = (p: string, b?: unknown) => this.request("PATCH", p, b);
}

function safeJson(t: string): unknown {
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}

// --- gateway -----------------------------------------------------------------

const FATAL_CLOSE = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

export interface GatewayOptions {
  token: string;
  intents: number;
  onDispatch: (event: string, data: any) => void | Promise<void>;
  log?: (msg: string) => void;
}

/**
 * Connects, heartbeats, resumes. Resolves never; rejects on a fatal close code
 * so the caller can exit non-zero instead of hanging with a dead socket.
 */
export async function runGateway(opts: GatewayOptions): Promise<never> {
  const log = opts.log ?? ((m: string) => console.error(`[gateway] ${m}`));
  const rest = new Rest(opts.token);
  const { url } = await rest.get("/gateway/bot");

  let seq: number | null = null;
  let sessionId: string | null = null;
  let resumeUrl: string | null = null;

  return new Promise<never>((_, reject) => {
    const connect = (resume: boolean) => {
      const base = resume && resumeUrl ? resumeUrl : url;
      const ws = new WebSocket(`${base}/?v=10&encoding=json`);
      let heartbeat: Timer | undefined;
      let acked = true;
      let closedByUs = false;

      const send = (op: number, d: unknown) => ws.send(JSON.stringify({ op, d }));
      const stop = () => heartbeat && clearInterval(heartbeat);
      const reconnect = (canResume: boolean, why: string) => {
        log(`reconnecting (${why}, resume=${canResume})`);
        closedByUs = true;
        stop();
        try {
          ws.close(4000);
        } catch {}
        setTimeout(() => connect(canResume), canResume ? 500 : 1000 + Math.random() * 4000);
      };

      ws.onmessage = async (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.s != null) seq = msg.s;
        switch (msg.op) {
          case 10: {
            const interval: number = msg.d.heartbeat_interval;
            const beat = () => {
              if (!acked) return reconnect(true, "missed heartbeat ack");
              acked = false;
              send(1, seq);
            };
            setTimeout(() => {
              beat();
              heartbeat = setInterval(beat, interval);
            }, interval * Math.random());
            if (resume && sessionId) send(6, { token: opts.token, session_id: sessionId, seq });
            else
              send(2, {
                token: opts.token,
                intents: opts.intents,
                properties: { os: "linux", browser: "airlock", device: "airlock" },
              });
            break;
          }
          case 11:
            acked = true;
            break;
          case 1:
            send(1, seq);
            break;
          case 7:
            reconnect(true, "server requested reconnect");
            break;
          case 9:
            if (!msg.d) {
              sessionId = null;
              seq = null;
            }
            reconnect(Boolean(msg.d), "invalid session");
            break;
          case 0:
            if (msg.t === "READY") {
              sessionId = msg.d.session_id;
              resumeUrl = msg.d.resume_gateway_url;
              log(`ready as ${msg.d.user?.username} (${msg.d.user?.id})`);
            } else if (msg.t === "RESUMED") {
              log("resumed");
            }
            try {
              await opts.onDispatch(msg.t, msg.d);
            } catch (e) {
              log(`dispatch ${msg.t} handler error: ${e instanceof Error ? e.message : e}`);
            }
            break;
        }
      };

      ws.onclose = (ev) => {
        stop();
        if (closedByUs) return;
        if (FATAL_CLOSE.has(ev.code)) {
          reject(new Error(`gateway closed with fatal code ${ev.code}: ${ev.reason}`));
          return;
        }
        log(`socket closed (${ev.code}); resuming`);
        setTimeout(() => connect(Boolean(sessionId)), 1000);
      };
      ws.onerror = () => log("socket error");
    };
    connect(false);
  });
}
