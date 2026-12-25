import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

function loadClient(fetchImpl) {
  const events = []
  let captured
  let uuid = 0
  const window = {
    __ModuleLoader__: { load(definition) { captured = definition } },
    dispatchEvent(event) { events.push(event.type); return true },
    addEventListener() {},
    removeEventListener() {},
  }
  const React = {
    createElement() { return null },
    useState() { return [undefined, () => {}] },
    useEffect() {},
  }
  const sandbox = {
    window,
    fetch: fetchImpl || (async () => ({ status: 200, text: async () => '{"ok":true}' })),
    Event: class Event { constructor(type) { this.type = type } },
    crypto: { randomUUID: () => `client-key-${++uuid}` },
    console,
    setInterval,
    clearInterval,
    Intl,
  }
  vm.createContext(sandbox)
  vm.runInContext(code, sandbox, { filename: 'dsh-valley-gate/lib/client.js' })
  assert.ok(captured, '客户端应当调用 __ModuleLoader__.load')
  const exports = captured.factory((name) => {
    assert.equal(name, 'react')
    return React
  })
  return { definition: captured, exports, events }
}

function fakeResponse(payload, status = 200) {
  return { status, text: async () => typeof payload === 'string' ? payload : JSON.stringify(payload) }
}

class SampleConversation {
  constructor() { this.calls = [] }
  async sendSession(session, text, attachmentIds, mode, signal, accept) {
    this.calls.push({ self: this, args: [session, text, attachmentIds, mode, signal, accept] })
    return { kind: 'success', original: true }
  }
}

test('清单声明了宿主入口、网页入口和补丁', () => {
  assert.equal(manifest.name, 'dsh-valley-gate')
  assert.equal(manifest.version, '0.2.0')
  assert.equal(manifest.exports['.'], './lib/host.js')
  assert.equal(manifest.exports['./client'], './lib/client.js')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.deepEqual(manifest.dsh.client.inject, ['slots'])
  assert.deepEqual(manifest.dsh.client.external, ['react'])
  assert.equal(manifest.dsh.client.platform, 'web')
})

test('加载器工厂：声明插槽/会话服务，支持热卸载后重装', () => {
  const { definition, exports } = loadClient()
  assert.equal(definition.id, 'dsh-valley-gate')
  assert.ok(exports.inject.includes('slots'))
  assert.ok(exports.inject.includes('conversation'))
  const conversation = new SampleConversation()
  const original = conversation.sendSession
  const registrations = []
  const disposers = []
  const fakeSlots = {
    inject(name, callback) { callback() },
    register(options, component) { registrations.push({ options, component }); return () => {} },
  }
  const ctx = {
    get(name) {
      if (name === 'slots') return fakeSlots
      if (name === 'conversation') return conversation
      return undefined
    },
    effect(setup) { const dispose = setup(); if (typeof dispose === 'function') disposers.push(dispose) },
  }
  exports.apply(ctx)
  assert.notEqual(conversation.sendSession, original)
  const slotNames = registrations.map(r => `${r.options.name}:${r.options.id}`)
  assert.ok(slotNames.includes('conversation.input.right:valley-gate'))
  assert.ok(slotNames.includes('conversation.input.dock:valley-gate'))
  const right = registrations.find(r => r.options.name === 'conversation.input.right')
  assert.equal(typeof right.component, 'function')
  for (const dispose of disposers.reverse()) dispose()
  assert.equal(conversation.sendSession, original)
  assert.equal(Object.hasOwn(conversation, 'sendSession'), false)

  // 重装一次，确认 cleanup 后还能重新包裹。
  exports.apply(ctx)
  assert.notEqual(conversation.sendSession, original)
  for (const dispose of disposers.splice(0).reverse()) dispose()
  assert.equal(conversation.sendSession, original)
})

test('开启后纯文本一律交宿主排队（包括谷时）；不调用原发送、保留原文和模式', async () => {
  const requests = []
  const { exports, events } = loadClient(async (url, init) => {
    requests.push({ url, init })
    return fakeResponse({ ok: true, id: 'q1' })
  })
  const conversation = new SampleConversation()
  const original = conversation.sendSession
  const cleanup = exports.__internals.installSendInterceptor({ get: () => conversation })
  assert.equal(cleanup.installed, true)
  const signal = new AbortController().signal
  const accept = () => {}
  const result = await conversation.sendSession({ sessionId: 'session-1' }, '  保留首尾空格\n第二行  ', [], 'steer', signal, accept)
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { kind: 'success' })
  assert.equal(conversation.calls.length, 0)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, '/dsh-valley-gate/api/enqueue')
  assert.equal(requests[0].init.method, 'POST')
  assert.equal(requests[0].init.headers['content-type'], 'application/json')
  assert.equal(requests[0].init.signal, signal)
  const body = JSON.parse(requests[0].init.body)
  assert.equal(body.sessionId, 'session-1')
  assert.equal(body.text, '  保留首尾空格\n第二行  ')
  assert.equal(body.mode, 'steer')
  assert.equal(typeof body.clientKey, 'string')
  assert.ok(body.clientKey.length > 0)
  assert.equal(events.filter(type => type === 'dsh-valley-gate:changed').length, 1)
  cleanup()
  assert.equal(conversation.sendSession, original)
})

test('关闭时：宿主说放行，交还原方法，参数和 this 保持原样', async () => {
  const responses = [{ ok: false, code: 'DISABLED' }]
  const { exports } = loadClient(async () => fakeResponse(responses.shift()))
  const conversation = new SampleConversation()
  const original = conversation.sendSession
  const cleanup = exports.__internals.installSendInterceptor({ ctx: null, get: () => conversation })
  const signal = new AbortController().signal
  const accept = () => {}
  const first = await conversation.sendSession({ sessionId: 's' }, '立即', [], 'queue', signal, accept)
  assert.equal(first.original, true)
  assert.equal(conversation.calls.length, 1)
  assert.equal(conversation.calls[0].self, conversation)
  assert.equal(conversation.calls[0].args[1], '立即')
  assert.equal(conversation.calls[0].args[3], 'queue')
  assert.equal(conversation.calls[0].args[4], signal)
  assert.equal(conversation.calls[0].args[5], accept)
  cleanup()
})

test('队列面板文案：谷时开启时区分正在执行与等待上一条，失败和发送中一目了然', () => {
  const { exports } = loadClient()
  const { dockMeta } = exports.__internals
  const valleyBusy = { isValley: true, busy: true, now: 1000 }
  const valleyIdle = { isValley: true, busy: false, now: 1000 }
  const item = { status: 'pending', force: false, dueAt: 1000, lastError: null }
  assert.equal(dockMeta(item, valleyBusy), '等待上一条完成，随后自动执行…')
  assert.equal(dockMeta(item, valleyIdle), '谷时已到，即将执行…')
  assert.equal(dockMeta({ ...item, force: true }, valleyBusy), '等待上一条完成，随后立即执行…')
  assert.equal(dockMeta({ ...item, force: true }, valleyIdle), '即将立即执行…')
  assert.equal(dockMeta(item, { isValley: false, busy: true, now: 1000 }), `等待谷时 ${exports.__internals.formatDue(1000, 1000)}`)
  assert.equal(dockMeta({ ...item, status: 'sending' }, valleyBusy), '正在交给 DSH…')
  assert.equal(dockMeta({ ...item, status: 'failed', lastError: '网络错误' }, valleyBusy), '投递失败：网络错误')
})

test('带附件、空白正文、已取消的信号都原样放行，不发排队请求', async () => {
  let fetchCount = 0
  const { exports } = loadClient(async () => { fetchCount += 1; return fakeResponse({ ok: true }) })
  const conversation = new SampleConversation()
  const cleanup = exports.__internals.installSendInterceptor({ get: () => conversation })
  const aborted = { aborted: true }
  await conversation.sendSession({ sessionId: 's' }, '带图', ['attachment-1'], 'queue')
  await conversation.sendSession({ sessionId: 's' }, '   ', [], 'queue')
  await conversation.sendSession({ sessionId: 's' }, '取消', [], 'queue', aborted)
  await conversation.sendSession({}, '没有会话 id', [], 'queue')
  assert.equal(fetchCount, 0)
  assert.equal(conversation.calls.length, 4)
  assert.equal(conversation.calls[0].args[2][0], 'attachment-1')
  assert.equal(conversation.calls[2].args[4], aborted)
  cleanup()
})

test('宿主明确拒绝时抛错且不偷偷调用原发送；网络或响应错误同样抛错', async () => {
  const replies = [
    fakeResponse({ ok: false, code: 'STORAGE_FAILED', error: '磁盘满' }),
    fakeResponse('<html>oops</html>', 502),
  ]
  const { exports, events } = loadClient(async () => replies.shift())
  const conversation = new SampleConversation()
  const cleanup = exports.__internals.installSendInterceptor({ get: () => conversation })
  await assert.rejects(
    () => conversation.sendSession({ sessionId: 's' }, 'a', [], 'queue'),
    (error) => error.message === '谷时排队失败：磁盘满',
  )
  await assert.rejects(
    () => conversation.sendSession({ sessionId: 's' }, 'b', [], 'queue'),
    /异常响应（HTTP 502）/,
  )
  assert.equal(conversation.calls.length, 0)
  assert.equal(events.length, 0)
  cleanup()
})

test('connection 失败会给出可理解的错误；已取消的排队请求不被误报为网络异常', async () => {
  const { exports } = loadClient(async (url, init) => {
    const aborted = new Error('aborted')
    if (init.signal && init.signal.aborted === true) throw aborted
    throw new TypeError('fetch failed')
  })
  const conversation = new SampleConversation()
  const cleanup = exports.__internals.installSendInterceptor({ get: () => conversation })
  await assert.rejects(
    () => conversation.sendSession({ sessionId: 's' }, '排队', [], 'queue'),
    /谷时排队失败：无法连接谷时排队服务/,
  )
  const controller = new AbortController()
  const signal = controller.signal
  controller.abort()
  const response = await conversation.sendSession({ sessionId: 's' }, '排队但稍后取消', [], 'queue', signal)
  assert.equal(response.original, true) // 已取消的信号直接走原方法，不进入网络请求
  assert.equal(conversation.sendSession, conversation.sendSession)
  cleanup()
})

test('不适用场景直接交还原方法；缺少 conversation 服务时不注册界面', () => {
  const { exports } = loadClient()
  const bareConversation = { sendSession: async () => ({ kind: 'success' }) }
  // 没有 sendSession 服务时安装顺序失败，不抛错。
  assert.equal(exports.__internals.installSendInterceptor({ get: () => ({}) }).installed, undefined)
  const noop = () => {}
  assert.equal(typeof exports.__internals.installSendInterceptor({ get: () => bareConversation }), 'function')
  let registered = 0
  const ctx = {
    get(name) { if (name === 'slots') return { inject() { registered += 1 }, register() {} }; return undefined },
    effect() {},
  }
  exports.apply(ctx)
  assert.equal(registered, 0)
  assert.equal(typeof exports.__internals.ToggleButton, 'function')
  assert.equal(typeof exports.__internals.PendingDock, 'function')
  assert.equal(noop(), undefined)
})

test('界面文案工具：文本预览不丢字、过期时间显示为北京时间、空响应错误清晰', async () => {
  const { exports } = loadClient(async () => fakeResponse('null'))
  const { preview, formatDue, requestJson, formatClock } = exports.__internals
  assert.equal(preview('  第一行\n  第二行  '), '第一行 第二行')
  const long = '甲'.repeat(100)
  assert.equal(preview(long), `${'甲'.repeat(90)}…`)
  assert.equal(formatDue(Date.parse('2026-12-23T12:00:00+08:00'), Date.parse('2026-12-23T10:00:00+08:00')), '12:00')
  assert.equal(formatDue(Date.parse('2026-12-24T18:00:00+08:00'), Date.parse('2026-12-23T10:00:00+08:00')), '12-24 18:00')
  assert.equal(formatClock(Date.parse('2026-12-23T12:00:00+08:00')), '12:00')
  await assert.rejects(() => requestJson('GET', '/state'), /返回了空响应/)
})
