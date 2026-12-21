/**
 * Blind runs as Kubernetes Jobs (see parts/blind and parts/desk/blind.ts). The post office starts
 * one Job per run when an agent's desk asks over its link, and deletes them when it asks to stop.
 *
 * A run's pod knows nothing of the office: an empty home, no service account token, no service
 * links, a generic hostname, the image's /etc/codex hidden, and in its environment only where its
 * caller's gateway is and the run's token. Its labels (wstack/role: blind, for the network policy
 * that keeps it off the cluster's addresses but its caller's gateway, and whose run it is, for the
 * office's own bookkeeping) are not visible inside it. Finished Jobs go after ten minutes.
 */

import { randomBytes } from 'crypto'
import { readFileSync } from 'fs'

export type BlindJobs = {
  start(agent: string, runs: { id: string; token: string }[], gateway: string): Promise<void>
  stop(agent: string, ids: string[]): Promise<void>
}

export type BlindJobsConfig = {
  namespace: string
  /** The agents' image (with wstack-blind-run in it), and an agent's own where it has one: a run gets its caller's. */
  image: string
  images?: Record<string, string>
  imagePullPolicy?: string
  imagePullSecrets?: { name: string }[]
  /** Like an agent's: none by default, so a run competes for the machine as agents do. */
  resources?: Record<string, unknown>
  /** The chart's labels every object of the office carries (release, part-of). */
  labels?: Record<string, string>
}

/** A label value from a run id (they are made of letters, digits and dashes already). */
const labelValue = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 63).replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')

/** The Job of one run. */
export function blindJob(config: BlindJobsConfig, agent: string, run: { id: string; token: string }, gateway: string, name = `blind-${randomBytes(5).toString('hex')}`) {
  const labels = { ...(config.labels ?? {}), 'wstack/role': 'blind', 'wstack/blind-of': labelValue(agent), 'wstack/blind-run': labelValue(run.id) }
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name, namespace: config.namespace, labels },
    spec: {
      backoffLimit: 0,
      ttlSecondsAfterFinished: 600,
      template: {
        metadata: { labels },
        spec: {
          restartPolicy: 'Never',
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          hostname: 'research',
          securityContext: { runAsUser: 1500, runAsGroup: 1500, runAsNonRoot: true, fsGroup: 1500 },
          ...(config.imagePullSecrets?.length ? { imagePullSecrets: config.imagePullSecrets } : {}),
          containers: [
            {
              name: 'run',
              image: config.images?.[agent] ?? config.image,
              ...(config.imagePullPolicy ? { imagePullPolicy: config.imagePullPolicy } : {}),
              command: ['wstack-blind-run'],
              workingDir: '/home/claude',
              env: [
                { name: 'HOME', value: '/home/claude' },
                { name: 'WSTACK_BLIND_GATEWAY', value: gateway },
                { name: 'WSTACK_BLIND_TOKEN', value: run.token },
              ],
              resources: config.resources ?? {},
              securityContext: { allowPrivilegeEscalation: false },
              volumeMounts: [
                { name: 'home', mountPath: '/home/claude' },
                // the image's Codex config is the office's (its tools and memory): hidden
                { name: 'etc-codex', mountPath: '/etc/codex' },
              ],
            },
          ],
          volumes: [
            { name: 'home', emptyDir: {} },
            { name: 'etc-codex', emptyDir: {} },
          ],
        },
      },
    },
  }
}

/** Blind runs' Jobs through the cluster's API, as the post office's own service account. */
export function kubernetesBlindJobs(config: BlindJobsConfig, fetcher: typeof fetch = fetch, dir = '/var/run/secrets/kubernetes.io/serviceaccount'): BlindJobs {
  const base = `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT ?? '443'}`
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetcher(base + path, {
      method,
      headers: { authorization: `Bearer ${readFileSync(`${dir}/token`, 'utf8').trim()}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      tls: { ca: readFileSync(`${dir}/ca.crt`, 'utf8') },
    } as RequestInit)
    if (!response.ok && response.status !== 404) throw new Error(`${method} ${path}: ${response.status} ${(await response.text()).slice(0, 200)}`)
    return response
  }
  const jobs = `/apis/batch/v1/namespaces/${config.namespace}/jobs`
  return {
    async start(agent, runs, gateway) {
      for (const run of runs) await call('POST', jobs, blindJob(config, agent, run, gateway))
    },
    async stop(agent, ids) {
      for (const id of ids) {
        const selector = encodeURIComponent(`wstack/role=blind,wstack/blind-of=${labelValue(agent)},wstack/blind-run=${labelValue(id)}`)
        // the pods go with their Job
        await call('DELETE', `${jobs}?labelSelector=${selector}&propagationPolicy=Background`)
      }
    },
  }
}
