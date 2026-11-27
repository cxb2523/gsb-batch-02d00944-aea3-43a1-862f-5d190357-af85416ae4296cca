'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CanvasTexture, Color, NearestFilter, Vector2 } from 'three'
import { useStore } from '@/lib/store'
import { ORDERED_DITHERERS } from '@/webgl/utils/ordered-ditherers'
import { DitheringEffect } from './effect'
import { beginMatrixSwitch, notifyMatrixFrame } from './matrix-lifecycle'

/**
 * Owns a single DitheringEffect instance and keeps its uniforms in sync with the
 * zustand store (driven by the DOM control panel).
 *
 * The matrix texture lifecycle is strictly synchronized with `mode`:
 * - a mode transition is flagged synchronously at commit (layout effect) so
 *   capture actions know a switch is in flight before any frame renders;
 * - ordered modes build the new texture and update its size uniform *before*
 *   releasing the previous one, so a valid, correctly sized sampler is always
 *   bound while a frame can be rendered;
 * - RANDOM unbinds the sampler (null) while keeping the size uniform, and
 *   disposes the ordered texture; switching back regenerates it.
 */
export function useDitheringEffect() {
  const [effect] = useState(() => new DitheringEffect())

  const gammaCorrection = useStore((state) => state.gammaCorrection)
  const granularity = useStore((state) => state.granularity)
  const opacity = useStore((state) => state.opacity)
  const color = useStore((state) => state.color)
  const mode = useStore((state) => state.mode)

  // The texture owned by the currently committed mode (null while RANDOM or
  // before the first ordered texture is built).
  const matrixTextureRef = useRef<CanvasTexture | null>(null)

  useEffect(() => {
    effect.gammaCorrection = gammaCorrection
  }, [effect, gammaCorrection])

  useEffect(() => {
    effect.granularity = granularity
  }, [effect, granularity])

  useEffect(() => {
    effect.opacity = opacity
  }, [effect, opacity])

  const colorRef = useRef(new Color())
  useEffect(() => {
    colorRef.current.setRGB(color.r, color.g, color.b)
    effect.color = colorRef.current
  }, [effect, color])

  // Flag the transition synchronously at commit: this runs before the passive
  // effect below rebuilds the texture and before the next animation frame, so
  // an export/record triggered in the same task waits for the rendered frame
  // carrying the new matrix state instead of sampling a stale texture.
  useLayoutEffect(() => {
    beginMatrixSwitch(mode)
  }, [mode])

  useEffect(() => {
    if (mode === 'RANDOM') {
      effect.random = true

      // Unbind the ordered matrix texture: the random branch never samples it.
      // uMatrixTextureSize is intentionally left untouched to preserve the
      // size semantics for the next ordered mode.
      effect.matrixTexture = null
      const previous = matrixTextureRef.current
      matrixTextureRef.current = null
      previous?.dispose()
      return
    }

    effect.random = false

    const ditherer = ORDERED_DITHERERS[mode]

    const buffer = document.createElement('canvas')
    buffer.width = ditherer.x
    buffer.height = ditherer.y
    const context = buffer.getContext('2d')
    if (!context) {
      // No texture could be built: do not leave capture actions waiting
      // forever for a frame that never marks this switch complete.
      notifyMatrixFrame()
      return
    }

    const image = context.createImageData(ditherer.x, ditherer.y)
    const buffer32 = new Uint32Array(image.data.buffer)
    for (let i = 0; i < buffer32.length; i++) {
      const value = (ditherer.matrix[i] ?? 0) / ditherer.max
      const channel = Math.floor(value * 255)
      buffer32[i] = (255 << 24) | (channel << 16) | (channel << 8) | channel
    }
    context.putImageData(image, 0, 0)

    const texture = new CanvasTexture(buffer)
    texture.minFilter = NearestFilter
    texture.magFilter = NearestFilter
    texture.flipY = false

    // Establish the new texture and its size first, then release the previous
    // one: the uniform never points at a disposed or size-mismatched texture.
    effect.matrixTexture = texture
    effect.matrixTextureSize = new Vector2(ditherer.x, ditherer.y)

    const previous = matrixTextureRef.current
    matrixTextureRef.current = texture
    previous?.dispose()
  }, [effect, mode])

  // Unmount-only cleanup: dispose whatever texture the last committed mode left.
  useEffect(() => {
    const textureRef = matrixTextureRef
    return () => {
      textureRef.current?.dispose()
      textureRef.current = null
    }
  }, [])

  return effect
}
