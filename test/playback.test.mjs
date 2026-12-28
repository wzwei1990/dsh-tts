import assert from 'node:assert/strict'
import test from 'node:test'

// 与 smoke.test 一样隔离真实 profile：LiveConfig 会读 ~/.dsh/profiles/web/cordis.patch.yml，
// 不隔离的话用户设置（provider/audioDir）会让这里 apply 的测试配置漂移。
{
  const { mkdtemp } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = await mkdtemp(join(tmpdir(), 'dsh-tts-playback-test-'))
  process.env.DSH_HOME = home
  process.env.USERPROFILE = home
  process.env.HOME = home
}

test('播放回执：入队即算 speaking，started/ended 带真实 playedMs 与结束时间', async () => {
  const { PlaybackTracker } = await import('../lib/playback.js')
  let now = 1_000
  const tracker = new PlaybackTracker({ now: () => now })
  tracker.noteQueued(1, now)
  let snap = tracker.snapshot()
  assert.equal(snap.speaking, true, '已入队尚未开声也要保护麦克风')
  assert.equal(snap.currentSeq, 1)
  assert.equal(snap.queuedCount, 1)
  assert.equal(snap.endedAt, null)

  now = 1_800
  assert.equal(tracker.noteReceipt({ event: 'started', seq: 1, durationMs: 4000 }).accepted, true)
  snap = tracker.snapshot()
  assert.equal(snap.speaking, true)
  assert.equal(snap.startedAt, 1_800)
  assert.equal(snap.last.status, 'playing')

  now = 5_600
  assert.equal(tracker.noteReceipt({ event: 'ended', seq: 1, playedMs: 3800, durationMs: 4000 }).accepted, true)
  snap = tracker.snapshot()
  assert.equal(snap.speaking, false, '真实 ended 后立刻不再 speaking（不再靠估算窗口拖尾）')
  assert.equal(snap.currentSeq, null)
  assert.equal(snap.endedAt, 5_600)
  assert.equal(snap.last.status, 'ended')
  assert.equal(snap.last.playedMs, 3800)
  assert.equal(snap.last.durationMs, 4000)
})

test('播放回执：多句连续入队，前一句 ended 后仍保持 speaking 直到最后一句结束', async () => {
  const { PlaybackTracker } = await import('../lib/playback.js')
  let now = 100
  const tracker = new PlaybackTracker({ now: () => now })
  tracker.noteQueued(1, now)
  tracker.noteQueued(2, now)
  tracker.noteReceipt({ event: 'started', seq: 1 }, 200)
  now = 1_500
  tracker.noteReceipt({ event: 'ended', seq: 1, playedMs: 1300 }, now)
  let snap = tracker.snapshot()
  assert.equal(snap.speaking, true, '第二句还在队列里')
  assert.equal(snap.currentSeq, 2)
  now = 1_700
  tracker.noteReceipt({ event: 'started', seq: 2 }, now)
  now = 3_000
  tracker.noteReceipt({ event: 'ended', seq: 2, playedMs: 1300 }, now)
  snap = tracker.snapshot()
  assert.equal(snap.speaking, false)
  assert.equal(snap.endedAt, 3_000)
})

test('停止：requestStop 立刻退出 speaking 并递增 epoch；浏览器 stopped 回执补 playedMs，旧 epoch 迟到回执不覆盖新播报', async () => {
  const { PlaybackTracker } = await import('../lib/playback.js')
  let now = 100
  const tracker = new PlaybackTracker({ now: () => now })
  tracker.noteQueued(1, now)
  tracker.noteReceipt({ event: 'started', seq: 1, durationMs: 5000 }, 200)
  const stop = tracker.requestStop(1_000)
  assert.equal(stop.epoch, 1)
  let snap = tracker.snapshot()
  assert.equal(snap.speaking, false, '请求停止后立即恢复收音，不等浏览器回执')
  assert.equal(snap.epoch, 1)
  assert.equal(snap.last.status, 'stopped')
  assert.equal(snap.last.reason, 'stop-requested')

  // 浏览器暂停后回报已播毫秒数
  assert.equal(tracker.noteReceipt({ event: 'stopped', seq: 1, playedMs: 760, epoch: 1 }, 1_050).accepted, true)
  snap = tracker.snapshot()
  assert.equal(snap.last.playedMs, 760)
  assert.equal(snap.last.status, 'stopped')

  // 新的一句开始播放（epoch 仍为 1）
  tracker.noteQueued(2, 1_200)
  tracker.noteReceipt({ event: 'started', seq: 2, durationMs: 3000, epoch: 1 }, 1_300)
  // 旧页面迟到的 stopped 回执（epoch 0）不能把当前播报停掉
  const late = tracker.noteReceipt({ event: 'stopped', seq: 1, playedMs: 900, epoch: 0 }, 1_400)
  assert.equal(late.accepted, false)
  assert.equal(late.reason, 'stale-epoch')
  snap = tracker.snapshot()
  assert.equal(snap.speaking, true)
  assert.equal(snap.currentSeq, 2)
  assert.equal(snap.last.status, 'playing')
})

test('错误回执：标记 error 并结束 speaking', async () => {
  const { PlaybackTracker } = await import('../lib/playback.js')
  const tracker = new PlaybackTracker({ now: () => 500 })
  tracker.noteQueued(7, 100)
  tracker.noteReceipt({ event: 'error', seq: 7, error: '自动播放被拦' }, 500)
  const snap = tracker.snapshot()
  assert.equal(snap.speaking, false)
  assert.equal(snap.last.status, 'error')
  assert.match(snap.last.error, /自动播放/)
})

test('队列钩子：入队/裁剪/超限丢弃/clear 都会通知回执跟踪器', async () => {
  const { UtteranceQueue } = await import('../lib/queue.js')
  const events = []
  const queue = new UtteranceQueue(2, {
    onPush: (u) => events.push('push:' + u.seq),
    onDrop: (u) => events.push('drop:' + u.seq),
  })
  const a = queue.push({ text: '一', source: 'agent' })
  const b = queue.push({ text: '二', source: 'agent' })
  const c = queue.push({ text: '三', source: 'agent' })
  // 队列上限 2，挤掉 a
  assert.deepEqual(events, ['push:1', 'push:2', 'push:3', 'drop:1'])
  assert.deepEqual(queue.pending(0).items.map(u => u.seq), [b.seq, c.seq])
  queue.pending(c.seq)
  // pending(since) 裁剪掉 b、c（客户端说已播到 c）
  assert.deepEqual(events.slice(-2), ['drop:2', 'drop:3'])
  queue.push({ text: '四', source: 'agent' })
  queue.removeLast()
  assert.equal(events[events.length - 1], 'drop:4')
  queue.push({ text: '五', source: 'agent' })
  queue.clear()
  assert.match(events[events.length - 1], /^drop:5$/)
})

test('queue 单参构造仍兼容旧测试', async () => {
  const { UtteranceQueue } = await import('../lib/queue.js')
  const queue = new UtteranceQueue(3)
  queue.push({ text: '一', source: 'agent' })
  queue.clear()
  assert.equal(queue.stats().length, 0)
})

test('HTTP：playback 回执 / control / stop 路由联通；clear 递增 epoch 并立刻退出 speaking', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const mod = await import('../lib/index.js')
  const routes = new Map()
  const provided = {}
  const ctx = {
    tools: { register: () => {} },
    provide: (name, value) => { provided[name] = value },
    webServer: { register: (route) => routes.set(route.path, route) },
    on: () => () => {},
    logger: () => {},
  }
  const dir = await mkdtemp(join(tmpdir(), 'tts-http-playback-'))
  try {
    mod.apply(ctx, { provider: 'edge', enabled: true, audioDir: dir, autoRead: false })
    const api = provided.dshTts
    assert.equal(typeof api.playbackState, 'function')
    assert.equal(api.playbackState().speaking, false)

    const route = routes.get('/dsh-tts/api')
    assert.ok(route)
    const call = (url, method = 'GET', body) => new Promise((resolve) => {
      const listeners = {}
      const headers = {}
      const req = {
        url, method,
        on(event, cb) { listeners[event] = cb },
      }
      const res = {
        statusCode: 200,
        setHeader(k, v) { headers[k] = v },
        writeHead(code) { res.statusCode = code },
        end(payload) { resolve({ statusCode: res.statusCode, headers, body: payload ? JSON.parse(payload) : null }) },
      }
      route.handler(req, res)
      if (body !== undefined) {
        listeners.data?.(JSON.stringify(body))
        listeners.end?.()
      }
    })

    let res = await call('/dsh-tts/api/playback')
    assert.equal(res.statusCode, 200)
    assert.equal(res.body.speaking, false)
    res = await call('/dsh-tts/api/playback', 'POST', { event: 'started', seq: 5, durationMs: 2200 })
    assert.equal(res.body.accepted, true)
    assert.equal(res.body.playback.speaking, true, 'started 回执让 playbackState 进入 speaking')
    res = await call('/dsh-tts/api/control')
    assert.equal(res.body.epoch, 0)
    assert.equal(res.body.speaking, true)
    res = await call('/dsh-tts/api/clear')
    assert.equal(res.body.epoch, 1)
    assert.equal(res.body.playback.speaking, false, 'clear 立刻退出 speaking')
    res = await call('/dsh-tts/api/control')
    assert.equal(res.body.epoch, 1)
    // 旧 epoch 的迟到回执被拒
    res = await call('/dsh-tts/api/playback', 'POST', { event: 'stopped', seq: 5, epoch: 0, playedMs: 500 })
    assert.equal(res.body.accepted, false)
    assert.equal(res.body.reason, 'stale-epoch')
    // 正常 stopped 回执补全 playedMs
    res = await call('/dsh-tts/api/playback', 'POST', { event: 'stopped', seq: 5, epoch: 1, playedMs: 420 })
    assert.equal(res.body.accepted, true)
    assert.equal(res.body.playback.last.playedMs, 420)
    assert.equal(res.body.playback.last.status, 'stopped')
    // ended 回执
    res = await call('/dsh-tts/api/playback', 'POST', { event: 'started', seq: 6, durationMs: 1000 })
    assert.equal(res.body.accepted, true)
    res = await call('/dsh-tts/api/playback', 'POST', { event: 'ended', seq: 6, epoch: 1, playedMs: 980 })
    assert.equal(res.body.accepted, true)
    assert.equal(res.body.playback.speaking, false)
    assert.equal(res.body.playback.last.playedMs, 980)
    assert.equal(res.body.playback.last.status, 'ended')
    // 未知事件 400
    res = await call('/dsh-tts/api/playback', 'POST', { event: 'bogus', seq: 6 })
    assert.equal(res.statusCode, 400)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
