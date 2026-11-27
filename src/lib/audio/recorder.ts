/* SPDX-License-Identifier: MIT
   Copyright (c) 2026 Arnold Wender / Wender Media
   ──────────────────────────────────────────────────────────
   AudioRecorder — captures master gain output via MediaRecorder
   and exports as WebM (opus) for download.
   Uses MediaStreamAudioDestinationNode to tap the signal chain.
   ────────────────────────────────────────────────────────── */

import { getSharedContext, getMasterGain } from './context'
import { getStrudelOutputNode } from './strudel-tap'

/**
 * How long the attach loop waits before asking Strudel for its output node
 * again. superdough's controller is created on the first note, so a take that
 * starts before any note has played would otherwise never pick it up.
 */
export const STRUDEL_ATTACH_RETRY_MS = 250

/**
 * Upper bound on how long stop() waits for an in-flight Strudel lookup.
 *
 * The lookup itself is a dynamic import that normally settles in microseconds,
 * but stop() runs on a button press and must not hang if the module loader
 * stalls. Releasing after this still cannot leave a dangling edge: the attach
 * loop re-checks `stopping`/`released` after that await and refuses to connect.
 */
export const STRUDEL_ATTACH_SETTLE_MS = 2_000

/** Everything one take needs, kept together so a stale callback can tell
 *  whether it still belongs to the live recording. */
interface RecordingSession {
  destination: MediaStreamAudioDestinationNode
  stream: MediaStream
  recorder: MediaRecorder
  master: AudioNode
  chunks: Blob[]
  /** Node connected in addition to master, or null while not attached. */
  attachNode: AudioNode | null
  /** True while stop() is waiting for the attach loop to settle. */
  stopping: boolean
  /** True once resources are released — callbacks must not touch anything. */
  released: boolean
  stopPromise: Promise<Blob> | null
  /** Resolves once the attach loop has fully settled. */
  attach: Promise<void>
  resolveAttach: () => void
  /** Wakes the pending retry wait when recording stops. */
  stopWaiters: Set<() => void>
  signalStop: () => void
  error: Error | null
  /** Set while stop() is waiting on MediaRecorder, so errors reject it. */
  failStop: ((error: Error) => void) | null
}

/** Injection seam — production defaults below; tests supply fakes. */
export interface AudioRecorderDeps {
  getContext: () => AudioContext
  getMasterGain: () => AudioNode
  getStrudelOutput: () => Promise<AudioNode | null>
  createDestination: (ctx: AudioContext) => MediaStreamAudioDestinationNode
  createMediaRecorder: (stream: MediaStream) => MediaRecorder
  /** Retry interval for looking up Strudel's output node. */
  attachRetryMs?: number
  /** Max time stop() waits for an in-flight lookup before releasing anyway. */
  attachSettleMs?: number
}

/** Resolves after `ms`; used only to bound stop()'s wait on the attach loop. */
function settleTimeout(ms = STRUDEL_ATTACH_SETTLE_MS): { promise: Promise<void>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
  })
  return { promise, cancel: () => clearTimeout(timer) }
}

/** Wait for `work` but never longer than `ms`, so a stalled lookup cannot hang
 *  the record button. */
async function settleWithin(work: Promise<void>, ms?: number): Promise<void> {
  const timeout = settleTimeout(ms)
  try {
    await Promise.race([work, timeout.promise])
  } finally {
    timeout.cancel()
  }
}

function createDefaultMediaRecorder(stream: MediaStream): MediaRecorder {
  const preferred = 'audio/webm;codecs=opus'
  const supported =
    typeof MediaRecorder.isTypeSupported !== 'function' ||
    MediaRecorder.isTypeSupported(preferred)
  return supported ? new MediaRecorder(stream, { mimeType: preferred }) : new MediaRecorder(stream)
}

const defaultDeps: AudioRecorderDeps = {
  /* Call through the imported bindings rather than snapshotting them, so a
     test that swaps the module's exports is still honoured. */
  getContext: () => getSharedContext(),
  getMasterGain: () => getMasterGain(),
  getStrudelOutput: () => getStrudelOutputNode(),
  createDestination: (ctx) => ctx.createMediaStreamDestination(),
  createMediaRecorder: createDefaultMediaRecorder,
}

function describeRecorderError(event: Event): Error {
  /* MediaRecorderErrorEvent carries `error`; plain ErrorEvent carries `message`. */
  const detail = event as unknown as { message?: unknown; error?: unknown }
  if (event instanceof ErrorEvent && event.message) {
    return new Error(`MediaRecorder error: ${event.message}`)
  }
  if (detail.error instanceof Error) {
    return new Error(`MediaRecorder error: ${detail.error.message}`)
  }
  return new Error('MediaRecorder error')
}

/** Records audio from the master gain node and exports as WebM download. */
export class AudioRecorder {
  private session: RecordingSession | null = null

  /** The most recent finished take, kept so Export Audio has something to write. */
  private lastTake: Blob | null = null

  /** Error from a take that died on its own, surfaced by the next stop(). */
  private pendingError: Error | null = null

  private readonly deps: AudioRecorderDeps

  constructor(deps: AudioRecorderDeps = defaultDeps) {
    this.deps = deps
  }

  /**
   * Start recording — taps master gain into a MediaStreamDestination.
   *
   * The destination and MediaRecorder are created SYNCHRONOUSLY: a take that
   * begins before Strudel's controller exists must still capture Tone.js,
   * WebAudio, and later Strudel audio.
   *
   * Strudel is tapped SEPARATELY and deliberately. superdough terminates at
   * `audioContext.destination`, not at masterGain, so a recording that only
   * tapped the master bus captured silence for the default engine — which is
   * every session in the library. adoptSharedContextForStrudel() puts both on
   * the same context, which is what makes a single MediaStreamDestination able
   * to receive both.
   *
   * The controller only exists once a note has played, so the attach loop keeps
   * retrying while the take is live; each callback is bound to this session and
   * refuses to connect once it has stopped or been released.
   */
  start(): void {
    /* A take that is still tearing down owns only its own session, so a new
       take may begin immediately; refusing it would make the record button
       throw during the few milliseconds stop() spends flushing MediaRecorder. */
    if (this.session && !this.session.stopping) throw new Error('Already recording')
    this.pendingError = null

    const ctx = this.deps.getContext()
    const destination = this.deps.createDestination(ctx)
    const master = this.deps.getMasterGain()
    const stream = destination.stream

    let recorder: MediaRecorder
    try {
      master.connect(destination)
      recorder = this.deps.createMediaRecorder(stream)
    } catch (error) {
      /* Construction failed after the destination existed — release the edge
         and track here rather than leaving them for nobody to clean up. */
      try {
        master.disconnect(destination)
      } catch {
        /* Never connected */
      }
      try {
        stream.getTracks().forEach((track) => track.stop())
      } catch {
        /* Stream already inactive */
      }
      throw error
    }

    let resolveAttach = () => {}
    const attach = new Promise<void>((resolve) => {
      resolveAttach = resolve
    })
    const stopWaiters = new Set<() => void>()
    const signalStop = () => {
      for (const wake of stopWaiters) wake()
      stopWaiters.clear()
    }

    const session: RecordingSession = {
      destination,
      stream,
      recorder,
      master,
      chunks: [],
      attachNode: null,
      stopping: false,
      released: false,
      stopPromise: null,
      attach,
      resolveAttach,
      stopWaiters,
      signalStop,
      error: null,
      failStop: null,
    }

    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) session.chunks.push(event.data)
    }

    recorder.onerror = (event) => {
      const error = describeRecorderError(event)
      const failStop = session.failStop
      session.error = error
      const wasCurrent = this.session === session
      /* A recorder error kills the take; release now so any pending attach
         callback sees a released destination and bails. A stop() already
         waiting gets the rejection directly; otherwise the error waits for
         the next stop() — but only if this was still the live take. */
      this.releaseSession(session)
      if (failStop) failStop(error)
      else if (wasCurrent) this.pendingError = error
    }

    this.session = session
    void this.attachStrudel(session)

    try {
      recorder.start(100)
    } catch (error) {
      this.releaseSession(session)
      throw error
    }
  }

  /**
   * Ask Strudel for its output node until it appears, then connect it to this
   * take's destination. Resolves only when the take stops or the node attaches,
   * and never rejects.
   *
   * A node on another AudioContext is skipped rather than connected: connecting
   * across contexts throws, and a forced edge would carry no signal anyway. The
   * loop keeps looking in case the context is adopted mid-take.
   */
  private async attachStrudel(session: RecordingSession): Promise<void> {
    try {
      while (!session.stopping && !session.released) {
        let node: AudioNode | null = null
        try {
          node = await this.deps.getStrudelOutput()
        } catch {
          node = null
        }

        /* stop() may have landed while the lookup was in flight. Connecting
           now would leave an edge on a destination nobody will disconnect. */
        if (session.stopping || session.released) return

        if (node && node.context === session.destination.context) {
          try {
            node.connect(session.destination)
            session.attachNode = node
          } catch {
            /* Destination already gone — nothing was connected. */
          }
          return
        }

        await this.waitBeforeRetry(session)
      }
    } finally {
      session.resolveAttach()
    }
  }

  /** Sleep until the retry interval elapses or stop() wakes us. */
  private waitBeforeRetry(session: RecordingSession): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        session.stopWaiters.delete(finish)
        resolve()
      }
      const timer = setTimeout(finish, this.deps.attachRetryMs ?? STRUDEL_ATTACH_RETRY_MS)
      session.stopWaiters.add(finish)
    })
  }

  /** Stop recording and return the audio blob */
  stop(): Promise<Blob> {
    const session = this.session
    if (!session) {
      /* The take may have died on its own (recorder error) before stop landed;
         report that rather than a bare "not recording". */
      if (this.pendingError) {
        const error = this.pendingError
        this.pendingError = null
        return Promise.reject(error)
      }
      return Promise.reject(new Error('Not recording'))
    }
    if (session.stopPromise) return session.stopPromise

    session.stopPromise = (async () => {
      /* Stop retrying, but let an attach attempt that is already in flight
         settle before tearing anything down. That is what keeps the part of
         the take where Strudel was ready from being cut off by the race. */
      session.stopping = true
      session.signalStop()
      await settleWithin(session.attach, this.deps.attachSettleMs)

      if (session.error) {
        this.pendingError = null
        throw session.error
      }
      if (session.released) throw new Error('Recorder was released')

      return await new Promise<Blob>((resolve, reject) => {
        session.failStop = (error) => {
          session.failStop = null
          reject(error)
        }

        const finish = () => {
          /* If the take already failed or was released, onstop is a straggler
             from a dead recorder — never let it overwrite a good last take. */
          if (session.error || session.released) {
            reject(session.error ?? new Error('Recorder was released'))
            return
          }
          session.failStop = null
          const blob = new Blob(session.chunks, { type: 'audio/webm' })
          this.lastTake = blob
          this.releaseSession(session)
          resolve(blob)
        }
        session.recorder.onstop = finish

        /* A recorder that already stopped on its own will never fire onstop
           again — flush synchronously so stop() cannot hang. */
        if (session.recorder.state === 'inactive') {
          finish()
          return
        }

        try {
          session.recorder.stop()
        } catch (error) {
          session.failStop = null
          this.releaseSession(session)
          reject(error)
        }
      })
    })()

    return session.stopPromise
  }

  /** Stop recording and trigger a browser download */
  async stopAndDownload(filename = 'recording'): Promise<void> {
    const blob = await this.stop()
    const url = URL.createObjectURL(blob)

    /* Programmatic anchor click to trigger download dialog */
    const a = document.createElement('a')
    a.href = url
    a.download = `${filename}.webm`
    a.click()
    URL.revokeObjectURL(url)
  }

  /** Whether the recorder is currently capturing audio */
  isRecording(): boolean {
    return this.session !== null && !this.session.stopping && this.session.recorder.state === 'recording'
  }

  /** Disconnect every edge and release the stream. Idempotent per take. */
  private releaseSession(session: RecordingSession): void {
    if (session.released) return
    session.released = true
    session.stopping = true
    session.signalStop()

    if (this.session === session) this.session = null

    /* Disconnect only these edges — superdough's output also feeds the
       visualizer analyser, and masterGain feeds the speakers. */
    try {
      session.master.disconnect(session.destination)
    } catch {
      /* Already disconnected — safe to ignore */
    }
    if (session.attachNode) {
      try {
        session.attachNode.disconnect(session.destination)
      } catch {
        /* Already disconnected — safe to ignore */
      }
      session.attachNode = null
    }

    /* Release the MediaStream and its capture track; nothing else will. */
    try {
      session.stream.getTracks().forEach((track) => track.stop())
    } catch {
      /* Stream already inactive */
    }

    session.chunks = []
  }

  /** The last finished take, or null if nothing has been recorded this session. */
  getLastTake(): Blob | null {
    return this.lastTake
  }
}

/* Singleton recorder instance — one recorder per app */
let recorderInstance: AudioRecorder | null = null

export function getRecorder(): AudioRecorder {
  if (!recorderInstance) recorderInstance = new AudioRecorder()
  return recorderInstance
}

/** Optional injection points for tests — the app always uses the defaults. */
export interface WavExportDeps {
  /** Recorder to read the take from. Defaults to the app singleton. */
  recorder?: Pick<AudioRecorder, 'getLastTake'>
  /** Decoder for the WebM take. Defaults to the shared AudioContext. */
  decode?: (take: Blob) => Promise<AudioBuffer>
}

async function decodeWithSharedContext(take: Blob): Promise<AudioBuffer> {
  const data = await take.arrayBuffer()
  return getSharedContext().decodeAudioData(data)
}

/**
 * Export the last finished take as a WAV through the Electron main process.
 *
 * Decoding happens HERE, not in main: the IPC handler takes raw float32 PCM, and
 * shipping a WebM container across the bridge would put a demuxer in the
 * privileged process. The take is interleaved and capped at stereo, which is
 * what the handler's validation accepts.
 *
 * Returns null when there is no take, when not running under Electron, or when
 * the user cancels the native save dialog.
 */
export async function exportLastTakeAsWav(
  deps: WavExportDeps = {},
): Promise<{ path: string } | { error: string } | null> {
  const recorder = deps.recorder ?? getRecorder()
  const take = recorder.getLastTake()
  if (!take) return null

  const api = (window as unknown as {
    electronAPI?: {
      exportWav?: (
        buffer: ArrayBuffer,
        sampleRate: number,
        channels: number,
      ) => Promise<{ path: string } | { error: string } | null>
    }
  }).electronAPI
  if (!api?.exportWav) return null

  const decode = deps.decode ?? decodeWithSharedContext
  const decoded = await decode(take)

  /* Interleave into the shape encodeWav expects, capped at stereo — the IPC
     handler rejects anything wider. */
  const channels = Math.max(1, Math.min(2, decoded.numberOfChannels))
  const frames = decoded.length
  const interleaved = new Float32Array(frames * channels)
  for (let c = 0; c < channels; c++) {
    const data = decoded.getChannelData(c)
    for (let i = 0; i < frames; i++) interleaved[i * channels + c] = data[i]
  }

  return (await api.exportWav(interleaved.buffer, decoded.sampleRate, channels)) ?? null
}
