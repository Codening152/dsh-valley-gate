// DSH 谷时排队 · 网页半边
//
// 不依赖构建工具：由 window.__ModuleLoader__.load 直接装载。
// 1. 包一层 conversation.sendSession，把纯文本消息交给宿主排队。
// 2. 在输入栏右侧加一个“谷时”开关，并在输入框上方显示待执行/失败队列。
window.__ModuleLoader__.load({
  id: 'dsh-valley-gate',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const h = React.createElement
    const useState = React.useState
    const useEffect = React.useEffect
    const inject = ['slots', 'conversation']

    const API = '/dsh-valley-gate/api'
    const CHANGE_EVENT = 'dsh-valley-gate:changed'
    const POLL_MS = 4000

    function errorMessage(error) {
      return error instanceof Error ? error.message : String(error)
    }

    function makeKey() {
      try {
        if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') {
          return crypto.randomUUID()
        }
      } catch { /* 非安全上下文没有 randomUUID 时退回下面的生成方式 */ }
      return `vg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    }

    function announce() {
      try {
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
          window.dispatchEvent(new Event(CHANGE_EVENT))
        }
      } catch { /* 界面通知失败不影响已经成功排队的消息 */ }
    }

    async function requestJson(method, endpoint, body, signal) {
      let res
      let text
      try {
        const init = { method, cache: 'no-store' }
        if (body !== undefined) {
          init.headers = { 'content-type': 'application/json' }
          init.body = JSON.stringify(body)
        }
        if (signal !== undefined) init.signal = signal
        res = await fetch(API + endpoint, init)
        text = await res.text()
      } catch (error) {
        if (signal && signal.aborted === true) throw error
        throw new Error('无法连接谷时排队服务，请确认 DSH 插件宿主已加载')
      }
      let data
      try {
        data = JSON.parse(text)
      } catch {
        throw new Error(`谷时排队服务返回了异常响应（HTTP ${res.status}）`)
      }
      if (!data || typeof data !== 'object') throw new Error('谷时排队服务返回了空响应')
      return data
    }

    function getState(sessionId) {
      return requestJson('GET', `/state?sessionId=${encodeURIComponent(sessionId)}`)
    }

    function formatClock(ms) {
      try {
        return new Intl.DateTimeFormat('zh-CN', {
          timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
        }).format(new Date(ms))
      } catch {
        return ''
      }
    }

    function formatDue(ms, now) {
      try {
        const options = {
          timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
        }
        const partsOf = (value) => Object.fromEntries(
          new Intl.DateTimeFormat('zh-CN', options).formatToParts(new Date(value))
            .filter(part => part.type !== 'literal')
            .map(part => [part.type, part.value]),
        )
        const target = partsOf(ms)
        const base = partsOf(now)
        const clock = `${target.hour}:${target.minute}`
        if (target.month === base.month && target.day === base.day && target.year === base.year) return clock
        return `${target.month}-${target.day} ${clock}`
      } catch {
        return new Date(ms).toLocaleString()
      }
    }

    function preview(text) {
      const flat = String(text).replace(/\s+/g, ' ').trim()
      return flat.length > 90 ? `${flat.slice(0, 90)}…` : flat
    }

    function useGateState(sessionId) {
      const [state, setState] = useState(null)
      const [error, setError] = useState('')
      useEffect(() => {
        let alive = true
        setState(null)
        setError('')
        if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined

        async function refresh() {
          try {
            const data = await getState(sessionId)
            if (!alive) return
            if (data.ok) {
              setState(data)
              setError('')
            } else {
              setError(data.error || '读取谷时状态失败')
            }
          } catch (fetchError) {
            if (alive) setError(errorMessage(fetchError))
          }
        }

        void refresh()
        const timer = setInterval(() => {
          if (typeof document === 'undefined' || !document.hidden) void refresh()
        }, POLL_MS)
        const refreshOnEvent = () => { void refresh() }
        const refreshOnVisible = () => {
          if (typeof document === 'undefined' || !document.hidden) void refresh()
        }
        window.addEventListener(CHANGE_EVENT, refreshOnEvent)
        window.addEventListener('focus', refreshOnEvent)
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', refreshOnVisible)
        return () => {
          alive = false
          clearInterval(timer)
          window.removeEventListener(CHANGE_EVENT, refreshOnEvent)
          window.removeEventListener('focus', refreshOnEvent)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', refreshOnVisible)
        }
      }, [sessionId])
      return { state, setState, error, setError }
    }

    const baseButtonStyle = {
      height: 26,
      padding: '0 9px',
      display: 'inline-flex',
      alignItems: 'center',
      gap: 5,
      border: '1px solid transparent',
      borderRadius: 999,
      fontSize: 12,
      fontWeight: 500,
      lineHeight: 1,
      fontFamily: 'inherit',
      whiteSpace: 'nowrap',
      userSelect: 'none',
      flexShrink: 0,
      boxSizing: 'border-box',
      transition: 'background 120ms ease, border-color 120ms ease, opacity 120ms ease',
    }

    function ToggleButton({ sessionId }) {
      const gate = useGateState(sessionId)
      const [busy, setBusy] = useState(false)
      const state = gate.state
      const active = Boolean(state && state.enabled)
      let label = '谷时'
      let title = '谷时排队：正在读取状态…'
      if (state) {
        if (!active) {
          title = '谷时排队：未开启，发送的消息会立即执行（点击开启）'
        } else if (state.isPeak) {
          const clock = formatClock(state.nextValleyAt)
          label = clock ? `谷时 ${clock}` : '谷时'
          title = `谷时排队：已开启。现在是峰时，发送的消息会进入谷时队列，等到 ${clock || '下一个谷时'} 后按发送顺序逐条执行（点击关闭，已排队的消息也会立即执行）`
        } else {
          label = '谷时 ✓'
          title = '谷时排队：已开启。现在是谷时，发送的消息会按顺序逐条执行；上一条未完成时自动在队列等待（点击关闭，已排队的消息也会立即执行）'
        }
      }
      if (busy) title = '正在保存谷时开关…'
      const shownError = gate.error || ''
      if (shownError) title = `${title} · ${shownError}`

      async function toggle() {
        if (busy || !state || !sessionId) return
        const next = !state.enabled
        setBusy(true)
        gate.setError('')
        try {
          const data = await requestJson('POST', '/toggle', { sessionId, enabled: next })
          if (data.ok) {
            gate.setState(data)
            announce()
          } else {
            gate.setError(data.error || '保存谷时开关失败')
          }
        } catch (toggleError) {
          gate.setError(errorMessage(toggleError))
        } finally {
          setBusy(false)
        }
      }

      const style = Object.assign({}, baseButtonStyle, active ? {
        color: 'var(--dsw-alias-label-primary, inherit)',
        background: 'rgba(34, 197, 94, 0.13)',
        borderColor: 'rgba(34, 197, 94, 0.55)',
      } : {
        color: 'var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary, inherit))',
        background: 'transparent',
        borderColor: 'var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.3))',
      }, busy ? { opacity: 0.65, cursor: 'wait' } : null)
      if (!state || !sessionId) style.opacity = 0.55

      return h('button', {
        type: 'button',
        className: 'dsh-valley-gate-toggle',
        'data-valley-gate': 'toggle',
        'aria-pressed': active,
        'aria-label': title,
        'aria-busy': busy || undefined,
        title,
        disabled: busy || !state || !sessionId,
        onClick: toggle,
        onMouseDown: (event) => { event.preventDefault() },
        style,
      },
      h('span', {
        'aria-hidden': true,
        style: {
          width: 6, height: 6, borderRadius: '50%', flexShrink: 0,
          background: active ? '#22c55e' : 'currentColor',
          opacity: active ? 1 : 0.45,
        },
      }),
      h('span', null, label),
      shownError ? h('span', { 'aria-hidden': true, style: { color: '#ef4444', fontWeight: 700 } }, '!') : null)
    }

    const dockStyles = {
      root: {
        margin: '0 0 8px',
        border: '1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.24))',
        borderRadius: 12,
        background: 'var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1, transparent))',
        color: 'var(--dsw-alias-label-primary, inherit)',
        overflow: 'hidden',
        fontSize: 12,
      },
      header: {
        display: 'flex', alignItems: 'center', gap: 8,
        padding: '7px 10px',
        borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.18))',
      },
      title: { fontWeight: 600 },
      hint: {
        marginLeft: 'auto',
        color: 'var(--dsw-alias-label-tertiary, rgba(127, 127, 127, 0.9))',
        fontSize: 11,
      },
      list: { listStyle: 'none', margin: 0, padding: '2px 10px', maxHeight: 180, overflowY: 'auto' },
      row: { display: 'flex', alignItems: 'center', gap: 10, padding: '7px 0' },
      content: { minWidth: 0, flex: 1 },
      preview: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', lineHeight: '18px' },
      meta: {
        color: 'var(--dsw-alias-label-tertiary, rgba(127, 127, 127, 0.9))',
        fontSize: 11, lineHeight: '17px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      },
      actions: { display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0 },
      action: {
        border: '1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.3))',
        borderRadius: 6, background: 'transparent',
        color: 'var(--dsw-alias-label-primary, inherit)',
        padding: '1px 7px', fontSize: 11, lineHeight: '18px',
        fontFamily: 'inherit', whiteSpace: 'nowrap', cursor: 'pointer',
      },
      footer: {
        padding: '0 10px 7px',
        color: '#ef4444',
        fontSize: 11,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      },
    }

    function dockMeta(item, state) {
      if (item.status === 'sending') return '正在交给 DSH…'
      if (item.status === 'failed') return `投递失败：${item.lastError || '未知错误'}`
      if (item.force) return state.busy ? '等待上一条完成，随后立即执行…' : '即将立即执行…'
      if (state.isValley) return state.busy ? '等待上一条完成，随后自动执行…' : '谷时已到，即将执行…'
      return `等待谷时 ${formatDue(item.dueAt, state.now)}`
    }

    function PendingDock({ sessionId }) {
      const gate = useGateState(sessionId)
      const [busyKey, setBusyKey] = useState('')
      const [actionError, setActionError] = useState('')
      const state = gate.state
      const queue = state && Array.isArray(state.queue) ? state.queue : []

      async function act(item, endpoint) {
        if (busyKey) return
        setBusyKey(`${item.id}:${endpoint}`)
        setActionError('')
        try {
          const data = await requestJson('POST', endpoint, { sessionId, id: item.id })
          if (data.ok) {
            const nextState = data.state && data.state.ok ? data.state : data
            if (nextState && nextState.ok) gate.setState(nextState)
            announce()
          } else {
            setActionError(data.error || '操作失败')
            if (data.code === 'NOT_FOUND' || data.code === 'IN_FLIGHT') announce()
          }
        } catch (actionFailure) {
          setActionError(errorMessage(actionFailure))
        } finally {
          setBusyKey('')
        }
      }

      if (!state || queue.length === 0) return null
      const pending = queue.filter(item => item.status === 'pending' || item.status === 'sending').length
      const failed = queue.filter(item => item.status === 'failed').length
      const hintParts = []
      if (pending > 0) hintParts.push(`${pending} 条等待执行`)
      if (failed > 0) hintParts.push(`${failed} 条失败`)

      const rows = queue.map((item, index) => {
        const busy = busyKey !== '' && busyKey.startsWith(`${item.id}:`)
        const metaText = dockMeta(item, state)
        const metaColor = item.status === 'failed' ? '#ef4444' : undefined
        const failedItem = item.status === 'failed'
        const rowStyle = Object.assign({}, dockStyles.row, index > 0 ? {
          borderTop: '1px solid var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.16))',
        } : null)
        return h('li', { key: item.id, style: rowStyle },
          h('div', { style: dockStyles.content },
            h('div', { style: dockStyles.preview, title: preview(item.text) }, preview(item.text)),
            h('div', { style: Object.assign({}, dockStyles.meta, metaColor ? { color: metaColor } : null), title: metaText }, metaText)),
          h('div', { style: dockStyles.actions },
            item.status === 'sending' ? null : h('button', {
              type: 'button',
              style: Object.assign({}, dockStyles.action, busy ? { opacity: 0.55, cursor: 'wait' } : null),
              disabled: busy || busyKey !== '',
              onClick: () => { void act(item, '/run-now') },
            }, failedItem ? '重试' : '立即执行'),
            item.status === 'sending' ? null : h('button', {
              type: 'button',
              style: Object.assign({}, dockStyles.action, busy ? { opacity: 0.55, cursor: 'wait' } : null),
              disabled: busy || busyKey !== '',
              onClick: () => { void act(item, '/cancel') },
            }, failedItem ? '删除' : '取消')))
      })

      return h('section', {
        className: 'dsh-valley-gate-dock',
        'data-valley-gate': 'dock',
        'aria-label': '谷时队列',
        style: dockStyles.root,
      },
      h('div', { style: dockStyles.header },
        h('span', { style: dockStyles.title }, '谷时队列'),
        h('span', { style: dockStyles.hint }, hintParts.join(' · '))),
      h('ul', { style: dockStyles.list }, rows),
      (actionError || gate.error) ? h('div', { style: dockStyles.footer, role: 'status', title: actionError || gate.error }, actionError || gate.error) : null)
    }

    /**
     * 在 conversation 服务实例上包一层 sendSession。附件、空文本续跑与已取消的信号
     * 一律交还原方法；纯文本先询问宿主，只有确认已排队才返回 success。
     */
    function installSendInterceptor(ctx) {
      const conversation = (typeof ctx.get === 'function' ? ctx.get('conversation') : undefined)
        || (ctx && ctx.conversation)
      const noop = () => {}
      if (!conversation || typeof conversation.sendSession !== 'function') return noop
      const original = conversation.sendSession
      let ownDescriptor
      try { ownDescriptor = Object.getOwnPropertyDescriptor(conversation, 'sendSession') } catch { return noop }
      let active = true

      const wrapped = async function sendSessionThroughValleyGate(session, text, attachmentIds, mode, signal, accept) {
        if (!active
          || !session || typeof session.sessionId !== 'string' || session.sessionId.length === 0
          || typeof text !== 'string' || text.trim().length === 0
          || !Array.isArray(attachmentIds) || attachmentIds.length !== 0
          || (signal && signal.aborted === true)) {
          return original.apply(this, arguments)
        }
        let data
        try {
          data = await requestJson('POST', '/enqueue', {
            sessionId: session.sessionId,
            text,
            mode,
            clientKey: makeKey(),
          }, signal)
        } catch (error) {
          if (signal && signal.aborted === true) throw error
          throw new Error(`谷时排队失败：${errorMessage(error)}`)
        }
        if (data && data.ok === true) {
          announce()
          return { kind: 'success' }
        }
        if (data && (data.code === 'DISABLED' || data.code === 'VALLEY_NOW')) {
          return original.apply(this, arguments)
        }
        throw new Error(`谷时排队失败：${(data && data.error) || '宿主没有接受这次排队'}`)
      }

      try {
        if (ownDescriptor && ownDescriptor.writable === false) return noop
        Object.defineProperty(conversation, 'sendSession', {
          value: wrapped,
          writable: true,
          configurable: true,
          enumerable: ownDescriptor ? ownDescriptor.enumerable === true : false,
        })
      } catch {
        return noop
      }

      const cleanup = () => {
        if (!active) return
        active = false
        if (conversation.sendSession !== wrapped) return
        try {
          if (ownDescriptor) Object.defineProperty(conversation, 'sendSession', ownDescriptor)
          else delete conversation.sendSession
        } catch { /* 卸载时尽力恢复原方法 */ }
      }
      cleanup.installed = true
      return cleanup
    }

    function apply(ctx) {
      const slots = typeof ctx.get === 'function' ? ctx.get('slots') : ctx.slots
      if (!slots) return
      const cleanup = installSendInterceptor(ctx)
      if (!cleanup.installed) {
        console.warn('[valley-gate] conversation.sendSession 不可用，已跳过界面注册')
        return
      }
      if (typeof ctx.effect === 'function') ctx.effect(() => cleanup)
      slots.inject('conversation.input.right', () => slots.register({
        name: 'conversation.input.right',
        id: 'valley-gate',
        order: 50,
      }, ToggleButton))
      slots.inject('conversation.input.dock', () => slots.register({
        name: 'conversation.input.dock',
        id: 'valley-gate',
        order: 15,
      }, PendingDock))
    }

    exports.apply = apply
    exports.inject = inject
    exports.__internals = {
      requestJson,
      installSendInterceptor,
      ToggleButton,
      PendingDock,
      dockMeta,
      useGateState,
      formatDue,
      formatClock,
      preview,
      makeKey,
      CHANGE_EVENT,
      API,
    }
    return module.exports
  },
})
