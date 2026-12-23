// airlock's configuration: one JSON file the chart writes (the ConfigMap airlock), read once at
// start. Secrets are never in it: the GitHub token and the program token come in the environment.
import { readFileSync } from "node:fs";

/** The file as the chart writes it (chart/templates/airlock.yaml). */
export interface ConfigFile {
  /** The agent approved work goes to (its id in the office), when it all goes to one. */
  agent?: string;
  /** In place of `agent`: work goes to airlock's channel, and the router gives it to whichever agent fits. */
  channel?: string;
  /** How people call that agent; used in the intake's words and on cards. */
  agentName?: string;
  /** Where airlock keeps its database. */
  dataDir: string;
  /** The intake service, e.g. http://airlock-intake.office.svc:8767 */
  intake: string;
  /** Discord user ids of the office's admins: the only people who can decide on a card. */
  admins: string[];
  github: {
    /** The account airlock reads notifications for (the token's own account). */
    login: string;
    /** GitHub user ids (numbers) whose own activity goes straight to the agent, with no card. */
    owners?: number[];
    /** Repositories airlock listens to ("owner/*" globs). Default: the account's own. */
    repos?: string[];
    /** Notification reasons airlock turns into events. */
    reasons?: string[];
  };
}

export interface Config {
  /** Where work goes: one agent, or airlock's channel (the post office knows which). */
  to: { agent: string } | "channel";
  /** Who that is, in words. */
  agentName: string;
  dataDir: string;
  intakeUrl: string;
  botLogin: string;
  /** The GitHub account's numeric id, looked up from the token at start (0 until then). */
  botUserId: number;
  repoAllowlist: string[];
  reasons: Set<string>;
  ownerGithubIds: Set<number>;
  ownerDiscordIds: Set<string>;
}

export const DEFAULT_REASONS = [
  "mention", "team_mention", "review_requested", "assign", "author", "comment",
  "subscribed", "state_change", "security_alert", "ci_activity",
];

// Shell-style glob ("owner/*") → anchored RegExp. Only * and ? are special.
function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

export function repoAllowed(cfg: Pick<Config, "repoAllowlist">, fullName: string): boolean {
  return cfg.repoAllowlist.some((pat) => globToRegExp(pat).test(fullName));
}

export function parseConfig(raw: ConfigFile): Config {
  const problems: string[] = [];
  if (!raw.agent && !raw.channel) problems.push("neither agent nor channel is set");
  if (raw.agent && raw.channel) problems.push("agent and channel are both set: work goes to one of them");
  if (!raw.dataDir) problems.push("dataDir is not set");
  if (!raw.intake) problems.push("intake is not set");
  if (!raw.github?.login) problems.push("github.login is not set");
  if (!raw.admins?.length) problems.push("no admins: nobody could decide on a card");
  if (problems.length) throw new Error(`airlock: ${problems.join("; ")}`);
  const repos = raw.github.repos?.length ? raw.github.repos : [`${raw.github.login}/*`];
  return {
    to: raw.agent ? { agent: raw.agent } : "channel",
    agentName: raw.agentName || raw.agent || "the agents",
    dataDir: raw.dataDir,
    intakeUrl: raw.intake,
    botLogin: raw.github.login,
    botUserId: 0,
    repoAllowlist: [...repos],
    reasons: new Set(raw.github.reasons?.length ? raw.github.reasons : DEFAULT_REASONS),
    ownerGithubIds: new Set((raw.github.owners ?? []).map(Number)),
    ownerDiscordIds: new Set(raw.admins.map(String)),
  };
}

export function loadConfig(path: string): Config {
  return parseConfig(JSON.parse(readFileSync(path, "utf8")) as ConfigFile);
}
