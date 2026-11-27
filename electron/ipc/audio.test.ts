// @vitest-environment node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Arnold Wender / Wender Media

import { describe, expect, it, vi } from 'vitest'

/* The handler module imports `electron`, whose package entry loads a native
   binary that a unit test has no use for. Stub the module surface it touches. */
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  dialog: { showSaveDialog: vi.fn() },
}))

/* Keep real disk untouched — these tests must not leave a take.wav behind. */
vi.mock('node:fs/promises', () => ({
  writeFile: vi.fn(async () => {}),
}))

import { exportWavToDisk, registerAudioHandlers, validateWavExportInput } from './audio'
import { encodeWav } from '../wav-encoder'
import { dialog, ipcMain } from 'electron'

const SAMPLE_RATE = 48_000

function pcm(...samples: number[]): ArrayBuffer {
  return new Float32Array(samples).buffer
}

/** Read the 16-bit samples back out of an encoded WAV. */
function readInt16Samples(wav: Buffer): number[] {
  const count = (wav.length - 44) / 2
  const samples: number[] = []
  for (let i = 0; i < count; i++) samples.push(wav.readInt16LE(44 + i * 2))
  return samples
}

describe('validateWavExportInput', () => {
  it('accepts a well-formed stereo request', () => {
    expect(validateWavExportInput(pcm(0, 0), 48_000, 2)).toBeNull()
  })

  it('accepts the sampling-rate boundaries', () => {
    expect(validateWavExportInput(pcm(0), 8_000, 1)).toBeNull()
    expect(validateWavExportInput(pcm(0), 384_000, 1)).toBeNull()
  })

  it('rejects a sample rate outside 8000–384000', () => {
    expect(validateWavExportInput(pcm(0), 7_999, 1)).toBe('Invalid sample rate')
    expect(validateWavExportInput(pcm(0), 384_001, 1)).toBe('Invalid sample rate')
  })

  it('rejects non-integer, non-finite, and non-number sample rates', () => {
    expect(validateWavExportInput(pcm(0), 44_100.5, 1)).toBe('Invalid sample rate')
    expect(validateWavExportInput(pcm(0), Number.NaN, 1)).toBe('Invalid sample rate')
    expect(validateWavExportInput(pcm(0), Number.POSITIVE_INFINITY, 1)).toBe('Invalid sample rate')
    expect(validateWavExportInput(pcm(0), '44100', 1)).toBe('Invalid sample rate')
  })

  it('accepts 1 and 2 channels and rejects anything wider or non-integer', () => {
    expect(validateWavExportInput(pcm(0), 44_100, 1)).toBeNull()
    expect(validateWavExportInput(pcm(0), 44_100, 2)).toBeNull()
    expect(validateWavExportInput(pcm(0), 44_100, 0)).toBe('Invalid channel count')
    expect(validateWavExportInput(pcm(0), 44_100, 3)).toBe('Invalid channel count')
    expect(validateWavExportInput(pcm(0), 44_100, 1.5)).toBe('Invalid channel count')
  })

  it('rejects things that are not a non-empty ArrayBuffer', () => {
    expect(validateWavExportInput(new Uint8Array(8), 44_100, 1)).toBe('Invalid audio buffer')
    expect(validateWavExportInput(new ArrayBuffer(0), 44_100, 1)).toBe('Invalid audio buffer')
    expect(validateWavExportInput(null, 44_100, 1)).toBe('Invalid audio buffer')
    expect(validateWavExportInput(undefined, 44_100, 1)).toBe('Invalid audio buffer')
    expect(validateWavExportInput('pcm', 44_100, 1)).toBe('Invalid audio buffer')
  })

  it('rejects a byte length that is not a whole number of float32 samples', () => {
    expect(validateWavExportInput(new ArrayBuffer(6), 44_100, 1)).toBe('Invalid audio buffer')
  })
})

describe('exportWavToDisk', () => {
  it('returns the chosen path and writes a WAV with a valid RIFF header', async () => {
    const write = vi.fn(async () => {})
    const result = await exportWavToDisk(pcm(0, 0.5), SAMPLE_RATE, 1, {
      choosePath: async () => '/tmp/take.wav',
      write,
    })

    expect(result).toEqual({ path: '/tmp/take.wav' })
    expect(write).toHaveBeenCalledTimes(1)

    const [path, data] = write.mock.calls[0] as unknown as [string, Buffer]
    expect(path).toBe('/tmp/take.wav')
    expect(data.subarray(0, 4).toString('ascii')).toBe('RIFF')
    expect(data.readUInt32LE(4)).toBe(data.length - 8)
    expect(data.subarray(8, 12).toString('ascii')).toBe('WAVE')
    expect(data.subarray(12, 16).toString('ascii')).toBe('fmt ')
    expect(data.readUInt16LE(20)).toBe(1) // PCM
    expect(data.readUInt32LE(24)).toBe(SAMPLE_RATE)
    expect(data.subarray(36, 40).toString('ascii')).toBe('data')
    expect(data.readUInt32LE(40)).toBe(data.length - 44)
  })

  it('returns null when the save dialog is cancelled', async () => {
    const write = vi.fn()
    const result = await exportWavToDisk(pcm(0), SAMPLE_RATE, 1, {
      choosePath: async () => null,
      write,
    })
    expect(result).toBeNull()
    expect(write).not.toHaveBeenCalled()
  })

  it('returns an error instead of throwing when the dialog fails', async () => {
    const result = await exportWavToDisk(pcm(0), SAMPLE_RATE, 1, {
      choosePath: async () => {
        throw new Error('dialog exploded')
      },
      write: vi.fn(),
    })
    expect(result).toEqual({ error: 'Failed to choose an export destination' })
  })

  it('returns an error instead of throwing when the write fails', async () => {
    const result = await exportWavToDisk(pcm(0), SAMPLE_RATE, 1, {
      choosePath: async () => '/tmp/take.wav',
      write: async () => {
        throw new Error('EACCES')
      },
    })
    expect(result).toEqual({ error: 'Failed to encode or write the WAV file' })
  })

  it('refuses invalid input before opening a dialog', async () => {
    const choosePath = vi.fn(async () => '/tmp/take.wav')
    const result = await exportWavToDisk(pcm(0), 1_000, 1, { choosePath, write: vi.fn() })
    expect(result).toEqual({ error: 'Invalid sample rate' })
    expect(choosePath).not.toHaveBeenCalled()
  })
})

describe('encodeWav', () => {
  it('clamps float32 samples above 1 and below -1 into int16 range', () => {
    const wav = encodeWav(pcm(2, -2, 1, -1, 0), SAMPLE_RATE, 1)
    expect(readInt16Samples(wav)).toEqual([32767, -32768, 32767, -32768, 0])
  })

  it('scales negative samples by 32768 and positive samples by 32767', () => {
    const wav = encodeWav(pcm(0.5, -0.5), SAMPLE_RATE, 1)
    expect(readInt16Samples(wav)).toEqual([16384, -16384])
  })

  it('encodes stereo with the right block align and byte rate', () => {
    const wav = encodeWav(pcm(1, -1, 0, 0), SAMPLE_RATE, 2)
    expect(wav.readUInt16LE(22)).toBe(2) // channels
    expect(wav.readUInt32LE(28)).toBe(SAMPLE_RATE * 2 * 2) // byte rate
    expect(wav.readUInt16LE(32)).toBe(4) // block align
    expect(wav.readUInt16LE(34)).toBe(16) // bits per sample
    expect(readInt16Samples(wav)).toEqual([32767, -32768, 0, 0])
  })

  it('treats NaN samples as silence rather than throwing', () => {
    const wav = encodeWav(pcm(Number.NaN, 0.25), SAMPLE_RATE, 1)
    expect(readInt16Samples(wav)).toEqual([0, Math.round(0.25 * 32767)])
  })
})

describe('audio:export-wav handler', () => {
  /** Register the handler against a stubbed Electron and grab the callback. */
  function register() {
    const ipcHandle = vi.mocked(ipcMain.handle)
    ipcHandle.mockClear()
    registerAudioHandlers({} as unknown as import('electron').BrowserWindow)
    expect(ipcHandle).toHaveBeenCalledWith('audio:export-wav', expect.any(Function))
    const call = ipcHandle.mock.calls.find(([channel]) => channel === 'audio:export-wav')
    return call![1] as (
      event: unknown,
      buffer: ArrayBuffer,
      sampleRate: number,
      channels: number,
    ) => Promise<{ path: string } | { error: string } | null>
  }

  it('writes the chosen path after the dialog returns one', async () => {
    const showSaveDialog = vi.mocked(dialog.showSaveDialog)
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: '/tmp/take.wav' } as never)
    const handler = register()

    const result = await handler(null, pcm(0, 1), SAMPLE_RATE, 1)
    expect(result).toEqual({ path: '/tmp/take.wav' })
  })

  it('returns null when the save dialog is cancelled', async () => {
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: true, filePath: undefined } as never)
    const handler = register()

    expect(await handler(null, pcm(0), SAMPLE_RATE, 1)).toBeNull()
  })

  it('returns an error for an illegal sample rate instead of throwing', async () => {
    const handler = register()
    await expect(handler(null, pcm(0), 4_000, 1)).resolves.toEqual({ error: 'Invalid sample rate' })
    await expect(handler(null, pcm(0), 500_000, 1)).resolves.toEqual({ error: 'Invalid sample rate' })
  })

  it('returns an error for an illegal channel count instead of throwing', async () => {
    const handler = register()
    await expect(handler(null, pcm(0), SAMPLE_RATE, 0)).resolves.toEqual({ error: 'Invalid channel count' })
    await expect(handler(null, pcm(0), SAMPLE_RATE, 3)).resolves.toEqual({ error: 'Invalid channel count' })
  })
})
