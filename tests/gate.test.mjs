import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { ValleyGate, createHttpHandler, resolveStorageFile } from '../lib/host.js'

const PEAK = Date.parse('2026-12-23T10:00:00+08:00') // 周三上午
const NOON = Date.parse('2026-12-23T12:00:00+08:00')
const AFTERNOON_PEAK = Date.parse('2026-12-23T14:30:00+08:00')
const EVENING = Date.parse('2026-12-23T18:00:00+08:00')
const QUIET = { log() {}, info() {}, warn() {}, error() {} }

function fixture(t, initialNow = PEAK, prompt, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'valley-gate-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const clock = { now: initialNow }
  let nextId = 0
  const promptMock = prompt || (async () => ({ accepted: true }))
  const make = () => new ValleyGate({
    dataFile: join(dir, 'queue.json'),
    profile: 'test',
    now: () => clock.now,
    logger: QUIET,
    prompt: promptMock,
    isBusy: options.isBusy,
    newId: () => `test-${++nextId}`,
  })
  return { dir, clock, make, prompt: promptMock }
}

function readDisk(dir) {
  return JSON.parse(readFileSync(join(dir, 'queue.json'), 'utf8'))
}

test('开关关闭时不排队；开启后峰时写入持久队列并顺延到 12:00', async (t) => {
  const f = fixture(t)
  const gate = f.make()
  t.after(() => gate.dispose())
  assert.equal(gate.state('s1').enabled, false)
  assert.deepEqual(gate.enqueue({ sessionId: 's1', text: '原话' }), { ok: false, code: 'DISABLED' })
  assert.equal(gate.state('s1').queue.length, 0)

  const settings = gate.toggle('s1', true)
  assert.equal(settings.enabled, true)
  assert.equal(settings.isPeak, true)
  assert.equal(settings.nextValleyAt, NOON)
  const accepted = gate.enqueue({ sessionId: 's1', text: '  原样的正文\n第二行  ', mode: 'steer', clientKey: 'k1' })
  assert.equal(accepted.ok, true)
  assert.equal(accepted.dueAt, NOON)
  assert.equal(accepted.state.queue.length, 1)
  assert.equal(accepted.state.queue[0].status, 'pending')
  assert.equal(gate.state('other').enabled, false)
  assert.equal(gate.state('other').queue.length, 0)
  // 同一会话、同一 key 不重复入队；不同会话不受影响。
  assert.equal(gate.enqueue({ sessionId: 's1', text: '重试', clientKey: 'k1' }).duplicate, true)
  assert.equal(gate.state('s1').queue.length, 1)
  assert.equal(readDisk(f.dir).queue[0].text, '  原样的正文\n第二行  ')
})

test('到谷时后把原文交给会话；峰时 pump 不会执行', async (t) => {
  const calls = []
  const f = fixture(t, PEAK, async (request, signal) => {
    calls.push({ request, signal })
    return { accepted: true }
  })
  const gate = f.make()
  t.after(() => gate.dispose())
  gate.toggle('s1', true)
  gate.enqueue({ sessionId: 's1', text: '第一行\n第二行', mode: 'steer' })
  await gate.pump()
  assert.equal(calls.length, 0)
  f.clock.now = NOON - 1
  await gate.pump()
  assert.equal(calls.length, 0)
  f.clock.now = NOON
  await gate.pump()
  assert.equal(calls.length, 1)
  const { request, signal } = calls[0]
  assert.equal(request.sessionId, 's1')
  assert.equal(request.mode, 'queue')
  assert.equal(request.clientTimeZone, 'Asia/Shanghai')
  assert.deepEqual(request.content, [{ type: 'text', text: '第一行\n第二行' }])
  assert.equal(typeof request.requestId, 'string')
  assert.equal(signal instanceof AbortSignal, true)
  assert.equal(gate.state('s1').queue.length, 0)
  assert.equal(readDisk(f.dir).queue.length, 0)
})

test('重启后设置和待执行消息都还在，requestId 不变；上次中断的 sending 会恢复成 pending', async (t) => {
  const calls = []
  const f = fixture(t, PEAK, async (request) => { calls.push(request); return { accepted: true } })
  const gate = f.make()
  gate.toggle('s1', true)
  gate.enqueue({ sessionId: 's1', text: '重启后也要执行' })
  const requestId = gate.state('s1').queue[0].id
  gate.dispose()
  const file = join(f.dir, 'queue.json')
  const disk = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(disk.version, 1)
  disk.queue[0].status = 'sending'
  writeFileSync(file, JSON.stringify(disk))

  const restored = f.make()
  t.after(() => restored.dispose())
  assert.equal(restored.state('s1').enabled, true)
  const pending = restored.state('s1').queue[0]
  assert.equal(pending.id, requestId)
  assert.equal(pending.status, 'pending')
  restored.kick()
  f.clock.now = NOON
  await restored.pump()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].content[0].text, '重启后也要执行')
  assert.equal(restored.state('s1').queue.length, 0)
})

test('关掉开关会让该会话正在等谷时的消息立即执行，不影响别的会话', async (t) => {
  const calls = []
  const f = fixture(t, PEAK, async (request) => { calls.push(request); return { accepted: true } })
  const gate = f.make()
  t.after(() => gate.dispose())
  gate.toggle('s1', true)
  gate.toggle('s2', true)
  gate.enqueue({ sessionId: 's1', text: 's1 a' })
  gate.enqueue({ sessionId: 's1', text: 's1 b' })
  gate.enqueue({ sessionId: 's2', text: 's2 stays queued' })
  gate.toggle('s1', false)
  await gate.pump()
  assert.deepEqual(calls.map(c => c.content[0].text), ['s1 a', 's1 b'])
  assert.equal(gate.state('s1').queue.length, 0)
  assert.equal(gate.state('s2').queue.length, 1)
  assert.equal(gate.state('s2').enabled, true)
})

test('投递失败保留原文和失败原因；退避后重试成功，或点立即执行重试', async (t) => {
  let attempts = 0
  const seen = []
  const f = fixture(t, PEAK, async (request) => {
    attempts += 1
    seen.push(request.content[0].text)
    if (attempts === 1) throw new Error('会话暂时繁忙')
    return { accepted: true }
  })
  const gate = f.make()
  t.after(() => gate.dispose())
  gate.toggle('s1', true)
  const id = gate.enqueue({ sessionId: 's1', text: '请继续这个任务' }).id
  f.clock.now = NOON
  await gate.pump()
  assert.equal(attempts, 1)
  let item = gate.state('s1').queue[0]
  assert.equal(item.status, 'failed')
  assert.equal(item.lastError, '会话暂时繁忙')
  assert.equal(item.text, '请继续这个任务')
  assert.equal(item.attempts, 1)
  // 退避期间普通 pump 不狂刷重试。
  f.clock.now = NOON + 500
  await gate.pump()
  assert.equal(attempts, 1)
  // 用户点“重试/立即执行”不必等退避结束。
  gate.runNow('s1', id)
  await gate.pump()
  assert.equal(attempts, 2)
  assert.deepEqual(seen, ['请继续这个任务', '请继续这个任务'])
  assert.equal(gate.state('s1').queue.length, 0)
})

test('投递失败的条目不会自动无限重试；退避结束后其他消息照常自动投递，失败条目可取消', async (t) => {
  const calls = []
  const f = fixture(t, PEAK, async (request) => {
    calls.push(request)
    if (request.content[0].text === '第一条会失败') throw new Error('仍未就绪')
    return { accepted: true }
  })
  const gate = f.make()
  t.after(() => gate.dispose())
  gate.toggle('s1', true)
  const failedId = gate.enqueue({ sessionId: 's1', text: '第一条会失败' }).id
  gate.enqueue({ sessionId: 's1', text: '第二条继续投递' })
  f.clock.now = NOON
  await gate.pump()
  assert.equal(calls.length, 1)
  assert.equal(gate.state('s1').queue[0].status, 'failed')
  assert.equal(gate.state('s1').queue[1].status, 'pending')
  // 退避期间，连后面的正常消息也稍等，避免在服务异常时刷新式重试。
  f.clock.now = NOON + 500
  await gate.pump()
  assert.equal(calls.length, 1)
  // 退避到期后，pending 的第二条继续；failed 的第一条只等用户点击重试。
  f.clock.now = NOON + 1000
  await gate.pump()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].content[0].text, '第二条继续投递')
  assert.equal(gate.state('s1').queue.length, 1)
  assert.equal(gate.state('s1').queue[0].status, 'failed')
  gate.cancel('s1', failedId)
  assert.equal(gate.state('s1').queue.length, 0)
})

test('取消会从内存和磁盘移除，之后 pump 不会投递', async (t) => {
  const calls = []
  const f = fixture(t, PEAK, async (request) => { calls.push(request); return { accepted: true } })
  const gate = f.make()
  t.after(() => gate.dispose())
  gate.toggle('s1', true)
  const id = gate.enqueue({ sessionId: 's1', text: '不要发了' }).id
  const state = gate.cancel('s1', id)
  assert.equal(state.queue.length, 0)
  assert.equal(readDisk(f.dir).queue.length, 0)
  f.clock.now = NOON
  await gate.pump()
  assert.equal(calls.length, 0)
  assert.throws(() => gate.cancel('s1', id), (error) => error.code === 'NOT_FOUND' && error.status === 404)
})

test('谷时也要进插件队列，再由 pump 立即投递首条', async (t) => {
  const calls = []
  const f = fixture(t, EVENING, async (request) => { calls.push(request); return { accepted: true } })
  const gate = f.make()
  t.after(() => gate.dispose())
  gate.toggle('s1', true)
  const queued = gate.enqueue({ sessionId: 's1', text: '现在就办' })
  assert.equal(queued.ok, true)
  assert.equal(queued.dueAt, EVENING)
  assert.equal(calls.length, 0, '仅入队时不应绕过插件直接交给会话')
  assert.equal(gate.state('s1').queue.length, 1)
  await gate.pump()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].content[0].text, '现在就办')
  assert.equal(gate.state('s1').queue.length, 0)
})

test('错过谷时窗口的普通消息顺延到下一谷时', async (t) => {
  const calls = []
  const f = fixture(t, PEAK, async (request) => { calls.push(request); return { accepted: true } })
  const gate = f.make()
  t.after(() => gate.dispose())
  gate.toggle('s1', true)

  gate.enqueue({ sessionId: 's1', text: '睡过头了' })
  f.clock.now = AFTERNOON_PEAK
  await gate.pump()
  assert.equal(calls.length, 0)
  assert.equal(gate.state('s1').queue[0].dueAt, EVENING)
  f.clock.now = EVENING
  await gate.pump()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].content[0].text, '睡过头了')
})

test('谷时连续发送：上一条仍在运行时，后续消息留在插件队列，空闲后自动逐条投递', async (t) => {
  const calls = []
  const running = new Set()
  const f = fixture(t, EVENING, async (request) => {
    calls.push(request)
    running.add(request.sessionId)
    return { accepted: true }
  }, { isBusy: id => running.has(id) })
  const gate = f.make()
  t.after(() => gate.dispose())
  gate.toggle('s1', true)
  gate.enqueue({ sessionId: 's1', text: '第一条' })
  gate.enqueue({ sessionId: 's1', text: '第二条' })
  gate.enqueue({ sessionId: 's1', text: '第三条' })

  await gate.pump()
  assert.deepEqual(calls.map(call => call.content[0].text), ['第一条'])
  assert.deepEqual(gate.state('s1').queue.map(item => item.text), ['第二条', '第三条'])
  assert.equal(gate.state('s1').busy, true)
  assert.deepEqual(readDisk(f.dir).queue.map(item => item.text), ['第二条', '第三条'])

  // 第一条结束：不手动 pump，等宿主自己的轮询把第二条自动送进去。
  running.delete('s1')
  const deadline = Date.now() + 2500
  while (calls.length < 2 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.deepEqual(calls.map(call => call.content[0].text), ['第一条', '第二条'])
  assert.deepEqual(gate.state('s1').queue.map(item => item.text), ['第三条'])
  assert.equal(gate.state('s1').busy, true)

  running.delete('s1')
  await gate.pump()
  assert.deepEqual(calls.map(call => call.content[0].text), ['第一条', '第二条', '第三条'])
  assert.equal(gate.state('s1').queue.length, 0)
  assert.equal(new Set(calls.map(call => call.requestId)).size, 3)
  assert.ok(calls.every(call => call.mode === 'queue'))
})

test('一个会话还在运行不会挡住其它会话；关闭开关后的多条也会按顺序等待上一条完成', async (t) => {
  const calls = []
  const running = new Set(['s1'])
  const f = fixture(t, PEAK, async (request) => {
    calls.push(request)
    running.add(request.sessionId)
    return { accepted: true }
  }, { isBusy: id => running.has(id) })
  const gate = f.make()
  t.after(() => gate.dispose())
  gate.toggle('s1', true)
  gate.toggle('s2', true)
  gate.enqueue({ sessionId: 's1', text: 's1 第一条' })
  gate.enqueue({ sessionId: 's1', text: 's1 第二条' })
  gate.enqueue({ sessionId: 's2', text: 's2 单独一条' })
  f.clock.now = NOON
  await gate.pump()
  assert.deepEqual(calls.map(call => call.content[0].text), ['s2 单独一条'])
  assert.equal(gate.state('s1').busy, true)
  assert.deepEqual(gate.state('s1').queue.map(item => item.text), ['s1 第一条', 's1 第二条'])

  running.delete('s1')
  gate.toggle('s1', false)
  await gate.pump()
  assert.deepEqual(calls.map(call => call.content[0].text), ['s2 单独一条', 's1 第一条'])
  assert.deepEqual(gate.state('s1').queue.map(item => item.text), ['s1 第二条'])
  running.delete('s1')
  await gate.pump()
  assert.deepEqual(calls.map(call => call.content[0].text), ['s2 单独一条', 's1 第一条', 's1 第二条'])
  assert.equal(gate.state('s1').queue.length, 0)
})

test('谷时启动的第一条跑到峰时才结束：后续消息顺延到下一个谷时', async (t) => {
  const calls = []
  const running = new Set()
  const f = fixture(t, NOON, async (request) => {
    calls.push(request)
    running.add(request.sessionId)
    return { accepted: true }
  }, { isBusy: id => running.has(id) })
  const gate = f.make()
  t.after(() => gate.dispose())
  gate.toggle('s1', true)
  gate.enqueue({ sessionId: 's1', text: '午间第一条' })
  gate.enqueue({ sessionId: 's1', text: '紧随其后' })
  await gate.pump()
  assert.deepEqual(calls.map(call => call.content[0].text), ['午间第一条'])

  running.delete('s1')
  f.clock.now = AFTERNOON_PEAK
  await gate.pump()
  assert.equal(calls.length, 1)
  assert.equal(gate.state('s1').queue[0].dueAt, EVENING)
  assert.equal(gate.state('s1').queue[0].status, 'pending')
  f.clock.now = EVENING
  await gate.pump()
  assert.deepEqual(calls.map(call => call.content[0].text), ['午间第一条', '紧随其后'])
  assert.equal(gate.state('s1').queue.length, 0)
})

test('读取运行状态失败时宁可等待也不抢跑，恢复后再继续', async (t) => {
  const calls = []
  let broken = true
  const f = fixture(t, EVENING, async (request) => { calls.push(request); return { accepted: true } }, {
    isBusy: () => { if (broken) throw new Error('registry offline'); return false },
  })
  const gate = f.make()
  t.after(() => gate.dispose())
  gate.toggle('s1', true)
  gate.enqueue({ sessionId: 's1', text: '先别抢跑' })
  await gate.pump()
  assert.equal(calls.length, 0)
  assert.equal(gate.state('s1').queue.length, 1)
  assert.equal(gate.state('s1').busy, true)
  broken = false
  await gate.pump()
  assert.equal(calls.length, 1)
  assert.equal(gate.state('s1').queue.length, 0)
})

test('定时器到谷时会自动投递（不手动 pump）', async (t) => {
  const calls = []
  const f = fixture(t, NOON - 80)
  const realStart = Date.now()
  const base = NOON - 80
  // 假时钟跟着真实时间走：从 11:59:59.920 出发，约 80ms 后真正跨进谷时。
  const gate = new ValleyGate({
    dataFile: join(f.dir, 'timed.json'),
    now: () => base + (Date.now() - realStart),
    prompt: async (request) => { calls.push(request); return { accepted: true } },
    logger: QUIET,
  })
  t.after(() => gate.dispose())
  gate.toggle('s1', true)
  assert.equal(gate._timerTarget, null)
  gate.enqueue({ sessionId: 's1', text: '定时器' })
  assert.ok(gate._timerTarget !== null, '应当为到点执行装上定时器')
  assert.ok(gate._timerTarget <= NOON)
  const deadline = Date.now() + 2000
  while (calls.length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(calls.length, 1)
  assert.equal(calls[0].content[0].text, '定时器')
  assert.equal(gate.state('s1').queue.length, 0)
})

test('API：健康检查、状态、开关、入队、取消、格式错误', async (t) => {
  const calls = []
  const f = fixture(t, PEAK, async (request) => { calls.push(request); return { accepted: true } })
  const gate = f.make()
  t.after(() => gate.dispose())
  const server = createServer(createHttpHandler(gate))
  t.after(() => new Promise(resolve => server.close(resolve)))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const json = async (path, init) => {
    const response = await fetch(base + path, init)
    return { status: response.status, body: await response.json() }
  }
  const post = (path, body, headers = { 'content-type': 'application/json' }) => json(path, {
    method: 'POST', headers, body: JSON.stringify(body),
  })

  assert.deepEqual((await json('/health')).body, { ok: true, name: 'valley-gate', version: '0.2.0', timeZone: 'Asia/Shanghai' })
  // DSH 的 exact 路由把包含前缀的完整 URL 交给处理器。
  assert.equal((await json('/dsh-valley-gate/api/health')).status, 200)
  assert.equal((await json('/dsh-valley-gate/api/state?sessionId=s1')).body.ok, true)
  const before = await json('/state?sessionId=s1')
  assert.equal(before.status, 200)
  assert.equal(before.body.ok, true)
  assert.equal(before.body.enabled, false)
  assert.equal(before.body.isPeak, true)
  assert.equal(before.body.nextValleyAt, NOON)

  const off = await post('/enqueue', { sessionId: 's1', text: '不该排' })
  assert.equal(off.body.code, 'DISABLED')
  const toggled = await post('/toggle', { sessionId: 's1', enabled: true })
  assert.equal(toggled.body.ok, true)
  assert.equal(toggled.body.enabled, true)
  const queued = await post('/enqueue', { sessionId: 's1', text: 'API 原文' })
  assert.equal(queued.body.ok, true)
  assert.equal(queued.body.state.queue[0].text, 'API 原文')
  const id = queued.body.id

  const wrongType = await post('/toggle', { sessionId: 's1', enabled: false }, { 'content-type': 'text/plain' })
  assert.equal(wrongType.status, 415)
  assert.equal(wrongType.body.code, 'UNSUPPORTED_MEDIA_TYPE')
  const malformed = await json('/toggle', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' })
  assert.equal(malformed.status, 400)
  assert.equal(malformed.body.code, 'BAD_JSON')
  const missing = await json('/state')
  assert.equal(missing.status, 400)
  assert.equal(missing.body.ok, false)
  const notFound = await post('/cancel', { sessionId: 's1', id: 'no-such-id' })
  assert.equal(notFound.status, 404)
  assert.equal(notFound.body.code, 'NOT_FOUND')
  const cancelled = await post('/cancel', { sessionId: 's1', id })
  assert.equal(cancelled.body.ok, true)
  assert.equal(cancelled.body.queue.length, 0)
  const noRoute = await json('/unknown')
  assert.equal(noRoute.status, 404)
  assert.equal(calls.length, 0)
})

test('存储文件优先跟随 profile 的 node_modules 位置，而不是旧 home', () => {
  const file = resolveStorageFile(new URL('file:///D:/dsh-data/dsh-home/profiles/desktop/node_modules/dsh-valley-gate/lib/host.js').href, { DSH_HOME: 'D:/elsewhere' })
  assert.match(file.replace(/\\/g, '/'), /^D:\/dsh-data\/dsh-home\/storages\/dsh-valley-gate\/desktop\.json$/)
  assert.match(resolveStorageFile('file:///C:/plain/host.js', { DSH_HOME: 'D:/by-env', DSH_PROFILE: 'p' }).replace(/\\/g, '/'), /^D:\/by-env\/storages\/dsh-valley-gate\/p\.json$/)
})
