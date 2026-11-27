// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Arnold Wender / Wender Media

import { ipcMain, dialog, BrowserWindow } from 'electron'
import { writeFile } from 'node:fs/promises'
import { encodeWav } from '../wav-encoder'

/** 30 minutes of stereo float32 at 48 kHz — far beyond any plausible take. */
const MAX_PCM_BYTES = 48_000 * 4 * 2 * 60 * 30

/** Range accepted by the WAV header's 32-bit sample-rate field, in practice. */
const MIN_SAMPLE_RATE = 8_000
const MAX_SAMPLE_RATE = 384_000

/** Width of one float32 sample in bytes — the buffer must divide evenly. */
const BYTES_PER_FLOAT32 = 4

/**
 * Validate an export request before anything is allocated.
 *
 * Everything crossing this boundary is renderer-supplied and therefore
 * attacker-supplied: this app evaluates shared patterns through Function() by
 * design. Validation must return a message, never throw — a rejected IPC
 * promise would surface to the caller as an exception instead of a result.
 */
export function validateWavExportInput(
  buffer: unknown,
  sampleRate: unknown,
  channels: unknown,
): string | null {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength === 0) {
    return 'Invalid audio buffer'
  }
  if (buffer.byteLength % BYTES_PER_FLOAT32 !== 0) {
    /* encodeWav does `new Float32Array(buffer)`, which throws RangeError on a
       byte length that is not a whole number of samples. */
    return 'Invalid audio buffer'
  }
  if (buffer.byteLength > MAX_PCM_BYTES) {
    return 'Recording too large to export'
  }
  if (
    typeof sampleRate !== 'number' ||
    !Number.isFinite(sampleRate) ||
    !Number.isInteger(sampleRate) ||
    sampleRate < MIN_SAMPLE_RATE ||
    sampleRate > MAX_SAMPLE_RATE
  ) {
    return 'Invalid sample rate'
  }
  if (
    typeof channels !== 'number' ||
    !Number.isInteger(channels) ||
    channels < 1 ||
    channels > 2
  ) {
    return 'Invalid channel count'
  }
  return null
}

/** Where the encoded WAV goes — injected so the flow is testable without Electron. */
export interface WavExportDeps {
  /** Resolves the destination path, or null when the user cancelled. */
  choosePath: () => Promise<string | null>
  /** Writes the encoded file. Rejecting maps to an `error` result. */
  write: (filePath: string, data: Buffer) => Promise<void>
}

/**
 * Validate, encode, and write a float32 PCM take as a 16-bit WAV.
 *
 * Returns null when the save dialog is cancelled, an `{ error }` object on
 * invalid input or a failed encode/write, and `{ path }` on success. It never
 * rejects: the IPC caller renders these outcomes as notifications.
 */
export async function exportWavToDisk(
  buffer: ArrayBuffer,
  sampleRate: number,
  channels: number,
  deps: WavExportDeps,
): Promise<{ path: string } | { error: string } | null> {
  const invalid = validateWavExportInput(buffer, sampleRate, channels)
  if (invalid) return { error: invalid }

  /* The dialog is also the rate limit: it is modal on the parent window, so a
     loop calling exportWav() cannot queue an unbounded stack of sheets. */
  let filePath: string | null
  try {
    filePath = await deps.choosePath()
  } catch {
    return { error: 'Failed to choose an export destination' }
  }
  if (!filePath) return null

  try {
    const wavBuffer = encodeWav(buffer, sampleRate, channels)
    await deps.write(filePath, wavBuffer)
    return { path: filePath }
  } catch {
    return { error: 'Failed to encode or write the WAV file' }
  }
}

/**
 * Register audio export IPC handlers.
 * Encodes float32 PCM data to WAV and saves to disk.
 *
 * The renderer decodes the WebM take and ships interleaved float32 PCM; the
 * privileged process never sees a container format.
 */
export function registerAudioHandlers(mainWindow: BrowserWindow): void {
  ipcMain.handle(
    'audio:export-wav',
    async (
      _event,
      buffer: ArrayBuffer,
      sampleRate: number,
      channels: number
    ) =>
      exportWavToDisk(buffer, sampleRate, channels, {
        choosePath: async () => {
          const result = await dialog.showSaveDialog(mainWindow, {
            title: 'Export Audio',
            defaultPath: 'recording.wav',
            filters: [{ name: 'WAV Audio', extensions: ['wav'] }],
          })
          if (result.canceled || !result.filePath) return null
          return result.filePath
        },
        write: (filePath, data) => writeFile(filePath, data),
      })
  )
}
