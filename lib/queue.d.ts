/**
 * 待播队列（2026-11-05）。
 *
 * 宿主在 Node 里，声音在浏览器里 —— 所以"服务端生成指令 / 浏览器取走并朗读"。
 * 队列用内存 + 单调递增序号：浏览器带 `since` 轮询，只取比它新的，避免重复播放。
 */
export interface Utterance {
    /** 单调递增序号 */
    seq: number;
    /** 要念的文本 */
    text: string;
    /** 语速/音高/音量（缺省用配置） */
    rate?: number;
    pitch?: number;
    volume?: number;
    /** 这条朗读属于哪个会话（自动朗读用；切会话语时据此丢掉旧队列） */
    sessionId?: string;
    /** 语言（如 zh-CN） */
    language?: string;
    /** 指定音色名 */
    voice?: string;
    /** 谁要说的（bili / live / napcat / user），给桌宠/舞台区分语气 */
    source: string;
    /** 服务端已合成音频时的可访问地址（/dsh-tts/audio/xxx.mp3）；没有则浏览器自己念 */
    audioUrl?: string;
    /** 音频时长（毫秒，桌宠口型/进度条用） */
    durationMs?: number;
    createdAt: number;
}
export interface PendingResult {
    items: Utterance[];
    /** 下次轮询带上它，就不会重复取 */
    cursor: number;
}
export interface QueueHooks {
    /** 每入队一条触发（播放回执跟踪用） */
    onPush?: (utterance: Utterance) => void;
    /** 条目被裁剪/丢弃/清空、且不再会被播放时触发 */
    onDrop?: (utterance: Utterance) => void;
}
export declare class UtteranceQueue {
    private readonly max;
    private readonly hooks;
    private items;
    private seq;
    private dropped;
    constructor(max: number, hooks?: QueueHooks);
    push(input: Omit<Utterance, 'seq' | 'createdAt'>): Utterance;
    /**
     * 取 since 之后的所有条目（默认全量，用于首次同步）。
     *
     * since > 0 说明浏览器已经播到那一带了 —— 顺手把更旧的条目裁掉。
     * 这样即使有人把播放游标清零，也不会把历史积压当新内容复读一遍。
     */
    pending(since?: number): PendingResult;
    /** 丢掉 seq <= upto 的条目（已被消费的） */
    trimThrough(upto: number): number;
    /** 当前游标（浏览器首次进来时用它对齐，避免把历史重新念一遍） */
    cursor(): number;
    stats(): {
        length: number;
        seq: number;
        dropped: number;
    };
    /** 丢掉满足条件的条目（例如切会话后旧会话还没播的句子）；返回丢了几条 */
    dropWhere(predicate: (utterance: Utterance) => boolean): number;
    clear(): void;
    /** 撤掉刚入队的那条（"只合成不入队"的场景用） */
    removeLast(): void;
}
