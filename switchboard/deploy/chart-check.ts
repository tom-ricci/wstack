#!/usr/bin/env bun
/**
 * Checks the Helm chart against deploy/k8s.ts: renders both for one team file and compares every
 * object. They must match except where the chart differs on purpose:
 *
 * - the chart makes no Namespace: Helm installs into the release's (helm install -n <team>
 *   --create-namespace), and a chart that makes its own namespace fights Helm over it
 * - the chart's pods carry a checksum/config annotation, so a changed config restarts them
 * - JSON in a ConfigMap is compared as data, not as text (the two indent it differently)
 *
 *   bun deploy/chart-check.ts [team.json]      (needs helm on PATH)
 */

import { deepEquals } from 'bun'
import { readFileSync } from 'fs'
import { join } from 'path'

type Obj = { kind: string; metadata: { name: string; namespace?: string; annotations?: Record<string, string> }; data?: Record<string, string>; spec?: any }

const teamFile = process.argv[2] ?? join(import.meta.dir, 'team.example.json')
const team = JSON.parse(readFileSync(teamFile, 'utf8')) as { name: string }

function run(cmd: string[]): string {
  const result = Bun.spawnSync(cmd, { stderr: 'pipe' })
  if (result.exitCode !== 0) throw new Error(`${cmd.join(' ')} failed:\n${result.stderr.toString()}`)
  return result.stdout.toString()
}

function normalize(o: Obj): Obj {
  const copy = structuredClone(o)
  const template = copy.spec?.template?.metadata
  if (template?.annotations) {
    delete template.annotations['checksum/config']
    if (Object.keys(template.annotations).length === 0) delete template.annotations
  }
  if (copy.kind === 'ConfigMap' && copy.data) {
    for (const [k, v] of Object.entries(copy.data)) if (k.endsWith('.json')) (copy.data as Record<string, unknown>)[k] = JSON.parse(v)
  }
  return copy
}

const key = (o: Obj) => `${o.kind}/${o.metadata.name}`

export function compare(teamPath: string, namespace: string): string[] {
  const fromScript = (JSON.parse(run(['bun', join(import.meta.dir, 'k8s.ts'), teamPath])) as { items: Obj[] }).items
    .filter(o => o.kind !== 'Namespace')
  const fromChart = (Bun.YAML.parse(run(['helm', 'template', namespace, join(import.meta.dir, 'chart'), '-n', namespace, '-f', teamPath])) as Obj[] | Obj)
  const chartDocs = (Array.isArray(fromChart) ? fromChart : [fromChart]).filter(Boolean)
  const problems: string[] = []
  const script = new Map(fromScript.map(o => [key(o), normalize(o)]))
  const chart = new Map(chartDocs.map(o => [key(o), normalize(o)]))
  for (const k of script.keys()) if (!chart.has(k)) problems.push(`only k8s.ts makes ${k}`)
  for (const k of chart.keys()) if (!script.has(k)) problems.push(`only the chart makes ${k}`)
  for (const [k, a] of script) {
    const b = chart.get(k)
    if (b && !deepEquals(a, b, true)) problems.push(`${k} differs:\n  k8s.ts: ${JSON.stringify(a)}\n  chart:  ${JSON.stringify(b)}`)
  }
  return problems
}

if (import.meta.main) {
  const problems = compare(teamFile, team.name)
  if (problems.length) {
    console.error(problems.join('\n\n'))
    process.exit(1)
  }
  console.log(`the chart matches k8s.ts for ${teamFile}`)
}
