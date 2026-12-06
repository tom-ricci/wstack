/**
 * Posting through a Discord webhook, for the two things that do: a deploy's patch notes
 * (announce.ts) and the front door's asks (sb/webhook.ts). A webhook's URL is a secret (it posts
 * as the webhook), so error text never carries it.
 */

export type WebhookOptions = {
  /** How many times a 429 is waited out, for as long as Discord says (30 s at most). */
  retries: number
  /** The thread or forum post to post into. */
  thread?: string
  fetcher?: typeof fetch
  sleep?: (ms: number) => Promise<unknown>
}

export function redact(text: string): string {
  return text.replace(/\/webhooks\/\d+\/[\w-]+/g, '/webhooks/<secret>')
}

/** Posts one message and answers with what Discord said, whatever it said. */
export async function postWebhook(webhook: string, body: Record<string, unknown>, options: WebhookOptions): Promise<Response> {
  const fetcher = options.fetcher ?? fetch
  const sleep = options.sleep ?? ((ms: number) => new Promise(r => setTimeout(r, ms)))
  const url = new URL(webhook)
  // wait: Discord answers once the message is posted, so an error is seen here
  url.searchParams.set('wait', 'true')
  if (options.thread) url.searchParams.set('thread_id', options.thread)
  const payload = JSON.stringify(body)
  const send = () => fetcher(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload })
  let response = await send()
  for (let tries = 0; response.status === 429 && tries < options.retries; tries++) {
    const after = Number(((await response.json().catch(() => ({}))) as { retry_after?: number }).retry_after ?? 1)
    await sleep(Math.min(after, 30) * 1000)
    response = await send()
  }
  return response
}

/** What Discord refused with, in words, without the webhook's URL. */
export async function refusal(response: Response): Promise<string> {
  return redact(`Discord answered ${response.status}: ${(await response.text().catch(() => '')).slice(0, 200)}`)
}
