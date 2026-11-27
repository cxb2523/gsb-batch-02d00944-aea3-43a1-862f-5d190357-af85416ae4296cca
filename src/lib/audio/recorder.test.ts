/* SPDX-License-Identifier: MIT
   Copyright (c) 2026 Arnold Wender / Wender Media
   ──────────────────────────────────────────────────────────
   AudioRecorder tests — fake destination, MediaRecorder, and
   Strudel output node; no real Web Audio or Electron needed.
   ────────────────────────────────────────────────────────── */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { AudioRecorder, exportLastTakeAsWav } from './recorder'

/** Controllable MediaRecorder stand-in. `stop()` fires onstop asynchronously,
 *  like the real one — that ordering is what stop() has to wait for. */
class FakeMediaRecorder {
  state: 'inactive' | 'recording' = 'inactive'
  ondataavailable: ((event: BlobEvent) => void) | null = null
  onstop: ((event: Event) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  start = vi.fn((_timeslice?: number) => {
    this.state = 'recording'
  })
  stop = vi.fn(() => {
    this.state = 'inactive'
    queueMicrotask(() => this.onstop?.(new Event('stop')))
  })
  emitChunk(bytes: number): void {
    this.ondataavailable?.({ data: new Blob([new Uint8Array(bytes)]) } as BlobEvent)
  }
  emitError(message: string): void {
    const event = new Event('error') as Event & { error: Error }
    event.error = new Error(message)
    this.onerror?.(event)
  }
}

function createFakeNode(context: object) {
  return {
    context,
    connect: vi.fn(),
    disconnect: vi.fn(),
  } as unknown as AudioNode & { connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; context: object }
}

function createHarness(options: {
  strudel?: () => Promise<AudioNode | null>
  attachRetryMs?: number
  attachSettleMs?: number
  failRecorderConstruction?: boolean
} = {}) {
  const context = { id: 'ctx' }
  const master = createFakeNode(context) as unknown as AudioNode & {
    connect: ReturnType<typeof vi.fn>
    disconnect: ReturnType<typeof vi.fn>
  }
  const track = { stop: vi.fn() }
  const stream = { getTracks: () => [track] } as unknown as MediaStream
  const destinations: Array<MediaStreamAudioDestinationNode & { disconnect: ReturnType<typeof vi.fn> }> = []
  const recorders: FakeMediaRecorder[] = []

  const deps = {
    getContext: () => context as unknown as AudioContext,
    getMasterGain: () => master,
    getStrudelOutput: options.strudel ?? (async () => null),
    createDestination: () => {
      const destination = {
        context,
        stream,
        disconnect: vi.fn(),
      } as unknown as MediaStreamAudioDestinationNode & { disconnect: ReturnType<typeof vi.fn> }
      destinations.push(destination)
      return destination
    },
    createMediaRecorder: () => {
      if (options.failRecorderConstruction) throw new Error('no encoder')
      const recorder = new FakeMediaRecorder()
      recorders.push(recorder)
      return recorder as unknown as MediaRecorder
    },
    attachRetryMs: options.attachRetryMs ?? 1,
    attachSettleMs: options.attachSettleMs ?? 1_000,
  }

  return {
    context,
    master,
    track,
    stream,
    destinations,
    recorders,
    createRecorder: () => new AudioRecorder(deps),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI
  vi.restoreAllMocks()
})

describe('AudioRecorder.start', () => {
  it('creates destination, stream, and MediaRecorder synchronously and taps master', () => {
    const h = createHarness()
    const recorder = h.createRecorder()

    recorder.start()

    expect(h.destinations).toHaveLength(1)
    expect(h.master.connect).toHaveBeenCalledWith(h.destinations[0])
    expect(h.recorders).toHaveLength(1)
    expect(h.recorders[0].start).toHaveBeenCalledTimes(1)
    expect(recorder.isRecording()).toBe(true)
  })

  it('refuses a second start while a take is live', () => {
    const h = createHarness()
    const recorder = h.createRecorder()
    recorder.start()
    expect(() => recorder.start()).toThrow(/Already recording/)
  })

  it('starts the take even while the Strudel controller is absent', () => {
    const h = createHarness()
    h.createRecorder().start()

    /* The destination and recorder exist before any note has played, which is
       what keeps the opening of the take from being lost. */
    expect(h.destinations).toHaveLength(1)
    expect(h.recorders[0].start).toHaveBeenCalledTimes(1)
  })

  it('releases the tap and stream if MediaRecorder construction fails', async () => {
    const h = createHarness({ failRecorderConstruction: true })
    const recorder = h.createRecorder()

    expect(() => recorder.start()).toThrow(/no encoder/)
    expect(h.master.connect).toHaveBeenCalledWith(h.destinations[0])
    expect(h.master.disconnect).toHaveBeenCalledWith(h.destinations[0])
    expect(h.track.stop).toHaveBeenCalledTimes(1)
    expect(recorder.isRecording()).toBe(false)
    /* The failed take left no session behind, so stop() reports not recording. */
    await expect(recorder.stop()).rejects.toThrow(/Not recording/)
  })
})

describe('AudioRecorder Strudel tap', () => {
  it('attaches an output node that only appears partway through the take', async () => {
    let calls = 0
    const nodeHolder = deferred<AudioNode | null>()
    const h = createHarness({
      strudel: () => {
        calls += 1
        return calls === 1 ? Promise.resolve(null) : nodeHolder.promise
      },
    })
    const node = createFakeNode(h.context)
    const recorder = h.createRecorder()

    recorder.start()
    await vi.waitFor(() => expect(calls).toBe(2))

    nodeHolder.resolve(node)
    await vi.waitFor(() => expect(node.connect).toHaveBeenCalledWith(h.destinations[0]))

    const recorderInstance = h.recorders[0]
    recorderInstance.emitChunk(16)
    const blob = await recorder.stop()

    expect(blob.size).toBe(16)
    expect(node.disconnect).toHaveBeenCalledWith(h.destinations[0])
  })

  it('does not hang stop() when a Strudel lookup never settles', async () => {
    const stalled = deferred<AudioNode | null>()
    const h = createHarness({
      strudel: () => stalled.promise,
      attachSettleMs: 5,
    })
    const recorder = h.createRecorder()
    const late = createFakeNode(h.context)

    recorder.start()
    h.recorders[0].emitChunk(3)

    /* The lookup is still in flight; stop() must give up waiting and still
       return the audio it captured. */
    const blob = await recorder.stop()
    expect(blob.size).toBe(3)
    expect(h.master.disconnect).toHaveBeenCalledWith(h.destinations[0])

    /* The lookup settles after release — its node must not be connected. */
    stalled.resolve(late)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(late.connect).not.toHaveBeenCalled()
  })

  it('drops a node that arrives after stop() and leaves no dangling edge', async () => {
    const pending = deferred<AudioNode | null>()
    const h = createHarness({ strudel: () => pending.promise })
    const node = createFakeNode(h.context)
    const recorder = h.createRecorder()

    recorder.start()
    h.recorders[0].emitChunk(8)

    const stopping = recorder.stop()
    /* stop() must wait for the in-flight attach attempt to settle. */
    pending.resolve(node)

    const blob = await stopping
    expect(blob.size).toBe(8)
    expect(node.connect).not.toHaveBeenCalled()
    expect(node.disconnect).not.toHaveBeenCalled()
    expect(h.master.disconnect).toHaveBeenCalledWith(h.destinations[0])
  })

  it('keeps recording when the Strudel lookup rejects', async () => {
    const h = createHarness({
      strudel: async () => {
        throw new Error('controller exploded')
      },
    })
    const recorder = h.createRecorder()

    recorder.start()
    h.recorders[0].emitChunk(4)
    const blob = await recorder.stop()

    expect(blob.size).toBe(4)
  })

  it('does not connect a node from another AudioContext', async () => {
    const foreign = createFakeNode({ id: 'other-context' })
    const h = createHarness({ strudel: async () => foreign })
    const recorder = h.createRecorder()

    recorder.start()
    await new Promise((resolve) => setTimeout(resolve, 0))
    h.recorders[0].emitChunk(2)
    await recorder.stop()

    /* Connecting across contexts throws, and a forced edge would carry no
       signal — so the node is skipped, not wired up. */
    expect(foreign.connect).not.toHaveBeenCalled()
  })

  it('stops retrying once the Strudel node is attached', async () => {
    let calls = 0
    const nodeHolder: { node: ReturnType<typeof createFakeNode> | null } = { node: null }
    const h = createHarness({
      strudel: async () => {
        calls += 1
        return nodeHolder.node
      },
    })
    const node = createFakeNode(h.context)
    nodeHolder.node = node
    const recorder = h.createRecorder()

    recorder.start()
    await vi.waitFor(() => expect(node.connect).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(calls).toBe(1)
    await recorder.stop()
  })
})

describe('AudioRecorder stop', () => {
  it('returns the collected chunks and releases every resource', async () => {
    const h = createHarness()
    const recorder = h.createRecorder()

    recorder.start()
    h.recorders[0].emitChunk(10)
    h.recorders[0].emitChunk(20)
    const blob = await recorder.stop()

    expect(blob.size).toBe(30)
    expect(blob.type).toBe('audio/webm')
    expect(recorder.getLastTake()).toBe(blob)
    expect(recorder.isRecording()).toBe(false)
    expect(h.master.disconnect).toHaveBeenCalledWith(h.destinations[0])
    expect(h.track.stop).toHaveBeenCalledTimes(1)
    expect(h.recorders[0].stop).toHaveBeenCalledTimes(1)
  })

  it('rejects when never started', async () => {
    const recorder = createHarness().createRecorder()
    await expect(recorder.stop()).rejects.toThrow(/Not recording/)
  })

  it('releases resources and reports the error when the recorder fails', async () => {
    const h = createHarness()
    const recorder = h.createRecorder()
    recorder.start()

    h.recorders[0].emitError('encoder died')

    await expect(recorder.stop()).rejects.toThrow(/encoder died/)
    expect(h.master.disconnect).toHaveBeenCalledWith(h.destinations[0])
    expect(h.track.stop).toHaveBeenCalledTimes(1)
  })

  it('does not leak destinations, streams, or edges across repeated takes', async () => {
    const h = createHarness()
    const recorder = h.createRecorder()

    for (let take = 0; take < 3; take++) {
      recorder.start()
      h.recorders[take].emitChunk(2)
      await recorder.stop()
    }

    expect(h.destinations).toHaveLength(3)
    expect(new Set(h.destinations).size).toBe(3)
    for (const destination of h.destinations) {
      expect(h.master.connect).toHaveBeenCalledWith(destination)
      expect(h.master.disconnect).toHaveBeenCalledWith(destination)
    }
    expect(h.track.stop).toHaveBeenCalledTimes(3)
    for (const fake of h.recorders) expect(fake.start).toHaveBeenCalledTimes(1)
  })

  it('allows a new take to begin while the previous one is still flushing', async () => {    const h = createHarness()
    const recorder = h.createRecorder()

    recorder.start()
    h.recorders[0].emitChunk(4)
    const first = recorder.stop() // onstop fires on the next microtask
    expect(recorder.isRecording()).toBe(false)

    recorder.start()
    expect(h.destinations).toHaveLength(2)
    expect(h.recorders).toHaveLength(2)

    await first
    /* The second take must survive the first take's release. */
    expect(h.master.disconnect).toHaveBeenCalledWith(h.destinations[0])
    expect(h.master.disconnect).not.toHaveBeenCalledWith(h.destinations[1])
    expect(recorder.isRecording()).toBe(true)

    h.recorders[1].emitChunk(6)
    const second = await recorder.stop()
    expect(second.size).toBe(6)
    expect(h.master.disconnect).toHaveBeenCalledWith(h.destinations[1])
  })
})

describe('exportLastTakeAsWav', () => {
  function installElectronApi(exportWav: ReturnType<typeof vi.fn>) {
    ;(window as unknown as { electronAPI: { exportWav: typeof exportWav } }).electronAPI = { exportWav }
    return exportWav
  }

  function fakeAudioBuffer(channelData: Float32Array[], sampleRate = 48_000) {
    return {
      numberOfChannels: channelData.length,
      length: channelData[0]?.length ?? 0,
      sampleRate,
      getChannelData: (channel: number) => channelData[channel],
    } as unknown as AudioBuffer
  }

  it('decodes the take, interleaves stereo, and forwards it to the IPC export', async () => {
    const left = new Float32Array([0.1, 0.2, 0.3])
    const right = new Float32Array([-0.1, -0.2, -0.3])
    const exportWav = installElectronApi(vi.fn(async () => ({ path: '/tmp/take.wav' })))

    const result = await exportLastTakeAsWav({
      recorder: { getLastTake: () => new Blob(['webm']) },
      decode: async () => fakeAudioBuffer([left, right]),
    })

    expect(result).toEqual({ path: '/tmp/take.wav' })
    expect(exportWav).toHaveBeenCalledTimes(1)

    const [buffer, sampleRate, channels] = exportWav.mock.calls[0]
    expect(sampleRate).toBe(48_000)
    expect(channels).toBe(2)
    const pcm = new Float32Array(buffer as ArrayBuffer)
    /* Interleaved L/R per frame, in order. Float32 rounding means these are
       compared approximately rather than bit-exactly. */
    expect(pcm).toHaveLength(6)
    const expected = [0.1, -0.1, 0.2, -0.2, 0.3, -0.3]
    expected.forEach((value, i) => expect(pcm[i]).toBeCloseTo(value, 6))
  })

  it('caps a multichannel take at the first two channels', async () => {
    const exportWav = installElectronApi(vi.fn(async () => ({ path: '/tmp/take.wav' })))
    const channel = (v: number) => new Float32Array([v, v])

    await exportLastTakeAsWav({
      recorder: { getLastTake: () => new Blob(['webm']) },
      decode: async () => fakeAudioBuffer([channel(1), channel(2), channel(3), channel(4)]),
    })

    const [buffer, , channels] = exportWav.mock.calls[0]
    expect(channels).toBe(2)
    expect(Array.from(new Float32Array(buffer as ArrayBuffer))).toEqual([1, 2, 1, 2])
  })

  it('keeps a mono take mono', async () => {
    const exportWav = installElectronApi(vi.fn(async () => ({ path: '/tmp/take.wav' })))

    await exportLastTakeAsWav({
      recorder: { getLastTake: () => new Blob(['webm']) },
      decode: async () => fakeAudioBuffer([new Float32Array([0.5, -0.5])], 44_100),
    })

    const [, sampleRate, channels] = exportWav.mock.calls[0]
    expect(sampleRate).toBe(44_100)
    expect(channels).toBe(1)
  })

  it('returns null when there is no take', async () => {
    const exportWav = installElectronApi(vi.fn())
    const result = await exportLastTakeAsWav({ recorder: { getLastTake: () => null } })
    expect(result).toBeNull()
    expect(exportWav).not.toHaveBeenCalled()
  })

  it('returns null when the save dialog is cancelled', async () => {
    installElectronApi(vi.fn(async () => null))
    const result = await exportLastTakeAsWav({
      recorder: { getLastTake: () => new Blob(['webm']) },
      decode: async () => fakeAudioBuffer([new Float32Array([0])]),
    })
    expect(result).toBeNull()
  })

  it('returns null when not running under Electron', async () => {
    const result = await exportLastTakeAsWav({
      recorder: { getLastTake: () => new Blob(['webm']) },
      decode: async () => fakeAudioBuffer([new Float32Array([0])]),
    })
    expect(result).toBeNull()
  })

  it('passes an error result through unchanged', async () => {
    installElectronApi(vi.fn(async () => ({ error: 'Invalid sample rate' })))
    const result = await exportLastTakeAsWav({
      recorder: { getLastTake: () => new Blob(['webm']) },
      decode: async () => fakeAudioBuffer([new Float32Array([0])]),
    })
    expect(result).toEqual({ error: 'Invalid sample rate' })
  })

  it('exports a take captured end-to-end by the recorder', async () => {
    const h = createHarness()
    const recorder = h.createRecorder()
    const exportWav = installElectronApi(vi.fn(async () => ({ path: '/tmp/take.wav' })))

    recorder.start()
    h.recorders[0].emitChunk(64)
    const take = await recorder.stop()

    const result = await exportLastTakeAsWav({
      recorder,
      decode: async () => {
        expect(await (take as Blob).size).toBe(64)
        return fakeAudioBuffer([new Float32Array([0.25, -0.25])])
      },
    })

    expect(result).toEqual({ path: '/tmp/take.wav' })
    const [buffer, sampleRate, channels] = exportWav.mock.calls[0]
    expect(sampleRate).toBe(48_000)
    expect(channels).toBe(1)
    expect(Array.from(new Float32Array(buffer as ArrayBuffer)).map((v) => Math.round(v * 4))).toEqual([1, -1])
  })
})
