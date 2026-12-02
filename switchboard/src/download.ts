import { createWriteStream, renameSync, rmSync, statSync } from 'fs'
import { pipeline } from 'stream/promises'

/**
 * Streams a file to disk, so a big one (a screen recording can be hundreds of MB) never sits in
 * memory. It goes through a .part file, so a cut-off download never looks finished.
 */
export async function saveTo(url: string, path: string, bytes?: number, get: typeof fetch = fetch): Promise<void> {
  const part = `${path}.part`
  try {
    const response = await get(url)
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
    await pipeline(response.body, createWriteStream(part))
    const got = statSync(part).size
    if (bytes !== undefined && got !== bytes) throw new Error(`got ${got} of ${bytes} bytes`)
    renameSync(part, path)
  } catch (e) {
    rmSync(part, { force: true })
    throw e
  }
}
