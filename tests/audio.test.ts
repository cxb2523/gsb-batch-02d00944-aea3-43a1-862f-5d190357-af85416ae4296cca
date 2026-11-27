import { describe, expect, it, vi } from 'vitest'
import type { Wave } from '../src/core/types'
import { WebAudioPlayer } from '../src/platform/audio'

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

class FakeContext {
  currentTime = 10
  state: string = 'running'
  destination = {}
  oscillators: FakeOscillator[] = []
  gains: FakeGain[] = []
  sources: FakeBufferSource[] = []
  resume = vi.fn(async () => {
    this.state = 'running'
  })
  close = vi.fn(async () => {
    this.state = 'closed'
  })
  decodeAudioData = vi.fn<(data: ArrayBuffer) => Promise<{ duration: number }>>(async () => ({ duration: 0.5 }))
  createOscillator() {
    const osc = new FakeOscillator()
    this.oscillators.push(osc)
    return osc
  }
  createGain() {
    const gain = new FakeGain()
    this.gains.push(gain)
    return gain
  }
  createBufferSource() {
    const src = new FakeBufferSource()
    this.sources.push(src)
    return src
  }
}

const noDelay = async () => {}

/** 每个标记对应一个已解码的 buffer 对象，便于断言「最终播放的是哪一个」。 */
const DECODED = new Map<string, { duration: number; tag: string }>()

/** 造一个带标记的假 Blob：解码时据标记产出可区分的 buffer。 */
function blobOf(tag: string): Blob & { tag: string } {
  const blob = {
    tag,
    arrayBuffer: async () => new TextEncoder().encode(tag).buffer as ArrayBuffer,
  }
  return blob as unknown as Blob & { tag: string }
}

/**
 * 可控解码器：decodeAudioData 返回的 Promise 由测试显式 resolve，用来精确
 * 复现「先发起、后完成」的竞态。每个解码请求记录其原始 ArrayBuffer 文本，
 * 以便把 resolve 对应到具体标记。
 */
function deferringDecode() {
  const waiters = new Map<string, () => void>()
  const decode = vi.fn((data: ArrayBuffer) => {
    const tag = new TextDecoder().decode(data)
    return new Promise<{ duration: number; tag: string }>((resolve) => {
      const buffer = { duration: 0.5, tag }
      DECODED.set(tag, buffer)
      waiters.set(tag, () => resolve(buffer))
    })
  })
  return {
    decode,
    /** 等到对应解码请求真正发出（blob.arrayBuffer 是异步的）后再放行。 */
    async resolve(tag: string) {
      for (let i = 0; i < 50 && !waiters.has(tag); i++) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
      const waiter = waiters.get(tag)
      if (waiter === undefined) throw new Error(`no pending decode for ${tag}`)
      waiters.delete(tag)
      waiter()
    },
  }
}

function makePlayer(ctxFactory: () => FakeContext, options: { masterVolume?: number } = {}) {
  const player = new WebAudioPlayer({
    ...options,
    createContext: ctxFactory,
    delay: noDelay,
  })
  return { player, ctxFactory }
}

describe('WebAudioPlayer', () => {
  it('静音时直接短路，不创建 AudioContext（F4）', async () => {
    const create = vi.fn(() => new FakeContext())
    const { player } = makePlayer(create)
    player.setMuted(true)
    await player.play('click')
    expect(create).not.toHaveBeenCalled()
    expect(player.isMuted).toBe(true)
  })

  it('未知声音直接返回，不创建 AudioContext', async () => {
    const create = vi.fn(() => new FakeContext())
    const { player } = makePlayer(create)
    await player.play('nope')
    expect(create).not.toHaveBeenCalled()
  })

  it('首次播放才惰性创建 AudioContext（自动播放策略兼容）', async () => {
    const ctx = new FakeContext()
    const { player } = makePlayer(() => ctx)
    await player.play('click')
    expect(ctx.oscillators).toHaveLength(1)
    expect(ctx.oscillators[0]!.type).toBe('sine')
    expect(ctx.oscillators[0]!.frequency.setValueAtTime).toHaveBeenCalledWith(1200, expect.any(Number))
  })

  it('多音符 Recipe 为每个音符创建 oscillator 并按时序调度', async () => {
    const ctx = new FakeContext()
    const { player } = makePlayer(() => ctx)
    await player.play('success')
    expect(ctx.oscillators).toHaveLength(3)
    const freqs = ctx.oscillators.map((osc) => {
      const call = osc.frequency.setValueAtTime.mock.calls[0]!
      return call[0]
    })
    expect(freqs.map((f) => Math.round(f))).toEqual([523, 659, 784])
  })

  it('每个音符有 attack/衰减包络且连接到 master', async () => {
    const ctx = new FakeContext()
    const { player } = makePlayer(() => ctx)
    await player.play('click')
    const master = ctx.gains[0]! // master 在 ensureContext 中最先创建
    const envelope = ctx.gains[1]!
    expect(envelope.gain.linearRampToValueAtTime).toHaveBeenCalled()
    expect(envelope.connect).toHaveBeenCalledWith(master)
    expect(ctx.oscillators[0]!.connect).toHaveBeenCalledWith(envelope)
  })

  it('suspended 状态下先 resume 再播放（自动播放策略）', async () => {
    const ctx = new FakeContext()
    ctx.state = 'suspended'
    const { player } = makePlayer(() => ctx)
    await player.play('click')
    expect(ctx.resume).toHaveBeenCalledTimes(1)
    expect(ctx.oscillators).toHaveLength(1)
  })

  it('AudioContext 创建失败时 play 抛错（由调度器吞掉），并短路后续尝试', async () => {
    let fail = true
    const { player } = makePlayer(() => {
      if (fail) throw new Error('no webaudio')
      return new FakeContext()
    })
    await expect(player.play('click')).rejects.toThrow(/unavailable/)
    fail = false
    await expect(player.play('click')).rejects.toThrow(/unavailable/)
  })

  it('默认工厂在无 window 环境下不可用（node 环境）', async () => {
    const player = new WebAudioPlayer({ delay: noDelay })
    await expect(player.play('click')).rejects.toThrow(/unavailable/)
  })

  it('masterVolume 生效并夹紧到 0–1，热更新即时生效', async () => {
    const ctx = new FakeContext()
    const { player } = makePlayer(() => ctx, { masterVolume: 2 })
    await player.play('click')
    const master = ctx.gains[0]! // master 在 ensureContext 中最先创建
    expect(master.gain.value).toBe(1) // 2 夹紧为 1
    player.setMasterVolume(-1)
    expect(master.gain.value).toBe(0)
    player.setMasterVolume(0.5)
    expect(master.gain.value).toBe(0.5)
  })

  it('dispose 关闭 AudioContext 并允许重建', async () => {
    const ctx = new FakeContext()
    const { player } = makePlayer(() => ctx)
    await player.play('click')
    await player.dispose()
    expect(ctx.close).toHaveBeenCalledTimes(1)
    const ctx2 = new FakeContext()
    const player2 = new WebAudioPlayer({ createContext: () => ctx2, delay: noDelay })
    await player2.play('click')
    expect(ctx2.oscillators).toHaveLength(1)
  })

  it('自定义 buffer 注册后 play 优先走 buffer（不再合成 oscillator）', async () => {
    const ctx = new FakeContext()
    const { player } = makePlayer(() => ctx)
    const blob = { arrayBuffer: async () => new ArrayBuffer(0) } as Blob
    await player.registerCustomSound('custom:tool_start', blob)
    expect(ctx.decodeAudioData).toHaveBeenCalledTimes(1)

    await player.play('custom:tool_start')
    expect(ctx.sources).toHaveLength(1)
    expect(ctx.oscillators).toHaveLength(0) // 未走合成路径
    expect(ctx.sources[0]!.connect).toHaveBeenCalled()
    expect(ctx.sources[0]!.start).toHaveBeenCalled()
  })

  it('unregisterCustomSound 后 play 不再命中 buffer（未知 key 静默返回）', async () => {
    const ctx = new FakeContext()
    const { player } = makePlayer(() => ctx)
    const blob = { arrayBuffer: async () => new ArrayBuffer(0) } as Blob
    await player.registerCustomSound('custom:x', blob)
    player.unregisterCustomSound('custom:x')
    await player.play('custom:x')
    expect(ctx.sources).toHaveLength(0)
  })

  it('registerCustomSound 解码失败时抛错（不注册）', async () => {
    const ctx = new FakeContext()
    ctx.decodeAudioData = vi.fn(async () => {
      throw new Error('decode failed')
    })
    const { player } = makePlayer(() => ctx)
    const blob = { arrayBuffer: async () => new ArrayBuffer(0) } as Blob
    await expect(player.registerCustomSound('custom:x', blob)).rejects.toThrow(/decode failed/)
    await player.play('custom:x')
    expect(ctx.sources).toHaveLength(0)
  })

  it('解码失败不会破坏已有的自定义缓存（保持原分配）', async () => {
    const ctx = new FakeContext()
    const { player } = makePlayer(() => ctx)
    const good = { arrayBuffer: async () => new ArrayBuffer(0) } as Blob
    await player.registerCustomSound('custom:x', good)
    ctx.decodeAudioData = vi.fn(async () => {
      throw new Error('decode failed')
    })
    const bad = { arrayBuffer: async () => new ArrayBuffer(0) } as Blob
    await expect(player.registerCustomSound('custom:x', bad)).rejects.toThrow(/decode failed/)
    // 旧 buffer 仍在：play 仍走 buffer 路径，未退化成未知 key。
    await player.play('custom:x')
    expect(ctx.sources).toHaveLength(1)
    expect(ctx.sources[0]!.start).toHaveBeenCalled()
  })

  it('同一键并发注册时以最后提交为准，先发起的慢解码不回写覆盖', async () => {
    const ctx = new FakeContext()
    const decode = deferringDecode()
    ctx.decodeAudioData = decode.decode
    const { player } = makePlayer(() => ctx)
    const slow = player.registerCustomSound('custom:x', blobOf('slow'))
    const fast = player.registerCustomSound('custom:x', blobOf('fast'))
    // 后发起的先落地；再让先发起的慢解码完成。
    decode.resolve('fast')
    await fast
    decode.resolve('slow')
    await slow
    await player.play('custom:x')
    expect(ctx.sources).toHaveLength(1)
    expect(ctx.sources[0]!.buffer).toBe(DECODED.get('fast'))
  })

  it('先发起的慢解码即使更晚完成也不会覆盖更早完成的更新提交', async () => {
    const ctx = new FakeContext()
    const decode = deferringDecode()
    ctx.decodeAudioData = decode.decode
    const { player } = makePlayer(() => ctx)
    const slow = player.registerCustomSound('custom:x', blobOf('old'))
    const fast = player.registerCustomSound('custom:x', blobOf('new'))
    decode.resolve('new') // 第二次提交先落地
    await fast
    decode.resolve('old') // 第一次提交最后才完成
    await slow
    await player.play('custom:x')
    expect(ctx.sources[0]!.buffer).toBe(DECODED.get('new'))
  })

  it('unregisterCustomSound 使在飞解码失效：还原后不会再把旧音频写回', async () => {
    const ctx = new FakeContext()
    const decode = deferringDecode()
    ctx.decodeAudioData = decode.decode
    const { player } = makePlayer(() => ctx)
    const inflight = player.registerCustomSound('custom:x', blobOf('stale'))
    player.unregisterCustomSound('custom:x')
    await decode.resolve('stale')
    await inflight
    await player.play('custom:x')
    expect(ctx.sources).toHaveLength(0) // 未知 key 静默返回，未播放任何 buffer
  })

  it('最新提交解码失败时，更早的在飞慢解码也失效，缓存保留原有音频', async () => {
    const ctx = new FakeContext()
    // 先成功注册一份旧音频。
    const base = { duration: 0.5, tag: 'base' }
    DECODED.set('base', base)
    ctx.decodeAudioData = vi.fn(async () => base)
    const { player } = makePlayer(() => ctx)
    await player.registerCustomSound('custom:x', blobOf('base'))

    const decode = deferringDecode()
    ctx.decodeAudioData = vi.fn(async (data: ArrayBuffer) => {
      const tag = new TextDecoder().decode(data)
      if (tag === 'broken') throw new Error('decode failed')
      return decode.decode(data)
    })
    const slow = player.registerCustomSound('custom:x', blobOf('slow'))
    await expect(player.registerCustomSound('custom:x', blobOf('broken'))).rejects.toThrow(/decode failed/)
    // 更早发起的慢解码此时才完成，但已被失败的最新提交取代。
    await decode.resolve('slow')
    await slow

    await player.play('custom:x')
    expect(ctx.sources).toHaveLength(1)
    expect(ctx.sources[0]!.buffer).toBe(DECODED.get('base'))
  })

  it('unregisterCustomSound 立即切断正在播放的自定义声音', async () => {
    const ctx = new FakeContext()
    const hanging = new WebAudioPlayer({
      createContext: () => ctx,
      delay: () => new Promise<void>(() => {}),
    })
    await hanging.registerCustomSound('custom:x', blobOf('x'))
    const pending = hanging.play('custom:x')
    await Promise.resolve()
    expect(ctx.sources).toHaveLength(1)
    hanging.unregisterCustomSound('custom:x')
    await expect(pending).resolves.toBeUndefined()
    expect(ctx.sources[0]!.stop).toHaveBeenCalled()
  })

  it('替换自定义声音时切断仍在播放的旧节点，让旧 play() 收尾', async () => {
    const ctx = new FakeContext()
    const decode = deferringDecode()
    ctx.decodeAudioData = decode.decode
    const hanging = new WebAudioPlayer({
      createContext: () => ctx,
      delay: () => new Promise<void>(() => {}),
    })
    const first = hanging.registerCustomSound('custom:x', blobOf('one'))
    await decode.resolve('one')
    await first
    const pending = hanging.play('custom:x')
    await Promise.resolve()
    expect(ctx.sources).toHaveLength(1)

    // 新上传解码完成后替换缓存，并立即停掉仍在播放的旧 source。
    const second = hanging.registerCustomSound('custom:x', blobOf('two'))
    await decode.resolve('two')
    await second
    await expect(pending).resolves.toBeUndefined()
    expect(ctx.sources[0]!.stop).toHaveBeenCalled()

    const replay = hanging.play('custom:x')
    await Promise.resolve()
    expect(ctx.sources).toHaveLength(2)
    expect(ctx.sources[1]!.buffer).toBe(DECODED.get('two'))
    hanging.stop('custom:x')
    await expect(replay).resolves.toBeUndefined()
  })

  it('AudioContext 不可用时 registerCustomSound 抛错', async () => {
    let fail = true
    const { player } = makePlayer(() => {
      if (fail) throw new Error('no webaudio')
      return new FakeContext()
    })
    const blob = { arrayBuffer: async () => new ArrayBuffer(0) } as Blob
    await expect(player.registerCustomSound('custom:x', blob)).rejects.toThrow(/unavailable/)
  })

  it('stop 在声音自然结束前切断其 oscillator 并使 play 提前 resolve', async () => {
    const ctx = new FakeContext()
    // 用“永不结束”的 delay 保持声音在播，验证 stop 主动切断并 resolve
    const hanging = new WebAudioPlayer({
      createContext: () => ctx,
      delay: () => new Promise<void>(() => {}),
    })
    const pending = hanging.play('startup') // 0.35s 上行扫频
    await Promise.resolve()
    expect(ctx.oscillators).toHaveLength(1)
    const osc = ctx.oscillators[0]!
    hanging.stop('startup')
    await expect(pending).resolves.toBeUndefined()
    expect(osc.stop).toHaveBeenCalled()
  })

  it('stop 自定义 buffer 声音会 stop 其 source 节点', async () => {
    const ctx = new FakeContext()
    const hanging = new WebAudioPlayer({
      createContext: () => ctx,
      delay: () => new Promise<void>(() => {}),
    })
    const blob = { arrayBuffer: async () => new ArrayBuffer(0) } as Blob
    await hanging.registerCustomSound('custom:x', blob)
    const pending = hanging.play('custom:x')
    await Promise.resolve()
    expect(ctx.sources).toHaveLength(1)
    hanging.stop('custom:x')
    await expect(pending).resolves.toBeUndefined()
    expect(ctx.sources[0]!.stop).toHaveBeenCalled()
  })

  it('stop 未播放的声音无副作用且不抛错', async () => {
    const ctx = new FakeContext()
    const { player } = makePlayer(() => ctx)
    expect(() => player.stop('nothing')).not.toThrow()
    await player.play('click')
    expect(ctx.oscillators).toHaveLength(1)
  })
})
