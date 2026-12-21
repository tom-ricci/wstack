import { createWriteStream, mkdirSync, renameSync, rmSync, statSync } from 'fs'
import { join } from 'path'
import { pipeline } from 'stream/promises'

/**
 * Streams a file to disk, so a big one (a screen recording can be hundreds of MB) never sits in
 * memory. It goes through a .part file, so a cut-off download never looks finished.
 */
export async function saveTo(url: string, path: string, get: typeof fetch = fetch): Promise<void> {
  const part = `${path}.part`
  try {
    const response = await get(url)
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
    await pipeline(response.body, createWriteStream(part))
    // A cut-off download is one shorter than the server said it was sending. The size the
    // message lists is no guide: Discord can serve an image re-encoded, bigger or smaller.
    // A compressed body arrives unpacked, so its length header says nothing about the file.
    const sent = response.headers.get('content-encoding') ? null : response.headers.get('content-length')
    const got = statSync(part).size
    if (sent !== null && got !== Number(sent)) throw new Error(`got ${got} of ${sent} bytes`)
    renameSync(part, path)
  } catch (e) {
    rmSync(part, { force: true })
    throw e
  }
}

/** Saves a message's files into dir, each under a name of its own, and answers where they are. */
export async function saveAll(files: { id: string; name: string; url: string }[], dir: string): Promise<string[]> {
  mkdirSync(dir, { recursive: true })
  const paths: string[] = []
  for (const file of files) {
    const ext = (file.name.includes('.') ? file.name.slice(file.name.lastIndexOf('.') + 1) : 'bin').replace(/[^a-zA-Z0-9]/g, '') || 'bin'
    const path = join(dir, `${Date.now()}-${file.id}.${ext}`)
    await saveTo(file.url, path).catch(e => {
      throw new Error(`couldn't download ${file.name}: ${e instanceof Error ? e.message : e}`)
    })
    paths.push(path)
  }
  return paths
}

/** What download_attachment answers the agent. */
export function downloaded(paths: string[]): string {
  return paths.length === 0 ? 'message has no attachments' : `downloaded ${paths.length} attachment(s):\n${paths.map(p => '  ' + p).join('\n')}`
}
