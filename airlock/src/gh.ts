// Thin wrapper around the `gh` CLI, so airlock never handles GitHub tokens itself.
//
// Calls run as gh's active account (the bot), with GH_TOKEN/GITHUB_TOKEN removed
// from the environment so an inherited override can't change who airlock acts as.

const API_PREFIX = "https://api.github.com/";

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

function env(): Record<string, string> {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== "GH_TOKEN" && k !== "GITHUB_TOKEN") e[k] = v;
  }
  return e;
}

async function run(cmd: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, { env: env(), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

export async function api(
  path: string,
  opts: { method?: string; headers?: Record<string, string> } = {},
): Promise<GHResponse> {
  if (path.startsWith(API_PREFIX)) path = path.slice(API_PREFIX.length);
  const method = opts.method ?? "GET";
  const cmd = ["gh", "api", "-i", "-X", method, path];
  for (const [k, v] of Object.entries(opts.headers ?? {})) cmd.push("-H", `${k}: ${v}`);

  const { stdout, stderr } = await run(cmd);
  if (!stdout.startsWith("HTTP/")) {
    throw new GHError(`gh api ${method} ${path} failed: ${stderr.trim().slice(0, 300)}`);
  }
  const sep = stdout.includes("\r\n\r\n") ? "\r\n\r\n" : "\n\n";
  const cut = stdout.indexOf(sep);
  const head = cut === -1 ? stdout : stdout.slice(0, cut);
  const rawBody = cut === -1 ? "" : stdout.slice(cut + sep.length);
  const lines = head.split(/\r?\n/);
  const status = Number(lines[0]?.split(" ")[1]);
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const i = line.indexOf(":");
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  let body: any = null;
  if (rawBody.trim()) {
    try {
      body = JSON.parse(rawBody);
    } catch {
      body = rawBody;
    }
  }
  if (status >= 400) {
    throw new GHError(`gh api ${method} ${path}: HTTP ${status}: ${JSON.stringify(body).slice(0, 300)}`, status);
  }
  return { status, headers, body };
}

export async function graphql(query: string, variables: Record<string, string | number>): Promise<any> {
  const cmd = ["gh", "api", "graphql", "-f", `query=${query}`];
  // -F sends a number as a number (GraphQL Int); -f always sends a string.
  for (const [k, v] of Object.entries(variables)) cmd.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
  const { code, stdout, stderr } = await run(cmd);
  if (code !== 0) throw new GHError(`graphql failed: ${stderr.trim().slice(0, 300)}`);
  const data = JSON.parse(stdout);
  if (data.errors) throw new GHError(`graphql errors: ${JSON.stringify(data.errors)}`);
  return data.data;
}
