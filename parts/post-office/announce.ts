/**
 * A deploy's patch notes, for people: posted to a Discord channel through a webhook. The agents
 * get the same notes in their fresh-session notice (handoff.ts); this is the operator's copy.
 * `switchboard-prepare announce` runs it on the host, which can reach Discord; the manager can't.
 */

import { chunk } from '@wstack/common/format.ts'
import { postWebhook, redact, refusal } from '@wstack/common/webhook.ts'

export type AnnounceResult = { posted: number; error?: string }
export type AnnounceOptions = { webhook: string; reason?: string; fetcher?: typeof fetch; sleep?: (ms: number) => Promise<unknown> }

/** Discord's SUPPRESS_EMBEDS: the notes' links stay links, without a preview card each. */
const SUPPRESS_EMBEDS = 1 << 2

/**
 * Posts the notes to the webhook, split into messages Discord accepts. Mentions are switched off,
 * so a PR title can't ping anyone. A 429 is waited out once; any other failure stops the post.
 * Never throws: the error comes back in the result, without the webhook's URL.
 */
export async function announce(
  notes: string,
  options: AnnounceOptions,
): Promise<AnnounceResult> {
  const body = notes.trim()
  if (!body) return { posted: 0 }
  try {
    return await post(body, options)
  } catch (e) {
    return { posted: 0, error: redact(String(e)) }
  }
}

async function post(body: string, options: AnnounceOptions): Promise<AnnounceResult> {
  const title = `**What changed for the agents${options.reason ? ` (${options.reason})` : ''}**`
  let posted = 0
  for (const content of chunk(`${title}\n${body}`)) {
    const response = await postWebhook(options.webhook, { content, allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS }, { retries: 1, fetcher: options.fetcher, sleep: options.sleep })
    if (!response.ok) return { posted, error: await refusal(response) }
    posted++
  }
  return { posted }
}
