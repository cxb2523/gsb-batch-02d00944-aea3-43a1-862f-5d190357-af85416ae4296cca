/** Runtime bridge for the card's browser-local sound controls. */

import { createSnapshotStore, type SnapshotStore } from './clientStore.ts'
import { SoundAssignments, CUSTOM_SOUND_PREFIX, type SoundFileStorage } from '../core/sound-assignments.ts'
import { RuleTable } from '../core/rules.ts'
import { SoundScheduler } from '../core/scheduler.ts'
import { SoundToggles, TOGGLEABLE_EVENTS } from '../core/toggles.ts'
import { WebAudioPlayer } from '../platform/audio.ts'

/** Browser-local state for one configurable notification event. */
export interface BellSoundEventState {
  event: string
  enabled: boolean
  custom: boolean
  customName: string | undefined
}

/** What the card sees from the active browser sound runtime. */
export interface BellSoundControlsState {
  available: boolean
  events: readonly BellSoundEventState[]
}

/** Runtime operations that remain local because custom audio blobs live in IndexedDB. */
export interface BellSoundControls {
  getSnapshot(): BellSoundControlsState
  subscribe(listener: () => void): () => void
  setEnabled(event: string, enabled: boolean): void
  previewDefault(event: string): void
  previewCustom(event: string): void
  upload(event: string, file: File): void
  reset(event: string): void
  dispose(): void
}

interface BellSoundControlsOptions {
  toggles: SoundToggles
  assignments: SoundAssignments
  rules: RuleTable
  scheduler: SoundScheduler
  player: WebAudioPlayer
  soundStore: SoundFileStorage | null
}

function eventIsConfigurable(event: string): boolean {
  return TOGGLEABLE_EVENTS.some(entry => entry.event === event)
}

/**
 * 事件对应的稳定二进制键。同事件的上传共用该键，因此并发上传必须靠播放器
 * 的解码代号与操作票据来裁决「谁最终生效」，而不是靠不同的键隔离。
 */
function customSoundKey(event: string): string {
  return `${CUSTOM_SOUND_PREFIX}${event.replace(/[^a-zA-Z0-9-]/g, '_')}`
}

/** 事件自增票据：只有最新一次提交的操作可以写入分配表与播放器缓存。 */
class OperationTickets {
  private readonly latest = new Map<string, number>()

  /** 领取一张新票据，使此前所有在飞操作失效。 */
  claim(event: string): number {
    const next = (this.latest.get(event) ?? 0) + 1
    this.latest.set(event, next)
    return next
  }

  isCurrent(event: string, ticket: number): boolean {
    return this.latest.get(event) === ticket
  }

  clear(): void {
    this.latest.clear()
  }
}

/**
 * 同一事件的存储写操作串行化。解码可以并发，但落库顺序必须与提交顺序一致，
 * 否则慢的上传可能在新上传之后完成写入，让 IndexedDB 里留下旧文件。
 */
class StoreWriteQueue {
  private readonly chains = new Map<string, Promise<void>>()

  run(event: string, task: () => Promise<void>): Promise<void> {
    const previous = this.chains.get(event) ?? Promise.resolve()
    const next = previous.then(task, task)
    const settled = next.then(() => undefined, () => undefined)
    this.chains.set(event, settled)
    void settled.then(() => {
      if (this.chains.get(event) === settled) this.chains.delete(event)
    })
    return next
  }

  clear(): void {
    this.chains.clear()
  }
}

/** Owns localStorage/IndexedDB-backed controls for one active browser runtime. */
class BrowserBellSoundControls implements BellSoundControls {
  private readonly subscribers = new Set<() => void>()
  private readonly offToggles: () => void
  private readonly offAssignments: () => void
  private readonly tickets = new OperationTickets()
  private readonly storeWrites = new StoreWriteQueue()

  constructor(private readonly options: BellSoundControlsOptions) {
    this.offToggles = options.toggles.subscribe(() => { this.notify() })
    this.offAssignments = options.assignments.subscribe(() => { this.notify() })
  }

  getSnapshot(): BellSoundControlsState {
    return {
      available: true,
      events: TOGGLEABLE_EVENTS.map(entry => ({
        event: entry.event,
        enabled: this.options.toggles.isEnabled(entry.event),
        custom: this.options.assignments.isCustom(entry.event),
        customName: this.options.assignments.getName(entry.event),
      })),
    }
  }

  subscribe(listener: () => void): () => void {
    this.subscribers.add(listener)
    return () => { this.subscribers.delete(listener) }
  }

  setEnabled(event: string, enabled: boolean): void {
    if (!eventIsConfigurable(event)) return
    this.options.toggles.set(event, enabled)
  }

  previewDefault(event: string): void {
    if (!eventIsConfigurable(event)) return
    const soundId = this.options.rules.get(event)?.soundId
    if (soundId !== undefined) this.options.scheduler.submit(soundId, { priority: 9, cooldown: 0 })
  }

  previewCustom(event: string): void {
    if (!eventIsConfigurable(event)) return
    const soundId = this.options.assignments.getKey(event)
    if (soundId !== undefined) this.options.scheduler.submit(soundId, { priority: 9, cooldown: 0 })
  }

  /**
   * 上传并立即启用某事件的自定义声音。
   *
   * 顺序保证：先解码（失败则原分配与旧缓存都不动），成功后按提交顺序落库，
   * 最后才更新分配表。每次调用同步领取票据，响应回来时若票据已过期（期间
   * 又有上传或还原提交过），直接放弃，避免慢解码覆盖后发起的提交。
   *
   * 落库失败时把播放器缓存回滚到库中仍存在的旧字节，避免「播放的是新文件、
   * 元数据仍是旧文件」的脱节；库中已无旧字节则清掉该键，宁可回退也不谎报。
   */
  upload(event: string, file: File): void {
    if (!eventIsConfigurable(event) || this.options.soundStore === null) return
    const store = this.options.soundStore
    const key = customSoundKey(event)
    const ticket = this.tickets.claim(event)
    void (async () => {
      try {
        await this.options.player.registerCustomSound(key, file)
      } catch (error) {
        console.warn('[dsh-bell-notify] upload custom sound failed:', error)
        return // 解码失败：保持原分配不变，不写库、不动缓存
      }
      if (!this.tickets.isCurrent(event, ticket)) return // 已被更新提交取代
      try {
        await this.storeWrites.run(event, async () => {
          await store.put(key, file)
        })
      } catch (error) {
        console.warn('[dsh-bell-notify] persist custom sound failed:', error)
        await this.rollbackToStored(event, key, ticket)
        return
      }
      if (!this.tickets.isCurrent(event, ticket)) return
      this.options.assignments.set(event, key, file.name || undefined)
    })()
  }

  /**
   * 落库失败后的缓存回滚：分配仍指向该键则从存储重新注册旧字节，否则清掉
   * 这个键。票据检查与 register 调用之间不留 await，确保不会覆盖更新的提交。
   */
  private async rollbackToStored(event: string, key: string, ticket: number): Promise<void> {
    const store = this.options.soundStore
    if (store === null) return
    let previous: Blob | null = null
    try {
      previous = await store.get(key)
    } catch {
      previous = null
    }
    if (!this.tickets.isCurrent(event, ticket)) return
    if (previous !== null && this.options.assignments.getKey(event) === key) {
      try {
        await this.options.player.registerCustomSound(key, previous)
      } catch {
        this.options.player.unregisterCustomSound(key)
      }
    } else {
      this.options.player.unregisterCustomSound(key)
    }
  }

  /**
   * 还原默认：先同步失效在飞上传、清掉播放器缓存与分配表，使紧随其后的
   * 播放立即回退内置音；字节删除按序排队执行。
   *
   * 同时处理稳定键与当前分配键：旧版本可能给事件写过不同的键，只清分配键
   * 会留下已无引用的残留缓存/字节；两处都清保证还原后不留旧音频。
   */
  reset(event: string): void {
    if (!eventIsConfigurable(event)) return
    this.tickets.claim(event)
    const keys = new Set<string>([customSoundKey(event)])
    const assigned = this.options.assignments.getKey(event)
    if (assigned !== undefined) keys.add(assigned)
    for (const key of keys) this.options.player.unregisterCustomSound(key)
    this.options.assignments.set(event, null)
    if (this.options.soundStore !== null) {
      const store = this.options.soundStore
      void this.storeWrites.run(event, async () => {
        for (const key of keys) await store.remove(key)
      }).catch(() => {})
    }
  }

  dispose(): void {
    this.offToggles()
    this.offAssignments()
    this.tickets.clear()
    this.storeWrites.clear()
    this.subscribers.clear()
  }

  private notify(): void {
    for (const listener of [...this.subscribers]) {
      try {
        listener()
      } catch {
        /* A card listener must not interrupt the notification runtime. */
      }
    }
  }
}

/** Create the local controls once the sessions/browser runtime is active. */
export function createBellSoundControls(options: BellSoundControlsOptions): BellSoundControls {
  return new BrowserBellSoundControls(options)
}

/** Stable slot-facing cell that remains usable while the sessions service reconnects. */
export class BellSoundControlsCell {
  private readonly store: SnapshotStore<BellSoundControlsState> = createSnapshotStore({ available: false, events: [] })
  private controls: BellSoundControls | undefined
  private unsubscribe: (() => void) | undefined

  getSnapshot(): BellSoundControlsState {
    return this.store.getSnapshot()
  }

  subscribe(listener: () => void): () => void {
    return this.store.subscribe(listener)
  }

  attach(controls: BellSoundControls): () => void {
    this.detach()
    this.controls = controls
    const refresh = (): void => { this.store.set(controls.getSnapshot()) }
    refresh()
    this.unsubscribe = controls.subscribe(refresh)
    return () => {
      if (this.controls !== controls) return
      this.detach()
    }
  }

  setEnabled(event: string, enabled: boolean): void { this.controls?.setEnabled(event, enabled) }
  previewDefault(event: string): void { this.controls?.previewDefault(event) }
  previewCustom(event: string): void { this.controls?.previewCustom(event) }
  upload(event: string, file: File): void { this.controls?.upload(event, file) }
  reset(event: string): void { this.controls?.reset(event) }

  private detach(): void {
    this.unsubscribe?.()
    this.unsubscribe = undefined
    this.controls = undefined
    this.store.set({ available: false, events: [] })
  }
}
