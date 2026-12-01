/**
 * A deploy's patch notes, for people: posted to a Discord channel through a webhook. The agents
 * get the same notes in their fresh-session notice (handoff.ts); this is the operator's copy.
 * `switchboard-prepare announce` runs it on the host, which can reach Discord; the manager can't.
 */

import { chunk } from './format.ts'

export type AnnounceResult = { posted: number; error?: string }
export type AnnounceOptions = { webhook: string; reason?: string; fetcher?: typeof fetch; sleep?: (ms: number) => Promise<unknown> }

/** Discord's SUPPRESS_EMBEDS: the notes' links stay links, without a preview card each. */
const SUPPRESS_EMBEDS = 1 << 2

/** A webhook URL is a secret (it posts as the webhook): error text never carries it. */
function redact(text: string): string {
  return text.replace(/\/webhooks\/\d+\/[\w-]+/g, '/webhooks/<secret>')
}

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

async function post(
  body: string,
  options: AnnounceOptions,
): Promise<AnnounceResult> {
  const fetcher = options.fetcher ?? fetch
  const sleep = options.sleep ?? Bun.sleep
  const url = new URL(options.webhook)
  // wait: Discord answers once the message is posted, so an error is seen here
  url.searchParams.set('wait', 'true')
  const title = `**What changed for the agents${options.reason ? ` (${options.reason})` : ''}**`
  let posted = 0
  for (const content of chunk(`${title}\n${body}`)) {
    const send = () =>
      fetcher(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content, allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS }),
      })
    let response = await send()
    if (response.status === 429) {
      const after = Number(((await response.json().catch(() => ({}))) as { retry_after?: number }).retry_after ?? 1)
      await sleep(Math.min(after, 30) * 1000)
      response = await send()
    }
    if (!response.ok) return { posted, error: redact(`Discord answered ${response.status}: ${(await response.text().catch(() => '')).slice(0, 200)}`) }
    posted++
  }
  return { posted }
}
