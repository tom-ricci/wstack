// GitHub source adapter.
//
// Polls the bot's notifications and turns each relevant one into an envelope.
// Everything in `provenance` comes from GitHub's API metadata, never from text a
// user wrote; everything user-written goes in `content` and is untrusted.
import { type Config, repoAllowed } from "./config";
import * as gh from "./gh";
import type { Store } from "./store";

const AUTHOR = "author { __typename login ... on User { databaseId } ... on Bot { databaseId } }";
const EDIT = "createdAt lastEditedAt includesCreatedEdit editor { login }";

// One query covers every kind of node a notification can point at.
export const NODE_QUERY = `
query($id: ID!) {
  node(id: $id) {
    __typename
    ... on IssueComment { databaseId url body ${AUTHOR} ${EDIT} }
    ... on PullRequestReviewComment { databaseId url body ${AUTHOR} ${EDIT} }
    ... on PullRequestReview { databaseId url body ${AUTHOR} ${EDIT} }
    ... on Issue { number url body ${AUTHOR} ${EDIT} }
    ... on PullRequest { number url body ${AUTHOR} ${EDIT} }
  }
}`;

export interface GithubProvenance {
  repo: string;
  thread: { type: string; number: number | null };
  node_type: string;
  comment_id: number | null;
  url: string | null;
  author_id: number | null;
  author_login: string | null;
  author_is_owner: boolean;
  edited: boolean;
  reason: string;
  created_at: string | null;
}

export interface GithubContent {
  thread_title: string;
  body: string;
}

const THREAD_TYPES: Record<string, string> = { Issue: "issue", PullRequest: "pull" };

function threadNumber(subjectUrl: string | null | undefined): number | null {
  // .../repos/{owner}/{repo}/issues/{n}  or  .../pulls/{n}
  const tail = subjectUrl?.replace(/\/+$/, "").split("/").pop();
  return tail && /^\d+$/.test(tail) ? Number(tail) : null;
}

/** Conservative: any sign of an edit counts. Users with write access can edit
 *  other people's comments, so an edited comment can't be trusted as its author's. */
export function isEdited(node: any): boolean {
  return Boolean(node?.lastEditedAt || node?.includesCreatedEdit || node?.editor);
}

/** GitHub App / bot accounts: typename Bot, or the "[bot]" login suffix. */
export function isAutomated(author: { __typename?: string; login?: string } | null | undefined): boolean {
  return author?.__typename === "Bot" || Boolean(author?.login?.endsWith("[bot]"));
}

const markRead = (threadId: string) => gh.api(`notifications/threads/${threadId}`, { method: "PATCH" });

/** One poll. Returns the number of new envelopes stored. */
export async function pollOnce(store: Store, cfg: Config, log = console.error): Promise<number> {
  const headers: Record<string, string> = {};
  const lastModified = store.get("github.last_modified");
  if (lastModified) headers["If-Modified-Since"] = lastModified;

  let resp: gh.GHResponse;
  try {
    resp = await gh.api("notifications", { headers });
  } catch (e) {
    if (e instanceof gh.GHError && e.status === 304) return 0;
    throw e;
  }
  if (resp.status === 304) return 0;
  if (resp.headers["last-modified"]) store.set("github.last_modified", resp.headers["last-modified"]);
  if (resp.headers["x-poll-interval"]) store.set("github.poll_interval", resp.headers["x-poll-interval"]);

  let created = 0;
  for (const n of (resp.body ?? []) as any[]) {
    const threadId: string = n.id;
    const repo: string = n.repository.full_name;
    const reason: string = n.reason;
    const subject = n.subject ?? {};

    if (!repoAllowed(cfg, repo)) {
      log(`skip ${repo}: repo not allowlisted`);
      await markRead(threadId);
      continue;
    }
    if (!cfg.reasons.has(reason)) {
      log(`skip ${repo} thread ${threadId}: reason ${reason}`);
      await markRead(threadId);
      continue;
    }
    const target: string | undefined = subject.latest_comment_url || subject.url;
    if (!target) {
      await markRead(threadId);
      continue;
    }

    const rest = (await gh.api(target)).body;
    const node = (await gh.graphql(NODE_QUERY, { id: rest.node_id })).node;
    if (!node) {
      await markRead(threadId);
      continue;
    }
    const author = node.author ?? {};
    const authorId: number | null = author.databaseId ?? null;
    // Automated accounts (CI, deploy previews, dependabot…) are never requests to Verity.
    // Dropping them here means no adapter downstream has to recognize them.
    if (isAutomated(author)) {
      log(`skip ${repo} thread ${threadId}: automated author ${author.login}`);
      await markRead(threadId);
      continue;
    }
    if (authorId === cfg.botUserId) {
      await markRead(threadId); // our own activity
      continue;
    }

    const provenance: GithubProvenance = {
      repo,
      thread: { type: THREAD_TYPES[subject.type] ?? String(subject.type ?? "").toLowerCase(), number: threadNumber(subject.url) },
      node_type: node.__typename,
      comment_id: node.databaseId ?? null,
      url: node.url ?? null,
      author_id: authorId,
      author_login: author.login ?? null,
      author_is_owner: authorId !== null && cfg.ownerGithubIds.has(authorId),
      edited: isEdited(node),
      reason,
      created_at: node.createdAt ?? null,
    };
    const content: GithubContent = { thread_title: subject.title ?? "", body: node.body ?? "" };
    // A later edit gets a new envelope (and will be marked edited).
    const dedupe = `github:${rest.node_id}:${node.lastEditedAt ?? node.createdAt}`;
    const id = store.addEnvelope("gh", dedupe, provenance, content);
    if (id) {
      created++;
      log(`envelope ${id} from ${author.login} (${reason})`);
    }
    await markRead(threadId);
  }
  return created;
}

export async function pollForever(store: Store, cfg: Config): Promise<never> {
  for (;;) {
    try {
      await pollOnce(store, cfg);
    } catch (e) {
      console.error(`poll failed: ${e instanceof Error ? e.message : e}`);
    }
    const interval = Number(store.get("github.poll_interval") ?? 60);
    await Bun.sleep(Math.max(interval, 60) * 1000);
  }
}
