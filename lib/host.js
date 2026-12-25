// DSH 谷时排队 · 宿主半边
//
// 网页半边把“发消息”改成先问这里；这里决定是立即放行还是落盘排队。
// 到谷时后，用 DSH 自己的 sessionController.prompt 把原文送回同一个会话，
// 所以模型看到的就是一条普通的用户消息，工具、人格、模型选择都沿用会话原来的。
// 同一会话一次只投递一条；上一条还在运行时，后面的消息继续留在本插件的队列里。
import { mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { ZONE, isPeak, isValley, nextValleyStart } from './time.js'

export const name = 'valley-gate'
export const inject = ['webServer', 'sessionController', 'agents']
export const API_PREFIX = '/dsh-valley-gate/api'
export const VERSION = '0.2.0'

const MAX_BODY_BYTES = 8 * 1024 * 1024
const MAX_TIMER_MS = 2_147_483_647
const DELIVERY_TIMEOUT_MS = 60_000
const RETRY_DELAY_MS = 1_000
const MAX_ATTEMPTS_KEPT = 99
const BUSY_POLL_MS = 500

export class InputError extends Error {
  constructor(message, code = 'BAD_REQUEST', status = 400) {
    super(message)
    this.name = 'InputError'
    this.code = code
    this.status = status
  }
}

/**
 * DSH 在 DSH_HOME/profiles/<profile>/node_modules 里装插件；数据也留在 DSH_HOME。
 * 两个 profile 在同一进程里各自加载插件，因此队列文件按 profile 分开，避免抢同一个队列。
 */
export function resolveStorageFile(metaUrl, env = process.env) {
  const modulePath = fileURLToPath(metaUrl).replace(/\\/g, '/')
  const match = /^(.*)\/profiles\/([^/]+)\/node_modules\//.exec(modulePath)
  const home = match ? match[1] : (env.DSH_HOME || join(homedir(), '.dsh'))
  const profile = match ? match[2] : (env.DSH_PROFILE || 'default')
  return join(home, 'storages', 'dsh-valley-gate', `${profile}.json`)
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value))
}

function messageOf(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

function cleanText(value, label, maxLength) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new InputError(`${label} 必须是非空字符串`, 'BAD_REQUEST')
  }
  if (value.length > maxLength) throw new InputError(`${label} 过长`, 'BAD_REQUEST')
  return value
}

function requireSessionId(value) {
  return cleanText(value, 'sessionId', 512).trim()
}

function asAttempts(value) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, MAX_ATTEMPTS_KEPT) : 0
}

export class ValleyGate {
  constructor(options = {}) {
    if (!options.dataFile) throw new Error('ValleyGate 需要 dataFile')
    if (typeof options.prompt !== 'function') throw new Error('ValleyGate 需要 prompt')
    this.dataFile = options.dataFile
    this.profile = options.profile || 'default'
    this.now = typeof options.now === 'function' ? options.now : Date.now
    this.prompt = options.prompt
    this.isBusy = typeof options.isBusy === 'function' ? options.isBusy : () => false
    this.logger = options.logger || console
    this.newId = typeof options.newId === 'function' ? options.newId : randomUUID
    this.onChange = typeof options.onChange === 'function' ? options.onChange : () => {}
    this.sessions = new Map()
    this.queue = []
    this.disposed = false
    this._timer = null
    this._timerTarget = null
    this._pumping = false
    this._pumpPromise = null
    this._retryAt = 0
    this._busyErrors = new Set()
    this._load()
  }

  _log(level, text) {
    try {
      const logger = this.logger
      const write = logger && typeof logger[level] === 'function' ? logger[level] : logger && logger.log
      if (typeof write === 'function') write.call(logger, `valley-gate: ${text}`)
    } catch { /* 日志不可用不影响排队 */ }
  }

  _load() {
    let parsed
    try {
      parsed = JSON.parse(readFileSync(this.dataFile, 'utf8'))
    } catch (error) {
      if (error && error.code === 'ENOENT') return
      this._log('warn', `读取队列文件失败，改用空队列（${this.dataFile}）：${messageOf(error)}`)
      return
    }
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) {
      this._log('warn', `队列文件版本不认识，忽略旧内容：${this.dataFile}`)
      return
    }
    try {
      if (parsed.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions)) {
        for (const [sessionId, value] of Object.entries(parsed.sessions)) {
          if (sessionId.length > 0 && value && typeof value === 'object') {
            this.sessions.set(sessionId, { enabled: value.enabled === true })
          }
        }
      }
      const seen = new Set()
      if (Array.isArray(parsed.queue)) {
        for (const raw of parsed.queue) {
          if (!raw || typeof raw !== 'object') continue
          const valid = typeof raw.id === 'string' && raw.id.length > 0
            && typeof raw.sessionId === 'string' && raw.sessionId.length > 0
            && typeof raw.text === 'string' && raw.text.trim().length > 0
            && typeof raw.requestId === 'string' && raw.requestId.length > 0
            && Number.isFinite(raw.dueAt)
            && ['pending', 'failed', 'sending'].includes(raw.status)
            && !seen.has(raw.id)
          if (!valid) continue
          seen.add(raw.id)
          this.queue.push({
            id: raw.id,
            sessionId: raw.sessionId,
            text: raw.text,
            requestId: raw.requestId,
            dueAt: raw.dueAt,
            createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : raw.dueAt,
            // 上次进程在投递途中退出：回到 pending，启动后重试。
            status: raw.status === 'failed' ? 'failed' : 'pending',
            force: raw.force === true,
            attempts: asAttempts(raw.attempts),
            lastError: typeof raw.lastError === 'string' ? raw.lastError : undefined,
          })
        }
      }
    } catch (error) {
      this.sessions.clear()
      this.queue.length = 0
      this._log('warn', `队列文件内容损坏，改用空队列：${messageOf(error)}`)
    }
  }

  _snapshotForDisk() {
    return {
      version: 1,
      profile: this.profile,
      sessions: Object.fromEntries(this.sessions),
      queue: this.queue,
    }
  }

  _persist() {
    const target = this.dataFile
    mkdirSync(dirname(target), { recursive: true })
    const text = `${JSON.stringify(this._snapshotForDisk(), null, 2)}\n`
    const temp = `${target}.${process.pid}.tmp`
    writeFileSync(temp, text, 'utf8')
    try {
      renameSync(temp, target)
    } catch (error) {
      // 某些 Windows 环境不允许 rename 覆盖已存在的文件；退回到覆盖写，避免留下临时文件。
      try { rmSync(temp, { force: true }) } catch { /* 清理临时文件尽力而为 */ }
      if (error && (error.code === 'EPERM' || error.code === 'EEXIST' || error.code === 'EACCES')) {
        writeFileSync(target, text, 'utf8')
      } else {
        throw error
      }
    }
  }

  _changed() {
    try { this.onChange() } catch { /* 通知失败不影响状态 */ }
  }

  _session(sessionId) {
    let state = this.sessions.get(sessionId)
    if (state === undefined) {
      state = { enabled: false }
      this.sessions.set(sessionId, state)
    }
    return state
  }

  // 读取 DSH 当前会话是否正在跑。拿不准时按“仍在运行”处理，宁可在本插件里多等一会儿，
  // 也不能把后面的消息抢跑到上一条任务前面。
  _isBusy(sessionId) {
    try {
      const busy = this.isBusy(sessionId) === true
      this._busyErrors.delete(sessionId)
      return busy
    } catch (error) {
      if (!this._busyErrors.has(sessionId)) {
        this._busyErrors.add(sessionId)
        this._log('warn', `读取会话 ${sessionId} 的运行状态失败，稍后重试：${messageOf(error)}`)
      }
      return true
    }
  }

  state(sessionId) {
    const now = this.now()
    const queue = cloneJson(this.queue
      .filter(item => item.sessionId === sessionId)
      .map(item => ({
        id: item.id,
        text: item.text,
        status: item.status,
        dueAt: item.dueAt,
        createdAt: item.createdAt,
        force: item.force,
        attempts: item.attempts,
        lastError: item.lastError || null,
      })))
    queue.sort((a, b) => a.createdAt - b.createdAt)
    return {
      enabled: this.sessions.get(sessionId)?.enabled === true,
      isPeak: isPeak(now),
      isValley: isValley(now),
      now,
      nextValleyAt: nextValleyStart(now),
      timeZone: ZONE,
      busy: this._isBusy(sessionId),
      queue,
    }
  }

  toggle(sessionId, enabled) {
    if (this.disposed) throw new InputError('插件已停止', 'DISPOSED', 503)
    const previous = this.sessions.get(sessionId)?.enabled === true
    const changed = previous !== enabled
    if (changed) {
      this._session(sessionId).enabled = enabled
      if (!enabled) {
        // 关掉开关：这个会话里等谷时的消息不再拖到下一谷时，马上执行，未完成的结果仍保留在队列里。
        const now = this.now()
        for (const item of this.queue) {
          if (item.sessionId === sessionId && item.status === 'pending') {
            item.force = true
            item.dueAt = now
          }
        }
      }
      try {
        this._persist()
        this._changed()
      } catch (error) {
        if (changed) this._session(sessionId).enabled = previous
        throw new InputError(`保存设置失败：${messageOf(error)}`, 'STORAGE_FAILED', 500)
      }
      this._arm()
      if (!enabled) {
        // 用户刚刚主动关掉开关，不应让这个会话继续等投递退避。
        this._retryAt = 0
        this._kickPump()
      }
    }
    return this.state(sessionId)
  }

  enqueue(input) {
    if (this.disposed) throw new InputError('插件已停止', 'DISPOSED', 503)
    const sessionId = requireSessionId(input && input.sessionId)
    const text = cleanText(input && input.text, 'text', 8 * 1024 * 1024)
    if (text.trim().length === 0) throw new InputError('不能发送空白消息', 'BAD_REQUEST')
    const clientKey = input.clientKey === undefined ? undefined : cleanText(input.clientKey, 'clientKey', 200)
    const now = this.now()
    if (!this._session(sessionId).enabled) return { ok: false, code: 'DISABLED' }
    if (clientKey !== undefined) {
      const duplicate = this.queue.find(item => item.sessionId === sessionId && item.clientKey === clientKey)
      if (duplicate) return { ok: true, duplicate: true, id: duplicate.id, dueAt: duplicate.dueAt, state: this.state(sessionId) }
    }
    const dueAt = nextValleyStart(now)
    const item = {
      id: this.newId(),
      sessionId,
      text,
      requestId: this.newId(),
      dueAt,
      createdAt: now,
      status: 'pending',
      force: false,
      attempts: 0,
    }
    if (clientKey !== undefined) item.clientKey = clientKey
    this.queue.push(item)
    try {
      this._persist()
    } catch (error) {
      this.queue.pop()
      throw new InputError(`保存队列失败：${messageOf(error)}`, 'STORAGE_FAILED', 500)
    }
    this._changed()
    this._arm()
    return { ok: true, duplicate: false, id: item.id, dueAt, state: this.state(sessionId) }
  }

  _locate(sessionId, id) {
    const index = this.queue.findIndex(item => item.sessionId === sessionId && item.id === id)
    if (index === -1) throw new InputError('这条消息已经不在队列里了', 'NOT_FOUND', 404)
    return { index, item: this.queue[index] }
  }

  _mutateItem(sessionId, id, mutation) {
    if (this.disposed) throw new InputError('插件已停止', 'DISPOSED', 503)
    const { item } = this._locate(sessionId, id)
    if (item.status === 'sending') throw new InputError('这条消息正在交给 DSH，请稍候', 'IN_FLIGHT', 409)
    const before = cloneJson(item)
    mutation(item)
    try {
      this._persist()
    } catch (error) {
      Object.keys(item).forEach(key => { delete item[key] })
      Object.assign(item, before)
      throw new InputError(`保存队列失败：${messageOf(error)}`, 'STORAGE_FAILED', 500)
    }
    this._changed()
    this._arm()
    this._kickPump()
    return this.state(sessionId)
  }

  cancel(sessionId, id) {
    if (this.disposed) throw new InputError('插件已停止', 'DISPOSED', 503)
    const { index, item } = this._locate(sessionId, id)
    if (item.status === 'sending') throw new InputError('这条消息正在交给 DSH，请稍候', 'IN_FLIGHT', 409)
    this.queue.splice(index, 1)
    try {
      this._persist()
    } catch (error) {
      this.queue.splice(index, 0, item)
      throw new InputError(`保存队列失败：${messageOf(error)}`, 'STORAGE_FAILED', 500)
    }
    this._changed()
    this._arm()
    return this.state(sessionId)
  }

  runNow(sessionId, id) {
    this._mutateItem(sessionId, id, (item) => {
      item.force = true
      item.dueAt = this.now()
      item.status = 'pending'
      item.lastError = undefined
    })
    // “立即执行/重试”是用户主动操作，享有优先级，不等待失败后的自动退避。
    this._retryAt = 0
    this._arm()
    this._kickPump()
    return this.state(sessionId)
  }

  // 测试和启动恢复用：把已经到期的工作叫醒。延时执行同样由 _arm 的定时器负责。
  _kickPump() {
    if (this.disposed) return
    if (this._pumping) return
    const now = this.now()
    const due = this.queue.some(item => item.status === 'pending' && item.dueAt <= now)
    if (due && now >= this._retryAt) {
      void this.pump()
    } else {
      this._arm()
    }
  }

  _arm() {
    if (this._timer !== null) {
      clearTimeout(this._timer)
      this._timer = null
      this._timerTarget = null
    }
    if (this.disposed) return
    const now = this.now()
    let target = Infinity
    let hasDue = false
    for (const item of this.queue) {
      if (item.status !== 'pending') continue
      if (item.dueAt <= now) {
        hasDue = true
      } else if (item.dueAt < target) {
        target = item.dueAt
      }
    }
    // 到了谷时但上一条任务还在跑：短暂轮询 DSH 的 Agent 状态，空闲后立刻发下一条。
    // 已到期的条目不把 target 拉回 now，否则会变成 0ms 定时器空转。
    if (hasDue) target = Math.min(target, now + BUSY_POLL_MS)
    if (!Number.isFinite(target)) return
    if (this._retryAt > target) target = this._retryAt
    if (target < now) target = now
    const delay = Math.min(Math.max(0, target - now), MAX_TIMER_MS)
    this._timerTarget = now + delay
    this._timer = setTimeout(() => {
      this._timer = null
      this._timerTarget = null
      void this.pump()
    }, delay)
    if (this._timer && typeof this._timer.unref === 'function') this._timer.unref()
  }

  kick() {
    this._arm()
    this._kickPump()
  }

  pump() {
    if (this.disposed) return Promise.resolve()
    if (this._pumping) return this._pumpPromise || Promise.resolve()
    this._pumping = true
    const run = this._pumpLoop()
      .catch(error => { this._log('error', `队列泵出错：${messageOf(error)}`) })
      .finally(() => {
        this._pumping = false
        this._pumpPromise = null
        this._arm()
      })
    this._pumpPromise = run
    return run
  }

  async _pumpLoop() {
    while (!this.disposed) {
      const now = this.now()
      if (now < this._retryAt) break
      let item
      for (const entry of this.queue) {
        if (entry.status !== 'pending' || entry.dueAt > now) continue
        // 峰时错过的普通消息先顺延；即使会话正忙，也要把过期时间更新掉。
        if (!entry.force && !isValley(now)) {
          item = entry
          break
        }
        // 同一会话严格按队列顺序：上一条（或用户自己发起的一轮）还没结束就继续等，
        // 不把后面的消息提前交给 DSH 的原生 inbox。
        if (!this._isBusy(entry.sessionId)) {
          item = entry
          break
        }
      }
      if (item === undefined) break
      if (!item.force && !isValley(now)) {
        // 电脑在谷时睡眠/关机错过了执行时间：现在又回到峰时，就顺延到下一个谷时。
        item.dueAt = nextValleyStart(now)
        try { this._persist() } catch (error) {
          item.dueAt = now
          this._log('warn', `顺延到下一谷时后写盘失败：${messageOf(error)}`)
          this._retryAt = now + RETRY_DELAY_MS
          break
        }
        this._changed()
        continue
      }

      item.status = 'sending'
      item.attempts = asAttempts(item.attempts + 1)
      item.lastError = undefined
      try {
        this._persist()
      } catch (error) {
        item.status = 'pending'
        this._log('warn', `投递前写盘失败：${messageOf(error)}`)
        this._retryAt = now + RETRY_DELAY_MS
        this._changed()
        break
      }
      this._changed()

      let failure
      try {
        const result = await this.prompt({
          requestId: item.requestId,
          sessionId: item.sessionId,
          content: [{ type: 'text', text: item.text }],
          mode: 'queue',
          clientTimeZone: ZONE,
        }, AbortSignal.timeout(DELIVERY_TIMEOUT_MS))
        if (!result || result.accepted !== true) throw new Error('会话没有确认接收这条消息')
      } catch (error) {
        failure = error
      }

      if (failure === undefined) {
        const index = this.queue.indexOf(item)
        if (index !== -1) this.queue.splice(index, 1)
        try {
          this._persist()
        } catch (error) {
          // DSH 已经收下了，绝不能重发；写盘失败只记日志，下一次写盘会把这条已执行项清掉。
          this._log('warn', `消息已投递但记录已执行状态时写盘失败：${messageOf(error)}`)
        }
        this._changed()
        continue
      }

      item.status = 'failed'
      item.lastError = messageOf(failure)
      this._retryAt = this.now() + RETRY_DELAY_MS
      try { this._persist() } catch (error) {
        this._log('warn', `记录投递失败时写盘失败：${messageOf(error)}`)
      }
      this._log('warn', `向会话 ${item.sessionId} 投递失败（第 ${item.attempts} 次）：${item.lastError}`)
      this._changed()
      break
    }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this._timer !== null) {
      clearTimeout(this._timer)
      this._timer = null
      this._timerTarget = null
    }
  }
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(payload))
}

async function readJsonBody(req) {
  const contentType = String((req.headers && req.headers['content-type']) || '').toLowerCase()
  if (!contentType.startsWith('application/json')) {
    throw new InputError('请求必须使用 application/json', 'UNSUPPORTED_MEDIA_TYPE', 415)
  }
  let total = 0
  const chunks = []
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    total += buffer.length
    if (total > MAX_BODY_BYTES) throw new InputError('请求内容过大', 'PAYLOAD_TOO_LARGE', 413)
    chunks.push(buffer)
  }
  let parsed
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  } catch {
    throw new InputError('请求内容不是合法 JSON', 'BAD_JSON', 400)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InputError('请求内容必须是 JSON 对象', 'BAD_REQUEST', 400)
  }
  return parsed
}

/**
 * 创建独立于 HTTP 服务器的 API 处理函数，便于单元测试。
 * 传入的 gate.state 始终带当前会话的队列；写接口永远回最新状态，网页可以一次刷新。
 */
export function createHttpHandler(gate) {
  return async function handle(req, res) {
    const method = String(req.method || 'GET').toUpperCase()
    let url
    try {
      url = new URL(req.url || '/', 'http://valley-gate.invalid')
    } catch {
      return sendJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: '请求地址不合法' })
    }
    // webServer.register 的 exact 路由把完整路径交给处理器；单元测试也可能
    // 直接传去掉前缀后的路径。两种都接受，避免正常请求落到 404。
    const pathname = url.pathname
    const path = pathname === API_PREFIX
      ? '/'
      : pathname.startsWith(`${API_PREFIX}/`)
        ? pathname.slice(API_PREFIX.length)
        : pathname
    try {
      if (method === 'GET' && path === '/health') {
        return sendJson(res, 200, { ok: true, name, version: VERSION, timeZone: ZONE })
      }
      if (path === '/state') {
        if (method !== 'GET') throw new InputError('这里只接受 GET', 'METHOD_NOT_ALLOWED', 405)
        const sessionId = requireSessionId(url.searchParams.get('sessionId'))
        return sendJson(res, 200, { ok: true, ...gate.state(sessionId) })
      }
      if (path === '/toggle') {
        if (method !== 'POST') throw new InputError('这里只接受 POST', 'METHOD_NOT_ALLOWED', 405)
        const body = await readJsonBody(req)
        if (typeof body.enabled !== 'boolean') throw new InputError('enabled 必须是 true 或 false', 'BAD_REQUEST')
        const sessionId = requireSessionId(body.sessionId)
        return sendJson(res, 200, { ok: true, ...gate.toggle(sessionId, body.enabled) })
      }
      if (path === '/enqueue') {
        if (method !== 'POST') throw new InputError('这里只接受 POST', 'METHOD_NOT_ALLOWED', 405)
        const body = await readJsonBody(req)
        const sessionId = requireSessionId(body.sessionId)
        const result = gate.enqueue(body)
        if (result.ok === false) return sendJson(res, 200, result)
        return sendJson(res, 200, {
          ok: true,
          duplicate: result.duplicate === true,
          id: result.id,
          dueAt: result.dueAt,
          state: result.state,
        })
      }
      if (path === '/cancel' || path === '/run-now') {
        if (method !== 'POST') throw new InputError('这里只接受 POST', 'METHOD_NOT_ALLOWED', 405)
        const body = await readJsonBody(req)
        const sessionId = requireSessionId(body.sessionId)
        const id = cleanText(body.id, 'id', 200)
        const state = path === '/cancel' ? gate.cancel(sessionId, id) : gate.runNow(sessionId, id)
        return sendJson(res, 200, { ok: true, ...state })
      }
      return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: '接口不存在' })
    } catch (error) {
      const status = error instanceof InputError ? error.status : 500
      const code = error instanceof InputError ? error.code : 'INTERNAL'
      if (status >= 500) gate._log('warn', `接口 ${path} 出错：${messageOf(error)}`)
      return sendJson(res, status, {
        ok: false,
        code,
        error: status >= 500 && !(error instanceof InputError) ? `谷时排队服务内部错误：${messageOf(error)}` : messageOf(error),
      })
    }
  }
}

function controllerOf(ctx) {
  const controller = ctx.sessionController
    || (typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined)
  if (!controller || typeof controller.prompt !== 'function') {
    throw new Error('sessionController.prompt 不可用，无法在谷时投递消息')
  }
  return controller
}

function agentsOf(ctx) {
  const agents = ctx.agents || (typeof ctx.get === 'function' ? ctx.get('agents') : undefined)
  if (!agents || typeof agents.get !== 'function') {
    throw new Error('agents.get 不可用，无法确认上一条任务是否已经结束')
  }
  return agents
}

export function apply(ctx) {
  const dataFile = resolveStorageFile(import.meta.url, process.env)
  const profile = /([^/]+)\.json$/.exec(dataFile.replace(/\\/g, '/'))?.[1] || 'default'
  const version = VERSION
  const gate = new ValleyGate({
    dataFile,
    profile,
    logger: ctx.logger || console,
    prompt: (request, signal) => controllerOf(ctx).prompt(request, signal),
    isBusy: (sessionId) => {
      const agent = agentsOf(ctx).get(sessionId)
      return agent !== undefined && agent.status === 'running'
    },
  })
  const handler = createHttpHandler(gate)
  const route = (endpoint) => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: API_PREFIX + endpoint,
      handler,
    })
    ctx.effect(() => () => {
      if (typeof dispose === 'function') dispose()
      else if (dispose && typeof dispose.dispose === 'function') dispose.dispose()
    })
  }
  for (const endpoint of ['/health', '/state', '/toggle', '/enqueue', '/cancel', '/run-now']) route(endpoint)
  ctx.effect(() => () => gate.dispose())
  gate.kick()
  try { ctx.logger.info(`valley-gate v${version}: 已加载，队列 ${dataFile}`) } catch { /* 日志失败不影响加载 */ }
}
