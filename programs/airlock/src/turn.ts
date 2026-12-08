// One turn of the intake's conversation, as airlock and the intake service both see it: what
// airlock sends (POST /turn) and the checked output that comes back. Both sides validate it.
import { KINDS, type Kind } from "./intake";

export const MESSAGE_MAX = 1900; // Discord message limit is 2000
export const SUMMARY_MAX = 1500; // keeps the card short enough to read on a phone

export const TURN_SCHEMA = {
  type: "object",
  properties: {
    message: { type: "string", maxLength: MESSAGE_MAX },
    kind: { type: "string", enum: KINDS },
    summary: { type: "string", maxLength: SUMMARY_MAX },
  },
  required: ["message", "kind", "summary"],
  additionalProperties: false,
};

/** An image going with an admin's message, base64 (the post office's ImageIn shape). */
export interface TurnImage {
  type: string;
  data: string;
}

/**
 * What airlock sends the intake. `text` is already written out by airlock's code: the status
 * block, then the admin's message or the event with its untrusted text fenced.
 */
export interface TurnRequest {
  /** operator: an admin's DM (the turn must answer); event: something from outside (may stay quiet). */
  kind: "operator" | "event";
  text: string;
  images?: TurnImage[];
}

export interface TurnOutput {
  message: string;
  kind: Kind;
  summary: string;
}

export function validateTurn(x: unknown, opts: { allowEmptyMessage: boolean }): TurnOutput {
  if (typeof x !== "object" || x === null || Array.isArray(x)) throw new Error("turn output is not an object");
  const keys = Object.keys(x).sort().join(",");
  if (keys !== "kind,message,summary") throw new Error(`unexpected keys: ${keys}`);
  const { message, kind, summary } = x as Record<string, unknown>;
  if (typeof message !== "string" || message.length > MESSAGE_MAX) throw new Error("bad message");
  if (!opts.allowEmptyMessage && !message.trim()) throw new Error("empty message");
  if (typeof kind !== "string" || !(KINDS as readonly string[]).includes(kind)) throw new Error(`bad kind: ${kind}`);
  if (typeof summary !== "string" || summary.length > SUMMARY_MAX) throw new Error("bad summary");
  if (kind !== "none" && !summary.trim()) throw new Error("proposal without a summary");
  return { message: message.trim(), kind: kind as Kind, summary: summary.trim() };
}

/** airlock's side: asks the intake service for one turn, and checks the answer again. */
export interface Intake {
  turn(req: TurnRequest): Promise<TurnOutput>;
}

export function httpIntake(base: string, fetcher: typeof fetch = fetch): Intake {
  return {
    async turn(req) {
      const res = await fetcher(new URL("/turn", base), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(req),
        // a turn may take the service's whole timeout, and wait behind another turn
        signal: AbortSignal.timeout(300_000),
      });
      const body: any = await res.json().catch(() => null);
      if (!res.ok) throw new Error(`intake service: HTTP ${res.status}: ${String(body?.error ?? "").slice(0, 300)}`);
      return validateTurn(body, { allowEmptyMessage: req.kind === "event" });
    },
  };
}
