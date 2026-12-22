/** The store, ClickHouse, over its HTTP interface: as much of it as the collector and wstack-logs use. */

export type StoreConfig = { url: string; user: string; password: string }

export class Clickhouse {
  constructor(private readonly config: StoreConfig) {}

  /** Runs a statement and gives its output as text. */
  async run(sql: string, settings: Record<string, string> = {}, body?: string): Promise<string> {
    const url = new URL(this.config.url)
    // with a body, the statement goes in the address and the body is its data
    if (body !== undefined) url.searchParams.set('query', sql)
    for (const [k, v] of Object.entries(settings)) url.searchParams.set(k, v)
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'X-ClickHouse-User': this.config.user, 'X-ClickHouse-Key': this.config.password },
      body: body ?? sql,
      signal: AbortSignal.timeout(120_000),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(text.trim().slice(0, 1000) || `the store answered ${response.status}`)
    return text
  }

  async rows<T>(sql: string, settings: Record<string, string> = {}): Promise<T[]> {
    const text = await this.run(`${sql} FORMAT JSONEachRow`, { output_format_json_quote_64bit_integers: '0', ...settings })
    return text.split('\n').filter(Boolean).map(l => JSON.parse(l) as T)
  }

  async insert(table: string, rows: object[]): Promise<void> {
    if (!rows.length) return
    await this.run(
      `INSERT INTO ${table} FORMAT JSONEachRow`,
      {
        date_time_input_format: 'best_effort',
        // the store gathers small inserts for a moment and writes them as one; a big one goes in alone
        ...(rows.length < 1000 ? { async_insert: '1', wait_for_async_insert: '1', async_insert_use_adaptive_busy_timeout: '0', async_insert_busy_timeout_ms: '100' } : { async_insert: '0' }),
      },
      rows.map(r => JSON.stringify(r)).join('\n'),
    )
  }
}
