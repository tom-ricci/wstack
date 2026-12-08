# backup

Backs up the office with [restic](https://restic.net): every agent's home, `/shared` and the
post office's records (the manager's volume), on a schedule, to any restic repository. Each volume
gets snapshots of its own, tagged `home:<id>`, `shared` or `post-office` (and `wstack` on all), so
one agent can be restored alone. After each backup, `restic forget --prune` keeps what
`programs.backup.keep` says, for each volume separately.

Turn it on in the chart's values:

```yaml
programs:
  backup:
    enabled: true
    repository: s3:https://<account>.r2.cloudflarestorage.com/<bucket>
    schedule: "03:00"        # or a cron expression: "0 */6 * * *"
    tz: America/New_York
    keep: { daily: 7, weekly: 4, monthly: 6 }
```

and make the Secret it reads (`programs.backup.secret`, `backup` by default). Every key in it
becomes an environment variable, so it holds `RESTIC_PASSWORD` and whatever the repository needs:

```sh
kubectl -n <office> create secret generic backup \
  --from-literal=RESTIC_PASSWORD=... \
  --from-literal=AWS_ACCESS_KEY_ID=... --from-literal=AWS_SECRET_ACCESS_KEY=...
```

S3 and S3-compatible stores (Cloudflare R2, MinIO...) take `AWS_ACCESS_KEY_ID` and
`AWS_SECRET_ACCESS_KEY`; R2 also wants `options: ["s3.region=auto"]`. B2 takes `B2_ACCOUNT_ID` and
`B2_ACCOUNT_KEY`; a REST server takes its user and password in the URL or in
`RESTIC_REST_USERNAME`/`RESTIC_REST_PASSWORD`. For sftp, mount a key with `volumes` and
`volumeMounts` and point ssh at it with
`options: ["sftp.command=ssh -i /ssh/key -o UserKnownHostsFile=/ssh/known_hosts <user>@<host> -s sftp"]`.
A local path needs a volume mounted there the same way. Keep `RESTIC_PASSWORD` somewhere other
than the office too: without it the backups can't be read.

The repository is made on the first run if it isn't there. The pod backs up as soon as it starts
when there is no backup yet, or when a scheduled time passed while it was down; a run that fails is
tried again 30 minutes later. Its log (`kubectl logs deploy/backup`) has a line per volume.

## How it runs

One Deployment, `backup`, with every one of those volumes mounted at `/backup/home/<id>`,
`/backup/shared` and `/backup/post-office`, and a scheduler of its own. It runs as root with only
the capabilities for reading every file and putting owners and modes back (`DAC_READ_SEARCH`,
`DAC_OVERRIDE`, `CHOWN`, `FOWNER`); nothing reaches it, it has no Kubernetes credentials, and it
reaches only out (to the repository).

**One node.** The volumes are ReadWriteOnce, which several pods can mount only on the same node.
On one node (k3s on a single machine, say) that is always so. With agents on several nodes, the
backup pod can't be scheduled unless their homes are on storage that more than one node can mount
(ReadWriteMany, or `home.hostPath` on a shared filesystem).

## Restore

Restores run in the same pod, with `kubectl exec`. This is the interface `wstack restore` calls:

```sh
kubectl -n <office> exec deploy/backup -- wstack-backup restore <id> --from <when>
kubectl -n <office> exec deploy/backup -- wstack-backup restore --volume shared --from <when>
kubectl -n <office> exec deploy/backup -- wstack-backup restore --volume post-office --from <when>
```

`<when>` is one of:

- `latest`: the newest backup;
- a date, `2026-12-01`: the newest backup taken that day or before, in `programs.backup.tz`;
- a time, `2026-12-01T12:00:00Z`: the newest backup taken then or before;
- a snapshot id (or the start of one), from `wstack-backup snapshots`.

What is in the home now is backed up first (tagged `before-restore`), so a restore can be undone:
restore that snapshot by its id, which the restore prints. Dates and `latest` never pick a
`before-restore` snapshot. The home is then made exactly as the snapshot had it: files the
snapshot doesn't have are deleted (caches left out of backups among them).

It exits 0 when the home was restored, and 1 with the reason on stderr when it wasn't (no such
agent, no snapshot for that date, the repository can't be reached); a failure before the restore
starts changes nothing.

**Stop the agent first**, and start it after: a restore under a running agent mixes its writes
with the snapshot's. The backup pod can't see whether an agent runs, so this is the caller's job:

```sh
wstack stop ada            # the manager scales agent-ada to 0
kubectl -n <office> exec deploy/backup -- wstack-backup restore ada --from 2026-12-01
wstack start ada
```

For `post-office`, stop the manager (`kubectl scale deploy/manager --replicas 0`, and back to 1
after); for `shared`, every agent.

Other commands, the same way:

```sh
wstack-backup snapshots [<id> | --volume shared]   # id, time (UTC) and tags, oldest first
wstack-backup now                                  # back up everything now, then forget and prune
```

## Tests

`bun test programs/backup` checks the schedule, the retention and restic's arguments; with restic
on the PATH (`nix shell nixpkgs#restic`) it also backs up and restores fake homes in a repository
in a temporary folder. The chart's part is `chart/test/backup.test.ts`.
