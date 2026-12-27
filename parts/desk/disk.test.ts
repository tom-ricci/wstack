import { describe, expect, test } from 'bun:test'
import { Store } from '@wstack/common/store.ts'
import { type Disk, diskReader, diskText } from './disk.ts'
import { SessionHost } from './session-host.ts'

const GB = 1024 ** 3
/** A disk by its sizes in GB, in blocks of 4 KB. */
const disk = (total: number, free: number, avail = free): Disk => ({ bsize: 4096, blocks: (total * GB) / 4096, bfree: (free * GB) / 4096, bavail: (avail * GB) / 4096 })

describe('the disk on every message', () => {
  test('how full it is and what is left', () => {
    expect(diskText(disk(952, 219))).toBe('77% used, 219 GB free')
  })

  test('small amounts keep a decimal', () => {
    expect(diskText(disk(20, 6.25))).toBe('69% used, 6.3 GB free')
  })

  test('space kept for root counts as neither used nor free, as in df', () => {
    // 100 GB, 40 used, 10 kept for root: 40 of the 90 an agent can use
    expect(diskText(disk(100, 60, 50))).toBe('45% used, 50 GB free')
  })

  test('from 80% it says to hold back and clean up', () => {
    expect(diskText(disk(100, 21))).toBe('79% used, 21 GB free')
    expect(diskText(disk(100, 20))).toBe('80% used, 20 GB free; over 80%: write nothing big, and clean up what you made and no longer need')
    expect(diskText(disk(100, 0))).toStartWith('100% used, 0.0 GB free; over 80%')
  })

  test('a filesystem without a size says nothing', () => {
    expect(diskText(disk(0, 0))).toBeNull()
  })

  test('the real disk can be read', () => {
    expect(diskReader(import.meta.dir)()).toMatch(/^\d+% used, [\d.]+ GB free/)
  })

  test('one that cannot be read is left out, and logged once until it works again', () => {
    const logs: string[] = []
    let broken = true
    const read = diskReader('/home', l => void logs.push(l), () => {
      if (broken) throw new Error('EIO')
      return disk(100, 50)
    })
    expect([read(), read()]).toEqual([null, null])
    expect(logs).toEqual(['disk: could not read it (Error: EIO)'])
    broken = false
    expect(read()).toBe('50% used, 50 GB free')
    broken = true
    read()
    expect(logs).toHaveLength(2)
  })

  test('it is on each delivery beside the usage, as it is at that moment', async () => {
    const host = new SessionHost(new Store(':memory:'), () => {})
    const input = host.input()
    const deliver = async () => {
      host.deliver({ content: 'hello', meta: { chat_id: 'c1', message_id: 'm1' } })
      return String((await input.next()).value!.message.content).split('\n')[0]
    }
    expect(await deliver()).toBe('<channel source="discord" chat_id="c1" message_id="m1">')
    let free = 60
    host.usage = () => 'week 32%'
    host.disk = diskReader('/home', () => {}, () => disk(100, free))
    expect(await deliver()).toBe('<channel source="discord" chat_id="c1" message_id="m1" usage="week 32%" disk="40% used, 60 GB free">')
    free = 50
    expect(await deliver()).toContain('disk="50% used, 50 GB free"')
  })
})
