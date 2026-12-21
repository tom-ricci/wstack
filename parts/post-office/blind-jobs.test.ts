import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { blindJob, kubernetesBlindJobs } from './blind-jobs.ts'

const config = { namespace: 'wstack', image: 'ghcr.io/x/agent:1', labels: { 'app.kubernetes.io/part-of': 'wstack' } }

describe('blind Jobs', () => {
  test("a run's pod knows nothing but its gateway and token", () => {
    const job = blindJob(config, 'agent-b', { id: 'b-20261221-0430-ab12-1', token: 'tok' }, 'http://10.42.0.7:8791', 'blind-abc')
    const pod = job.spec.template.spec
    expect(job.metadata.name).toBe('blind-abc')
    expect(job.metadata.labels).toMatchObject({ 'wstack/role': 'blind', 'wstack/blind-of': 'agent-b', 'wstack/blind-run': 'b-20261221-0430-ab12-1' })
    expect(pod.automountServiceAccountToken).toBe(false)
    expect(pod.enableServiceLinks).toBe(false)
    expect(pod.hostname).toBe('research')
    expect(pod.containers[0]!.env).toEqual([
      { name: 'HOME', value: '/home/claude' },
      { name: 'WSTACK_BLIND_GATEWAY', value: 'http://10.42.0.7:8791' },
      { name: 'WSTACK_BLIND_TOKEN', value: 'tok' },
    ])
    expect(pod.containers[0]!.command).toEqual(['wstack-blind-run'])
    expect(pod.volumes.map(v => Object.keys(v))).toEqual([['name', 'emptyDir'], ['name', 'emptyDir']])
    expect(pod.containers[0]!.volumeMounts.map(m => m.mountPath)).toEqual(['/home/claude', '/etc/codex'])
  })

  test('starts a Job per run, and stops only the asking agent runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wstack-sa-'))
    writeFileSync(join(dir, 'token'), 'sa-token')
    writeFileSync(join(dir, 'ca.crt'), 'ca')
    const calls: { method: string; url: string; body?: unknown }[] = []
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({ method: init.method!, url, ...(init.body ? { body: JSON.parse(init.body as string) } : {}) })
      return new Response('{}', { status: 201 })
    }) as unknown as typeof fetch
    const jobs = kubernetesBlindJobs(config, fetcher, dir)
    await jobs.start('agent-b', [{ id: 'r-1', token: 'a' }, { id: 'r-2', token: 'b' }], 'http://10.42.0.7:8791')
    expect(calls.map(c => [c.method, new URL(c.url).pathname])).toEqual([
      ['POST', '/apis/batch/v1/namespaces/wstack/jobs'],
      ['POST', '/apis/batch/v1/namespaces/wstack/jobs'],
    ])
    await jobs.stop('agent-b', ['r-2'])
    const del = new URL(calls[2]!.url)
    expect(del.searchParams.get('labelSelector')).toBe('wstack/role=blind,wstack/blind-of=agent-b,wstack/blind-run=r-2')
    expect(del.searchParams.get('propagationPolicy')).toBe('Background')
  })
})
