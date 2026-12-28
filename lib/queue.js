/**
 * 待播队列（2026-11-05）。
 *
 * 宿主在 Node 里，声音在浏览器里 —— 所以"服务端生成指令 / 浏览器取走并朗读"。
 * 队列用内存 + 单调递增序号：浏览器带 `since` 轮询，只取比它新的，避免重复播放。
 */
export class UtteranceQueue {
    max;
    hooks;
    items = [];
    seq = 0;
    dropped = 0;
    constructor(max, hooks = {}) {
        this.max = Math.max(1, max);
        this.hooks = hooks;
    }
    push(input) {
        this.seq += 1;
        const utterance = { ...input, seq: this.seq, createdAt: Date.now() };
        this.items.push(utterance);
        this.hooks.onPush?.(utterance);
        // 队列满了丢最旧的（宁可少念一句，也不让内存涨）
        while (this.items.length > this.max) {
            const dropped = this.items.shift();
            this.dropped += 1;
            if (dropped !== undefined)
                this.hooks.onDrop?.(dropped);
        }
        return utterance;
    }
    /**
     * 取 since 之后的所有条目（默认全量，用于首次同步）。
     *
     * since > 0 说明浏览器已经播到那一带了 —— 顺手把更旧的条目裁掉。
     * 这样即使有人把播放游标清零，也不会把历史积压当新内容复读一遍。
     */
    pending(since = 0) {
        if (since > 0)
            this.trimThrough(since);
        const items = this.items.filter(item => item.seq > since);
        return { items, cursor: items.length > 0 ? (items[items.length - 1]?.seq ?? since) : this.seq };
    }
    /** 丢掉 seq <= upto 的条目（已被消费的） */
    trimThrough(upto) {
        const kept = [];
        for (const item of this.items) {
            if (item.seq > upto)
                kept.push(item);
            else
                this.hooks.onDrop?.(item);
        }
        const removed = this.items.length - kept.length;
        this.items = kept;
        return removed;
    }
    /** 当前游标（浏览器首次进来时用它对齐，避免把历史重新念一遍） */
    cursor() {
        return this.seq;
    }
    stats() {
        return { length: this.items.length, seq: this.seq, dropped: this.dropped };
    }
    /** 丢掉满足条件的条目（例如切会话后旧会话还没播的句子）；返回丢了几条 */
    dropWhere(predicate) {
        const kept = [];
        for (const item of this.items) {
            if (predicate(item))
                this.hooks.onDrop?.(item);
            else
                kept.push(item);
        }
        const removed = this.items.length - kept.length;
        this.items = kept;
        this.dropped += removed;
        return removed;
    }
    clear() {
        for (const item of this.items)
            this.hooks.onDrop?.(item);
        this.items = [];
    }
    /** 撤掉刚入队的那条（"只合成不入队"的场景用） */
    removeLast() {
        const removed = this.items.pop();
        if (removed !== undefined)
            this.hooks.onDrop?.(removed);
    }
}
