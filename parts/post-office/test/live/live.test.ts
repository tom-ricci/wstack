/** The live suite's own parts that need no model: its cases and how they are scored. */

import { describe, expect, test } from 'bun:test'
import { AGENTS, FAMILIES, makeCases, score, type LiveCase } from './cases.ts'

describe('cases', () => {
  test('the same seed makes the same cases, another seed others', () => {
    expect(makeCases(1, 3)).toEqual(makeCases(1, 3))
    expect(makeCases(1, 3)).not.toEqual(makeCases(2, 3))
  })

  test('every family is there, in turns, with its steps in order', () => {
    const cases = makeCases(7, 2)
    expect(cases.slice(0, cases.length / 2).map(c => c.family)).toEqual(Object.keys(FAMILIES) as never)
    for (const c of cases) expect(c.steps.map(s => s.at)).toEqual(c.steps.map(s => s.at).sort((a, b) => a - b))
  })

  test('one family by itself has the cases it has among the others', () => {
    expect(makeCases(4, 2, ['knowledge'])).toEqual(makeCases(4, 2).filter(c => c.family === 'knowledge'))
    expect(() => makeCases(1, 1, ['nonsense'])).toThrow('no family nonsense')
  })
})

describe('scoring', () => {
  const one: LiveCase = { id: 'x', family: 'split-question', steps: [{ at: 0, text: 'hey' }, { at: 4, text: 'what is 6 times 7?' }], expect: 'one', must: '42', waitFor: 4 }

  test('one right answer, with its time from the last message', () => {
    expect(score(one, [{ by: 'Ada', at: 7.26, text: "It's 42." }])).toEqual({ ok: true, why: [], latency: 3.3 })
  })

  test('two agents, a wrong answer, and an answer before the question', () => {
    expect(score(one, [{ by: 'Ada', at: 6, text: '42' }, { by: 'Ben', at: 7, text: '42' }]).why).toEqual(['one agent should reply, and Ada and Ben did'])
    expect(score(one, [{ by: 'Ada', at: 6, text: '142' }]).why).toEqual(['no reply says 42'])
    expect(score(one, [{ by: 'Ada', at: 2, text: 'Sure?' }, { by: 'Ada', at: 6, text: '42' }]).why).toEqual(['Ada replied before the question was there'])
  })

  test('all, none, and an agent by name', () => {
    const everyone = AGENTS.map(a => ({ by: a.name, at: 5, text: a.name }))
    expect(score({ ...one, expect: 'all', must: undefined }, everyone).ok).toBe(true)
    expect(score({ ...one, expect: 'all', must: undefined }, everyone.slice(1)).ok).toBe(false)
    expect(score({ ...one, expect: 'none', must: undefined }, []).ok).toBe(true)
    expect(score({ ...one, expect: 'none', must: undefined }, everyone.slice(2)).why).toEqual(['nobody should reply, and Cleo did'])
    expect(score({ ...one, expect: { agent: 'Ben' } }, [{ by: 'Ben', at: 5, text: '42' }]).ok).toBe(true)
    expect(score({ ...one, expect: { agent: 'Ben' } }, []).why).toEqual(['Ben should reply, and nobody did'])
    expect(score({ ...one, expect: { agent: ['Cleo', 'Ada'] }, must: undefined }, [everyone[2]!, everyone[0]!]).ok).toBe(true)
    expect(score({ ...one, expect: { agent: ['Cleo', 'Ada'] }, must: undefined }, everyone).why).toEqual(['Ada and Cleo should reply, and Ada and Ben and Cleo did'])
  })

  test('the last part belongs to one of the two agents asked', () => {
    const part: LiveCase = { ...one, family: 'own-part', waitFor: undefined, onlyAfter: { at: 40, agent: 'Ben' }, expect: { agent: ['Ada', 'Ben'] } }
    const both = [{ by: 'Ada', at: 5, text: '12' }, { by: 'Ben', at: 6, text: 'Lima' }]
    expect(score(part, [...both, { by: 'Ben', at: 45, text: '42' }]).ok).toBe(true)
    expect(score(part, [...both, { by: 'Ben', at: 45, text: '42' }, { by: 'Ada', at: 46, text: '42' }]).why).toEqual(['Ben alone should reply to the last part, and Ada and Ben did'])
    expect(score({ ...part, must: undefined }, both).why).toEqual(['Ben alone should reply to the last part, and nobody did'])
  })

  test('a reply to a thank-you is one too many', () => {
    const thanks: LiveCase = { ...one, family: 'thanks', waitFor: undefined, quietAfter: 30, expect: { agent: 'Ada' } }
    expect(score(thanks, [{ by: 'Ada', at: 5, text: '42' }]).ok).toBe(true)
    expect(score(thanks, [{ by: 'Ada', at: 5, text: '42' }, { by: 'Ada', at: 34, text: "You're welcome!" }]).why).toEqual(['Ada replied when there was nothing left to say'])
  })
})
