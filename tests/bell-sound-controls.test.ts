/**
 * 「上传/还原 → 元数据持久化 → 播放器解码缓存」整条链路的回归测试。
 *
 * 用可注入的假 AudioContext 与假存储覆盖三条关键路径：
 * 1. 并发覆盖：后发起的上传最终生效，慢解码不得回写覆盖；
 * 2. 还原回退：清掉该事件的播放器缓存与元数据，播放回退内置合成音；
 * 3. 解码失败：保持原分配与旧缓存不变，不留下半成品。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Wave } from '../src/core/types'
import { SoundAssignments, type AssignmentStorage, type SoundFileStorage } from '../src/core/sound-assignments'
import { RuleTable } from '../src/core/rules'
import { SoundScheduler } from '../src/core/scheduler'
import { SoundToggles, TOGGLEABLE_EVENTS } from '../src/core/toggles'
import { WebAudioPlayer } from '../src/platform/audio'
import { createBellSoundControls, type BellSoundControls } from '../src/client/bell-sound-controls'

// The controls' snapshot store probes the kernel's client-module table, which
// only exists in the browser loader. Swap in the same local facade the other
// client specs use so this runs in plain node.
vi.mock('../src/client/clientStore.ts', async () => await import('./fixtures/dsh-client-runtime.ts'))

const EVENT = TOGGLEABLE_EVENTS.find(entry => entry.event === 'agent:start')!.event
const CUSTOM_KEY = 'custom:agent_start'

// ---- 假 Web Audio ----

class FakeParam {
  value = 1
  setValueAtTime = vi.fn()
  linearRampToValueAtTime = vi.fn()
}

class FakeGain {
  gain = new FakeParam()
  connect = vi.fn()
}

class FakeOscillator {
  type: Wave = 'sine'
  frequency = new FakeParam()
  connect = vi.fn()
  start = vi.fn()
  stop = vi.fn()
}

class FakeBufferSource {
  buffer: unknown = null
  connect = vi.fn()
  start = vi.fn()
  stop = vi.fn()
}

interface DecodedBuffer {
  duration: number
  tag: string
}

/** 解码可被测试逐条放行的假 AudioContext。 */
class FakeContext {
  currentTime = 10
  state = 'running'
  destination = {}
  oscillators: FakeOscillator[] = []
  sources: FakeBufferSource[] = []
  private readonly pending = new Map<string, (buffer: DecodedBuffer) => void>()
  private readonly failTags = new Set<string>()

  resume = vi.fn(async () => {})
  close = vi.fn(async () => { this.state = 'closed' })

  decodeAudioData = vi.fn((data: ArrayBuffer) => {
    const tag = new TextDecoder().decode(data)
    if (this.failTags.has(tag)) return Promise.reject(new Error(`decode failed: ${tag}`))
    return new Promise<DecodedBuffer>((resolve) => {
      this.pending.set(tag, resolve)
    })
  })

  createOscillator(): FakeOscillator {
    const osc = new FakeOscillator()
    this.oscillators.push(osc)
    return osc
  }

  createGain(): FakeGain {
    return new FakeGain()
  }

  createBufferSource(): FakeBufferSource {
    const src = new FakeBufferSource()
    this.sources.push(src)
    return src
  }

  fail(tag: string): void {
    this.failTags.add(tag)
  }

  /** 等对应解码请求发出后放行；返回其产出的 buffer 以便断言播放的是哪一份。 */
  async resolve(tag: string): Promise<DecodedBuffer> {
    for (let i = 0; i < 100 && !this.pending.has(tag); i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    }
    const resolve = this.pending.get(tag)
    if (resolve === undefined) throw new Error(`no pending decode for ${tag}`)
    this.pending.delete(tag)
    const buffer = { duration: 0.5, tag }
    resolve(buffer)
    return buffer
  }
}

function fileOf(tag: string, name = `${tag}.mp3`): File {
  const bytes = new TextEncoder().encode(tag)
  return new File([bytes], name, { type: 'audio/mpeg' })
}

// ---- 假存储 ----

function fakeAssignmentStorage(): AssignmentStorage & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value) },
  }
}

/** 记录操作顺序、允许延迟与注入失败的假二进制存储。 */
function fakeSoundStore() {
  const blobs = new Map<string, string>() // key -> tag
  const ops: string[] = []
  const gates = new Map<string, Promise<void>>()
  const failPutTags = new Set<string>()
  const store: SoundFileStorage = {
    async put(key, blob) {
      const tag = await (blob as unknown as { tag(): Promise<string> }).tag()
      const gate = gates.get(`put:${tag}`)
      if (gate) await gate
      if (failPutTags.has(tag)) throw new Error(`put failed: ${tag}`)
      ops.push(`put:${tag}`)
      blobs.set(key, tag)
    },
    async get(key) {
      return blobs.has(key) ? taggable(fileOf(blobs.get(key)!), blobs.get(key)!) : null
    },
    async remove(key) {
      ops.push(`remove:${key}`)
      blobs.delete(key)
    },
  }
  return {
    store,
    blobs,
    ops,
    /** 让指定 blob 标签的 put 卡住，直到返回的 release 被调用。 */
    holdPut(tag: string) {
      let release!: () => void
      gates.set(`put:${tag}`, new Promise<void>((resolve) => { release = resolve }))
      return () => release()
    },
    /** 让指定 blob 标签的 put 抛错（模拟配额/事务失败）。 */
    failPut(tag: string): void {
      failPutTags.add(tag)
    },
  }
}

/** 给假 File 挂上可被存储读取的标记（浏览器 File 不可枚举，这里仅测试用）。 */
function taggable(file: File, tag: string): File {
  Object.defineProperty(file, 'tag', { value: async () => tag })
  return file
}

interface Bench {
  controls: BellSoundControls
  ctx: FakeContext
  player: WebAudioPlayer
  assignments: SoundAssignments
  scheduler: SoundScheduler
  soundStore: ReturnType<typeof fakeSoundStore>
}

function bench(): Bench {
  const ctx = new FakeContext()
  const player = new WebAudioPlayer({ createContext: () => ctx, delay: async () => {} })
  const scheduler = new SoundScheduler({ player })
  const assignments = new SoundAssignments({ storage: fakeAssignmentStorage() })
  const soundStore = fakeSoundStore()
  const controls = createBellSoundControls({
    toggles: new SoundToggles(null),
    assignments,
    rules: new RuleTable(),
    scheduler,
    player,
    soundStore: soundStore.store,
  })
  return { controls, ctx, player, assignments, scheduler, soundStore }
}

/** 播放指定 soundId 并返回本次使用的 buffer 标记（走合成音则返回 'synth'）。 */
async function playTag(target: Bench, soundId: string): Promise<string> {
  const before = target.ctx.sources.length
  const beforeOsc = target.ctx.oscillators.length
  await target.player.play(soundId)
  if (target.ctx.sources.length > before) {
    const buffer = target.ctx.sources[target.ctx.sources.length - 1]!.buffer as DecodedBuffer
    return buffer.tag
  }
  if (target.ctx.oscillators.length > beforeOsc) return 'synth'
  return 'silent'
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('bell sound controls: 上传/还原 → 持久化 → 播放器缓存', () => {
  it('同一事件连续上传两次：后一次覆盖前一次的播放缓存与存储', async () => {
    const b = bench()
    b.controls.upload(EVENT, taggable(fileOf('first'), 'first'))
    const firstBuffer = await b.ctx.resolve('first')
    await vi.waitFor(() => expect(b.assignments.getName(EVENT)).toBe('first.mp3'))

    b.controls.upload(EVENT, taggable(fileOf('second'), 'second'))
    const secondBuffer = await b.ctx.resolve('second')
    await vi.waitFor(() => expect(b.assignments.getName(EVENT)).toBe('second.mp3'))

    expect(b.assignments.getKey(EVENT)).toBe(CUSTOM_KEY)
    await vi.waitFor(() => expect(b.soundStore.blobs.get(CUSTOM_KEY)).toBe('second'))
    expect(await playTag(b, CUSTOM_KEY)).toBe('second')
    expect(secondBuffer.tag).toBe('second')
    expect(firstBuffer.tag).toBe('first')
  })

  it('并发上传以最后一次提交为准：先发起的慢解码晚完成也不回写覆盖', async () => {
    const b = bench()
    b.controls.upload(EVENT, taggable(fileOf('slow'), 'slow'))
    b.controls.upload(EVENT, taggable(fileOf('fast'), 'fast'))

    // 后发起的先解码落地，先发起的慢解码最后才完成。
    await b.ctx.resolve('fast')
    await vi.waitFor(() => expect(b.assignments.getName(EVENT)).toBe('fast.mp3'))
    await b.ctx.resolve('slow')
    await new Promise<void>((resolve) => setTimeout(resolve, 10))

    expect(b.assignments.getKey(EVENT)).toBe(CUSTOM_KEY)
    expect(b.assignments.getName(EVENT)).toBe('fast.mp3')
    await vi.waitFor(() => expect(b.soundStore.blobs.get(CUSTOM_KEY)).toBe('fast'))
    expect(b.soundStore.ops.filter(op => op.startsWith('put:'))).toEqual(['put:fast'])
    expect(await playTag(b, CUSTOM_KEY)).toBe('fast')
  })

  it('后发起的解码先完成、先发起的慢解码后完成时，最终仍播放后发起的文件', async () => {
    const b = bench()
    b.controls.upload(EVENT, taggable(fileOf('old'), 'old'))
    b.controls.upload(EVENT, taggable(fileOf('new'), 'new'))

    await b.ctx.resolve('new')
    await vi.waitFor(() => expect(b.assignments.getName(EVENT)).toBe('new.mp3'))
    // 慢的旧解码此时才完成——不得把 'old' 写回缓存或存储。
    await b.ctx.resolve('old')
    await new Promise<void>((resolve) => setTimeout(resolve, 10))

    expect(b.assignments.getName(EVENT)).toBe('new.mp3')
    await vi.waitFor(() => expect(b.soundStore.blobs.get(CUSTOM_KEY)).toBe('new'))
    expect(await playTag(b, CUSTOM_KEY)).toBe('new')
  })

  it('上传后立刻还原默认：清掉播放器自定义缓存，播放回退内置合成音', async () => {
    const b = bench()
    b.controls.upload(EVENT, taggable(fileOf('mine'), 'mine'))
    await b.ctx.resolve('mine')
    await vi.waitFor(() => expect(b.assignments.getKey(EVENT)).toBe(CUSTOM_KEY))
    expect(await playTag(b, CUSTOM_KEY)).toBe('mine')

    b.controls.reset(EVENT)

    expect(b.assignments.isCustom(EVENT)).toBe(false)
    // 自定义键已无缓存：播放它不应产生任何 source。
    expect(await playTag(b, CUSTOM_KEY)).toBe('silent')
    // 事件回退到规则表的默认 soundId（合成音）。
    const defaultId = new RuleTable().get(EVENT)!.soundId!
    expect(await playTag(b, defaultId)).toBe('synth')
    await vi.waitFor(() => expect(b.soundStore.blobs.has(CUSTOM_KEY)).toBe(false))
  })

  it('还原先于在飞上传的解码完成：慢解码落地也不能让自定义音复活', async () => {
    const b = bench()
    b.controls.upload(EVENT, taggable(fileOf('inflight'), 'inflight'))
    b.controls.reset(EVENT) // 解码尚未完成就还原
    await b.ctx.resolve('inflight')
    await new Promise<void>((resolve) => setTimeout(resolve, 10))

    expect(b.assignments.isCustom(EVENT)).toBe(false)
    expect(await playTag(b, CUSTOM_KEY)).toBe('silent')
    expect(b.soundStore.blobs.has(CUSTOM_KEY)).toBe(false)
  })

  it('还原后再上传同事件：新文件重新生效，旧字节不残留', async () => {
    const b = bench()
    b.controls.upload(EVENT, taggable(fileOf('old'), 'old'))
    await b.ctx.resolve('old')
    await vi.waitFor(() => expect(b.assignments.getName(EVENT)).toBe('old.mp3'))

    b.controls.reset(EVENT)
    b.controls.upload(EVENT, taggable(fileOf('fresh'), 'fresh'))
    await b.ctx.resolve('fresh')
    await vi.waitFor(() => expect(b.assignments.getName(EVENT)).toBe('fresh.mp3'))

    await vi.waitFor(() => expect(b.soundStore.blobs.get(CUSTOM_KEY)).toBe('fresh'))
    expect(await playTag(b, CUSTOM_KEY)).toBe('fresh')
  })

  it('上传解码失败时保持原分配不变，且不留下半成品缓存/存储', async () => {
    const b = bench()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    b.controls.upload(EVENT, taggable(fileOf('good'), 'good'))
    await b.ctx.resolve('good')
    await vi.waitFor(() => expect(b.assignments.getName(EVENT)).toBe('good.mp3'))

    b.ctx.fail('broken')
    b.controls.upload(EVENT, taggable(fileOf('broken'), 'broken'))
    await vi.waitFor(() => expect(warn).toHaveBeenCalled())

    // 原分配与旧缓存保持不变，存储仍是上一份字节。
    expect(b.assignments.getKey(EVENT)).toBe(CUSTOM_KEY)
    expect(b.assignments.getName(EVENT)).toBe('good.mp3')
    expect(b.soundStore.blobs.get(CUSTOM_KEY)).toBe('good')
    expect(await playTag(b, CUSTOM_KEY)).toBe('good')
    expect(b.soundStore.ops.filter(op => op.startsWith('put:'))).toEqual(['put:good'])
  })

  it('首次上传即解码失败：不留自定义分配，播放保持内置音', async () => {
    const b = bench()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    b.ctx.fail('bad')
    b.controls.upload(EVENT, taggable(fileOf('bad'), 'bad'))
    await vi.waitFor(() => expect(b.ctx.decodeAudioData).toHaveBeenCalled())

    expect(b.assignments.isCustom(EVENT)).toBe(false)
    expect(b.soundStore.blobs.has(CUSTOM_KEY)).toBe(false)
    expect(await playTag(b, CUSTOM_KEY)).toBe('silent')
    const defaultId = new RuleTable().get(EVENT)!.soundId!
    expect(await playTag(b, defaultId)).toBe('synth')
  })

  it('并发上传时存储写入按提交顺序串行，最终落库的是后一次提交', async () => {
    const b = bench()
    const releaseFirst = b.soundStore.holdPut('first')
    b.controls.upload(EVENT, taggable(fileOf('first'), 'first'))
    await b.ctx.resolve('first')
    // 等第一次上传越过票据检查、卡在被 hold 的 put 上。
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
    // 第一次的 put 尚未完成时发起第二次上传，其写库排到第一次之后。
    b.controls.upload(EVENT, taggable(fileOf('second'), 'second'))
    await b.ctx.resolve('second')
    await new Promise<void>((resolve) => setTimeout(resolve, 10))

    releaseFirst()
    await vi.waitFor(() => expect(b.assignments.getName(EVENT)).toBe('second.mp3'))
    await vi.waitFor(() => expect(b.soundStore.blobs.get(CUSTOM_KEY)).toBe('second'))
    expect(b.soundStore.ops.filter(op => op.startsWith('put:'))).toEqual(['put:first', 'put:second'])
    expect(await playTag(b, CUSTOM_KEY)).toBe('second')
  })

  it('落库失败时回滚播放器缓存到旧字节，播放与元数据保持一致', async () => {
    const b = bench()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    b.controls.upload(EVENT, taggable(fileOf('keep'), 'keep'))
    await b.ctx.resolve('keep')
    await vi.waitFor(() => expect(b.assignments.getName(EVENT)).toBe('keep.mp3'))

    b.soundStore.failPut('nope')
    b.controls.upload(EVENT, taggable(fileOf('nope'), 'nope'))
    await b.ctx.resolve('nope')
    // 落库失败后回滚会重新解码库中旧字节（再次出现 'keep' 的解码请求）。
    await b.ctx.resolve('keep')
    await vi.waitFor(async () => {
      expect(await playTag(b, CUSTOM_KEY)).toBe('keep')
    })

    expect(b.soundStore.blobs.get(CUSTOM_KEY)).toBe('keep')
    expect(b.assignments.getName(EVENT)).toBe('keep.mp3')
    expect(b.assignments.getKey(EVENT)).toBe(CUSTOM_KEY)
  })

  it('快照随分配变化更新，还原后 custom 回到 false', async () => {
    const b = bench()
    const seen: boolean[] = []
    b.controls.subscribe(() => {
      seen.push(b.controls.getSnapshot().events.find(entry => entry.event === EVENT)!.custom)
    })
    b.controls.upload(EVENT, taggable(fileOf('x'), 'x'))
    await b.ctx.resolve('x')
    await vi.waitFor(() => expect(b.assignments.isCustom(EVENT)).toBe(true))
    b.controls.reset(EVENT)
    await vi.waitFor(() => expect(b.assignments.isCustom(EVENT)).toBe(false))
    expect(seen).toContain(true)
    expect(seen[seen.length - 1]).toBe(false)
  })
})
