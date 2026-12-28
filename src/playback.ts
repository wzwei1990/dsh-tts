/**
 * 播放回执（2026-12-28）。
 *
 * 服务端只负责“入队”，真正的声音在浏览器里。这里记录每一条 utterance 的
 * 真实播放生命周期：queued → playing → ended / stopped / error。
 * 下游（dsh-windows 的收音/回声过滤、桌宠口型、字幕）据此拿到真实结束时间，
 * 不再依赖“字数 × 350ms + 固定尾音”的估算窗口。
 */

export type PlaybackStatus = 'queued' | 'playing' | 'ended' | 'stopped' | 'error'

export interface PlaybackRecord {
  seq: number
  status: PlaybackStatus
  queuedAt: number
  startedAt?: number
  endedAt?: number
  durationMs?: number
  playedMs?: number
  error?: string
  reason?: string
  /** 这条记录被 stop/clear 影响时的序号（诊断用） */
  stopEpoch?: number
  updatedAt: number
}

export interface PlaybackReceipt {
  event: 'started' | 'progress' | 'ended' | 'stopped' | 'error'
  seq: number
  /** 浏览器侧的采样时钟值（毫秒），服务端只做夹取与记录 */
  playedMs?: number
  currentMs?: number
  durationMs?: number
  error?: string
  reason?: string
  /** 浏览器收到 stop 命令时的 epoch；用于丢弃旧页面的迟到回执 */
  epoch?: number
}

export interface PlaybackSnapshot {
  /** 从入队（尚未开声）到播完或被停止，整段都算 speaking，方便上游在合成等待期也保护麦克风 */
  speaking: boolean
  currentSeq: number | null
  startedAt: number | null
  endedAt: number | null
  lastEventAt: number | null
  queuedCount: number
  epoch: number
  last: PlaybackRecord | null
  updatedAt: number
}

export interface PlaybackTrackerOptions {
  /** 最多保留多少条历史记录（默认 200） */
  maxRecords?: number
  /** 注入时钟便于测试 */
  now?: () => number
}

function finitePositive(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

export class PlaybackTracker {
  private readonly records = new Map<number, PlaybackRecord>()
  private readonly order: number[] = []
  private readonly maxRecords: number
  private readonly now: () => number
  private currentSeq: number | null = null
  private epoch = 0
  private updatedAt = 0
  private lastEventAt: number | null = null
  private lastEndedAt: number | null = null
  private lastStartedAt: number | null = null
  private lastSeq: number | null = null

  constructor(options: PlaybackTrackerOptions = {}) {
    this.maxRecords = Math.max(1, Math.floor(options.maxRecords ?? 200))
    this.now = options.now ?? (() => Date.now())
  }

  private touch(record: PlaybackRecord, at: number): void {
    record.updatedAt = at
    this.updatedAt = at
    this.lastEventAt = at
    this.lastSeq = record.seq
    const existing = this.order.indexOf(record.seq)
    if (existing >= 0) this.order.splice(existing, 1)
    this.order.push(record.seq)
    while (this.order.length > this.maxRecords) {
      const old = this.order.shift()
      if (old !== undefined) this.records.delete(old)
    }
  }

  /** 服务端入队一条（包括自动朗读、tts_speak 等所有路径）。 */
  noteQueued(seq: number, at?: number): PlaybackRecord {
    const time = at ?? this.now()
    const existing = this.records.get(seq)
    if (existing !== undefined) return existing
    const record: PlaybackRecord = { seq, status: 'queued', queuedAt: time, updatedAt: time }
    this.records.set(seq, record)
    if (this.currentSeq === null) this.currentSeq = seq
    this.touch(record, time)
    return record
  }

  /** 服务端合成后补上已知时长（浏览器 started 回执也会带 audio.duration）。 */
  noteDuration(seq: number, durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return
    const record = this.records.get(seq)
    if (record !== undefined) record.durationMs = Math.round(durationMs)
  }

  /** 队列里被裁掉/丢弃但浏览器不会再播的条目。 */
  noteDropped(seq: number, at?: number): void {
    const record = this.records.get(seq)
    if (record === undefined) return
    if (record.status === 'ended' || record.status === 'stopped' || record.status === 'error') return
    const time = at ?? this.now()
    record.status = 'stopped'
    record.endedAt = time
    record.reason = record.reason ?? 'dropped'
    this.touch(record, time)
    if (this.currentSeq === seq) this.advanceCurrent()
  }

  private advanceCurrent(): void {
    if (this.currentSeq !== null) {
      const current = this.records.get(this.currentSeq)
      if (current !== undefined && (current.status === 'queued' || current.status === 'playing')) return
    }
    const next = this.order.find((seq) => {
      const record = this.records.get(seq)
      return record !== undefined && (record.status === 'queued' || record.status === 'playing')
    })
    this.currentSeq = next ?? null
  }

  /**
   * 浏览器回报真实播放事件。返回值表示这次回执是否被接纳（例如旧 epoch 的
   * 迟到 stopped 回执不会覆盖新开始的播报）。
   */
  noteReceipt(receipt: PlaybackReceipt, at?: number): { accepted: boolean; reason?: string } {
    const time = at ?? this.now()
    if (typeof receipt.seq !== 'number' || !Number.isFinite(receipt.seq)) {
      return { accepted: false, reason: 'invalid-seq' }
    }
    const validEvents = new Set(['started', 'progress', 'ended', 'stopped', 'error'])
    if (!validEvents.has(receipt.event)) return { accepted: false, reason: 'invalid-event' }
    // 旧 epoch 的迟到回执：只接受 late ended/stopped 用来补全 playedMs，但不改变 speaking/当前条目。
    const staleEpoch = typeof receipt.epoch === 'number' && receipt.epoch < this.epoch
    let record = this.records.get(receipt.seq)
    if (record === undefined) {
      // 浏览器可能因为服务端重启或队列被清理而回报一条我们没记录的；留一条历史用于诊断，不当作当前播报。
      record = { seq: receipt.seq, status: 'queued', queuedAt: time, updatedAt: time }
      this.records.set(receipt.seq, record)
      this.order.push(receipt.seq)
    }
    if (staleEpoch) {
      if ((receipt.event === 'ended' || receipt.event === 'stopped' || receipt.event === 'error') && record.endedAt === undefined) {
        record.endedAt = time
        record.playedMs = finitePositive(receipt.playedMs ?? receipt.currentMs)
      }
      return { accepted: false, reason: 'stale-epoch' }
    }
    const duration = finitePositive(receipt.durationMs)
    if (duration !== undefined && record.durationMs === undefined) record.durationMs = Math.round(duration)
    if (receipt.event === 'started') {
      record.status = 'playing'
      record.startedAt = record.startedAt ?? time
      // 同一 seq 可能因自动播放被拦后重试：重新开始时要清掉上一轮的结束/错误标记。
      record.endedAt = undefined
      record.error = undefined
      record.reason = undefined
      this.lastStartedAt = time
      this.currentSeq = receipt.seq
    } else if (receipt.event === 'progress') {
      if (record.status === 'queued') {
        record.status = 'playing'
        record.startedAt = record.startedAt ?? time
      }
      const played = finitePositive(receipt.playedMs ?? receipt.currentMs)
      if (played !== undefined) record.playedMs = Math.round(played)
    } else if (receipt.event === 'ended') {
      record.status = 'ended'
      record.startedAt = record.startedAt ?? time
      record.endedAt = time
      record.playedMs = Math.round(finitePositive(receipt.playedMs ?? receipt.currentMs) ?? record.durationMs ?? 0)
      this.lastEndedAt = time
      this.advanceCurrent()
    } else if (receipt.event === 'stopped') {
      record.status = 'stopped'
      record.endedAt = time
      record.playedMs = Math.round(finitePositive(receipt.playedMs ?? receipt.currentMs) ?? 0)
      if (receipt.reason !== undefined) record.reason = receipt.reason
      this.lastEndedAt = time
      this.advanceCurrent()
    } else if (receipt.event === 'error') {
      record.status = 'error'
      record.endedAt = time
      record.error = receipt.error ?? 'playback-error'
      if (receipt.reason !== undefined) record.reason = receipt.reason
      this.lastEndedAt = time
      this.advanceCurrent()
    }
    this.touch(record, time)
    return { accepted: true }
  }

  /**
   * 请求立刻闭嘴：清空队列的同时停止当前正在播的音频。浏览器会在下一次
   * control 轮询时暂停当前 <audio> 并回 stopped + playedMs。
   */
  requestStop(at?: number): { epoch: number } {
    const time = at ?? this.now()
    this.epoch += 1
    this.currentSeq = null
    for (const record of this.records.values()) {
      if (record.status === 'queued' || record.status === 'playing') {
        record.status = 'stopped'
        record.endedAt = time
        record.stopEpoch = this.epoch
        record.reason = record.reason ?? 'stop-requested'
        record.updatedAt = time
      }
    }
    this.lastEndedAt = time
    this.updatedAt = time
    this.lastEventAt = time
    return { epoch: this.epoch }
  }

  snapshot(): PlaybackSnapshot {
    this.advanceCurrent()
    let current: PlaybackRecord | null = this.currentSeq === null ? null : (this.records.get(this.currentSeq) ?? null)
    const activeCount = [...this.records.values()].filter(r => r.status === 'queued' || r.status === 'playing').length
    if (current === null && activeCount > 0) {
      this.advanceCurrent()
      current = this.currentSeq === null ? null : (this.records.get(this.currentSeq) ?? null)
    }
    const last = this.lastSeq === null ? null : (this.records.get(this.lastSeq) ?? null)
    const speaking = activeCount > 0
    return {
      speaking,
      currentSeq: this.currentSeq,
      startedAt: this.lastStartedAt ?? current?.queuedAt ?? null,
      endedAt: speaking ? null : this.lastEndedAt,
      lastEventAt: this.lastEventAt,
      queuedCount: activeCount,
      epoch: this.epoch,
      last: last === null ? null : { ...last },
      updatedAt: this.updatedAt,
    }
  }

  /** 最近若干条记录（旧→新），诊断用。 */
  recent(limit = 10): PlaybackRecord[] {
    const n = Math.max(1, Math.min(100, Math.floor(limit)))
    return this.order.slice(-n).map(seq => {
      const record = this.records.get(seq)
      return record === undefined ? undefined : { ...record }
    }).filter((record): record is PlaybackRecord => record !== undefined)
  }

  /** 当前 stop 代次：浏览器轮询 control 时用来判断是否有新的停止请求。 */
  currentEpoch(): number {
    return this.epoch
  }

  reset(): void {
    this.records.clear()
    this.order.length = 0
    this.currentSeq = null
    this.updatedAt = 0
    this.lastEventAt = null
    this.lastEndedAt = null
    this.lastStartedAt = null
    this.lastSeq = null
  }
}
