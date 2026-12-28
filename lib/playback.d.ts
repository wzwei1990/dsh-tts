/**
 * 播放回执（2026-12-28）。
 *
 * 服务端只负责“入队”，真正的声音在浏览器里。这里记录每一条 utterance 的
 * 真实播放生命周期：queued → playing → ended / stopped / error。
 * 下游（dsh-windows 的收音/回声过滤、桌宠口型、字幕）据此拿到真实结束时间，
 * 不再依赖“字数 × 350ms + 固定尾音”的估算窗口。
 */
export type PlaybackStatus = 'queued' | 'playing' | 'ended' | 'stopped' | 'error';
export interface PlaybackRecord {
    seq: number;
    status: PlaybackStatus;
    queuedAt: number;
    startedAt?: number;
    endedAt?: number;
    durationMs?: number;
    playedMs?: number;
    error?: string;
    reason?: string;
    /** 这条记录被 stop/clear 影响时的序号（诊断用） */
    stopEpoch?: number;
    updatedAt: number;
}
export interface PlaybackReceipt {
    event: 'started' | 'progress' | 'ended' | 'stopped' | 'error';
    seq: number;
    /** 浏览器侧的采样时钟值（毫秒），服务端只做夹取与记录 */
    playedMs?: number;
    currentMs?: number;
    durationMs?: number;
    error?: string;
    reason?: string;
    /** 浏览器收到 stop 命令时的 epoch；用于丢弃旧页面的迟到回执 */
    epoch?: number;
}
export interface PlaybackSnapshot {
    /** 从入队（尚未开声）到播完或被停止，整段都算 speaking，方便上游在合成等待期也保护麦克风 */
    speaking: boolean;
    currentSeq: number | null;
    startedAt: number | null;
    endedAt: number | null;
    lastEventAt: number | null;
    queuedCount: number;
    epoch: number;
    last: PlaybackRecord | null;
    updatedAt: number;
}
export interface PlaybackTrackerOptions {
    /** 最多保留多少条历史记录（默认 200） */
    maxRecords?: number;
    /** 注入时钟便于测试 */
    now?: () => number;
}
export declare class PlaybackTracker {
    private readonly records;
    private readonly order;
    private readonly maxRecords;
    private readonly now;
    private currentSeq;
    private epoch;
    private updatedAt;
    private lastEventAt;
    private lastEndedAt;
    private lastStartedAt;
    private lastSeq;
    constructor(options?: PlaybackTrackerOptions);
    private touch;
    /** 服务端入队一条（包括自动朗读、tts_speak 等所有路径）。 */
    noteQueued(seq: number, at?: number): PlaybackRecord;
    /** 服务端合成后补上已知时长（浏览器 started 回执也会带 audio.duration）。 */
    noteDuration(seq: number, durationMs: number): void;
    /** 队列里被裁掉/丢弃但浏览器不会再播的条目。 */
    noteDropped(seq: number, at?: number): void;
    private advanceCurrent;
    /**
     * 浏览器回报真实播放事件。返回值表示这次回执是否被接纳（例如旧 epoch 的
     * 迟到 stopped 回执不会覆盖新开始的播报）。
     */
    noteReceipt(receipt: PlaybackReceipt, at?: number): {
        accepted: boolean;
        reason?: string;
    };
    /**
     * 请求立刻闭嘴：清空队列的同时停止当前正在播的音频。浏览器会在下一次
     * control 轮询时暂停当前 <audio> 并回 stopped + playedMs。
     */
    requestStop(at?: number): {
        epoch: number;
    };
    snapshot(): PlaybackSnapshot;
    /** 最近若干条记录（旧→新），诊断用。 */
    recent(limit?: number): PlaybackRecord[];
    /** 当前 stop 代次：浏览器轮询 control 时用来判断是否有新的停止请求。 */
    currentEpoch(): number;
    reset(): void;
}
