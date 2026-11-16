// Configuration and state locations. Both live outside the repo.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function configPath(): string {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "airlock", "config.json");
}

export function stateDir(): string {
  const base = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  const dir = join(base, "airlock");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export interface Config {
  botUserId: number;
  repoAllowlist: string[];
  reasons: Set<string>;
  ownerGithubIds: Set<number>;
  ownerDiscordIds: Set<string>;
}

// Shell-style glob ("owner/*") → anchored RegExp. Only * and ? are special.
function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

export function repoAllowed(cfg: Config, fullName: string): boolean {
  return cfg.repoAllowlist.some((pat) => globToRegExp(pat).test(fullName));
}

export function loadConfig(): Config {
  const p = configPath();
  if (!existsSync(p)) {
    throw new Error(`airlock: missing config ${p} (see config.example.json)`);
  }
  const raw = JSON.parse(readFileSync(p, "utf8"));
  const gh = raw.github;
  const owners = raw.owners ?? {};
  return {
    botUserId: Number(gh.bot_user_id),
    repoAllowlist: [...gh.repo_allowlist],
    reasons: new Set<string>(gh.reasons ?? ["mention"]),
    ownerGithubIds: new Set<number>((owners.github_user_ids ?? []).map(Number)),
    ownerDiscordIds: new Set<string>((owners.discord_user_ids ?? []).map(String)),
  };
}
