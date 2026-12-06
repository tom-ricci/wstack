// A small GitHub API client over fetch. The token is the one the chart hands airlock's pod (the
// Secret named by programs.airlock.github.secret); it is only ever sent to api.github.com.

const API = "https://api.github.com/";

export interface GHResponse {
  status: number;
  headers: Record<string, string>;
  body: any;
}

export class GHError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface GitHubApi {
  api(path: string, opts?: { method?: string; headers?: Record<string, string> }): Promise<GHResponse>;
  graphql(query: string, variables: Record<string, string | number>): Promise<any>;
  whoami(): Promise<{ login: string; id: number }>;
}

export class GitHub implements GitHubApi {
  constructor(
    private token: string,
    private fetcher: typeof fetch = fetch,
  ) {
    if (!token) throw new Error("airlock: no GitHub token");
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "wstack-airlock",
      ...extra,
    };
  }

  /** A REST call. `path` is relative to the API, or a full api.github.com URL from a response. */
  async api(path: string, opts: { method?: string; headers?: Record<string, string> } = {}): Promise<GHResponse> {
    if (path.startsWith(API)) path = path.slice(API.length);
    if (/^[a-z]+:/i.test(path)) throw new GHError(`not a GitHub API path: ${path.slice(0, 100)}`);
    const method = opts.method ?? "GET";
    const res = await this.fetcher(API + path.replace(/^\/+/, ""), {
      method,
      headers: this.headers(opts.headers),
      signal: AbortSignal.timeout(30_000),
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
    const text = await res.text();
    let body: any = null;
    if (text.trim()) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    if (res.status === 304) return { status: 304, headers, body: null };
    if (res.status >= 400) {
      throw new GHError(`GitHub ${method} ${path}: HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`, res.status);
    }
    return { status: res.status, headers, body };
  }

  async graphql(query: string, variables: Record<string, string | number>): Promise<any> {
    const res = await this.fetcher(`${API}graphql`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(30_000),
    });
    const data: any = await res.json().catch(() => null);
    if (!res.ok || !data) throw new GHError(`graphql failed: HTTP ${res.status}`, res.status);
    if (data.errors) throw new GHError(`graphql errors: ${JSON.stringify(data.errors).slice(0, 300)}`);
    return data.data;
  }

  /** The token's own account: it must be the one the values name. */
  async whoami(): Promise<{ login: string; id: number }> {
    const { body } = await this.api("user");
    return { login: String(body.login), id: Number(body.id) };
  }
}
