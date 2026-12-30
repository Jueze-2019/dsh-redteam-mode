/**
 * redteam-ui 剩余 Medium/Low 问题回归测试（零依赖，纯 Node）
 *
 * 跑法：node packages/redteam-ui/test/remaining-ui.test.mjs
 *
 * 覆盖：
 *   · F2  markShell / markTunnel 返回 {ok:false} 时必须提示错误，不能"点了没反应"；
 *   · F4  「当前测试」在途请求遇到刷新/切靶标时的 inflight 竞态（修复前会永久停摆）；
 *   · F5  「态势」分区二级页签与 aria-selected 落在可见元素上；
 *   · F6  「凭据与文件」未读红点（digest.artifacts，旧 store 回退 attackfiles）；
 *   · F7  客户端 agentsStatus 带当前 session；全局数字单独展示；
 *   · F8  漏洞详情按 shot_count 展示截图数；旧 host 不下发时不谎报 0 张；
 *   · F9  技能详情显示 issues 的"原因 + 修复方法"（含旧 host 回退）；
 *   · F10 更新弹窗警示 bundleRegistered=failed、轮询重连而非固定 6 秒刷新；
 *   · F11 api() 的 401/非 JSON/非 2xx 可读报错；pocUse / updateVuln / ArtifactsTab /
 *         domains / web / asset 详情失败不静默；
 *   · F12 更新确认弹窗 role=dialog / aria-modal / 标题关联 / 焦点圈定 / Esc 关闭；
 *   · PR-02 ROLE_LABEL 补 internal-recon，速览从共享常量渲染；
 *   · PR-04 客户端文案不再引用已删除的 redteam_chain_add。
 *
 * ⚠️ 所有 fetch 都是本文件内的替身：不发真实请求，也**不会**触发真实更新/重启；
 *    F10 的 updateApply 只走 mock，验证的是客户端收到响应后的行为。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const clientPath = join(here, '..', 'lib', 'client.js')

let pass = 0
let fail = 0
const ok = (cond, msg) => { if (cond) { pass += 1; console.log('  ✓ ' + msg) } else { fail += 1; console.log('  ✗ ' + msg) } }

/* ══════════════════════════════════════════════════════════════════════════
   ① React 替身（函数组件 + hooks；支持卸载/依赖变更 cleanup，与真 React 语义一致）
   ══════════════════════════════════════════════════════════════════════════ */
let current = null
let hostSink = []
let renderedNow = new Set()
let focusablesForRefs = []
let documentStub = null
let docListeners = new Map()
let winListeners = new Map()

const instances = new Map()

const sameDeps = (a, b) => a !== undefined && b !== undefined && a.length === b.length && a.every((x, i) => x === b[i])

const React = {
  createElement: (type, props, ...children) => {
    const flat = []
    const push = (c) => {
      if (Array.isArray(c)) { c.forEach(push); return }
      if (c === null || c === undefined || c === false || c === true) return
      flat.push(c)
    }
    push(children)
    const merged = Object.assign({}, props)
    if (flat.length > 0) merged.children = flat.length === 1 ? flat[0] : flat
    return { __el: true, type, props: merged || {} }
  },
  useState: (initial) => {
    const inst = current
    const i = inst.hookIndex++
    if (!(i in inst.hooks)) inst.hooks[i] = typeof initial === 'function' ? initial() : initial
    const set = (v) => {
      const next = typeof v === 'function' ? v(inst.hooks[i]) : v
      if (next !== inst.hooks[i]) inst.hooks[i] = next
    }
    return [inst.hooks[i], set]
  },
  useReducer: (reducer, initial) => {
    const inst = current
    const i = inst.hookIndex++
    if (!(i in inst.hooks)) inst.hooks[i] = initial
    const dispatch = (action) => { inst.hooks[i] = reducer(inst.hooks[i], action) }
    return [inst.hooks[i], dispatch]
  },
  useRef: (initial) => {
    const inst = current
    const i = inst.hookIndex++
    if (!(i in inst.hooks)) inst.hooks[i] = { current: initial }
    return inst.hooks[i]
  },
  useEffect: (fn, deps) => {
    const inst = current
    const i = inst.hookIndex++
    const prev = inst.hooks[i]
    const changed = prev === undefined || deps === undefined || !sameDeps(prev.deps, deps)
    if (!changed) return
    inst.effects.push({
      hookIndex: i, fn, deps,
      prevCleanup: prev && prev.__effect && typeof prev.cleanup === 'function' ? prev.cleanup : null,
    })
  },
  useCallback: (fn, deps) => {
    const inst = current
    const i = inst.hookIndex++
    const prev = inst.hooks[i]
    if (prev === undefined || !sameDeps(prev.deps, deps)) inst.hooks[i] = { fn, deps }
    return inst.hooks[i].fn
  },
  useMemo: (fn, deps) => {
    const inst = current
    const i = inst.hookIndex++
    const prev = inst.hooks[i]
    if (prev === undefined || !sameDeps(prev.deps, deps)) inst.hooks[i] = { value: fn(), deps }
    return inst.hooks[i].value
  },
  Component: class Component {
    constructor(props) { this.props = props || {}; this.state = {} }
    setState(patch) { this.state = Object.assign({}, this.state, typeof patch === 'function' ? patch(this.state) : patch) }
    render() { return null }
  },
  Fragment: 'Fragment',
}

function runEffects(inst) {
  for (const eff of inst.effects) {
    if (eff.prevCleanup) eff.prevCleanup()
    const slot = { __effect: true, deps: eff.deps, cleanup: undefined }
    inst.hooks[eff.hookIndex] = slot
    const cleanup = eff.fn()
    if (typeof cleanup === 'function') slot.cleanup = cleanup
  }
  inst.effects = []
}

function unmountInstance(inst) {
  for (const slot of inst.hooks) {
    if (slot && slot.__effect && typeof slot.cleanup === 'function') {
      try { slot.cleanup() } catch (e) { /* 卸载清理失败不阻断其它清理 */ }
    }
  }
}

function makeFakeDom() {
  const dom = {
    focus() { documentStub.activeElement = dom },
    querySelectorAll() { return focusablesForRefs.slice() },
    contains(el) { return el === dom || focusablesForRefs.indexOf(el) !== -1 },
  }
  return dom
}

function renderTree(el, texts) {
  if (el === null || el === undefined || el === false || el === true) return
  if (typeof el === 'string' || typeof el === 'number') { texts.push(String(el)); return }
  if (Array.isArray(el)) { el.forEach((x) => renderTree(x, texts)); return }
  if (!el.__el) return
  const { type, props } = el
  if (typeof type === 'string') {
    const host = { tag: type, props, handlers: {} }
    for (const k of Object.keys(props || {})) if (k.startsWith('on') && typeof props[k] === 'function') host.handlers[k] = props[k]
    /* 支持 ref：弹窗焦点圈定需要拿到 box（querySelectorAll/contains/focus） */
    if (props && props.ref && typeof props.ref === 'object' && 'current' in props.ref) props.ref.current = makeFakeDom()
    hostSink.push(host)
    if (props && props.children !== undefined) renderTree(props.children, texts)
    return
  }
  if (type === 'Fragment') { renderTree(props.children, texts); return }
  if (typeof type === 'function') {
    if (/^class\s/.test(String(type).slice(0, 6))) {
      const inst = new type(props)
      renderTree(inst.render(), texts)
      return
    }
    const key = type.__rtKey !== undefined ? type.__rtKey : type
    let inst = instances.get(key)
    if (inst === undefined) {
      inst = { key, hooks: [], hookIndex: 0, effects: [] }
      instances.set(key, inst)
    }
    inst.hookIndex = 0
    inst.effects = []
    renderedNow.add(inst)
    const prev = current
    current = inst
    let out
    try { out = type(props) } finally { current = prev }
    renderTree(out, texts)
    return
  }
}

/* ══════════════════════════════════════════════════════════════════════════
   ② 浏览器 / 定时器 / fetch 替身
   ══════════════════════════════════════════════════════════════════════════ */
const ls = new Map()
let reloadCalls = 0
const docListenersList = docListeners
const winListenersList = winListeners

const windowIntervals = new Map()
let windowIntervalId = 0
const windowTimeouts = new Map()
let windowTimeoutId = 0
const globalIntervals = new Map()
let globalIntervalId = 0

const makeEl = (tag) => ({
  tagName: tag, textContent: '', value: '', style: {}, attributes: {},
  setAttribute(k, v) { this.attributes[k] = v },
  append() {}, remove() {}, select() {}, focus() {}, click() {},
  addEventListener() {}, removeEventListener() {},
})

documentStub = {
  head: { append() {} },
  body: { appendChild() {}, removeChild() {} },
  createElement: (tag) => makeEl(tag),
  execCommand: () => true,
  activeElement: null,
  addEventListener: (type, fn) => {
    if (!docListenersList.has(type)) docListenersList.set(type, new Set())
    docListenersList.get(type).add(fn)
  },
  removeEventListener: (type, fn) => {
    const set = docListenersList.get(type)
    if (set) set.delete(fn)
  },
}

const windowStub = {
  __ModuleLoader__: { load: (def) => { windowStub.__def = def } },
  location: { hash: '', href: 'http://127.0.0.1:3080/', reload: () => { reloadCalls += 1 } },
  history: { replaceState() {} },
  devicePixelRatio: 1,
  addEventListener: (type, fn) => {
    if (!winListenersList.has(type)) winListenersList.set(type, new Set())
    winListenersList.get(type).add(fn)
  },
  removeEventListener: (type, fn) => {
    const set = winListenersList.get(type)
    if (set) set.delete(fn)
  },
  dispatchEvent() {},
  open: () => null,
  close() {},
  setInterval: (fn, ms) => { const id = ++windowIntervalId; windowIntervals.set(id, { fn, ms }); return id },
  clearInterval: (id) => { windowIntervals.delete(id) },
  setTimeout: (fn, ms) => { const id = ++windowTimeoutId; windowTimeouts.set(id, { fn, ms }); return id },
  clearTimeout: (id) => { windowTimeouts.delete(id) },
  requestAnimationFrame: () => 0,
  cancelAnimationFrame: () => {},
  localStorage: {
    getItem: (k) => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => ls.set(k, String(v)),
    removeItem: (k) => ls.delete(k),
  },
}

const fetchCalls = []
let customHandler = null
let responses = {}
const wire = (value, opts = {}) => {
  const status = opts.status === undefined ? 200 : opts.status
  const text = opts.text !== undefined
    ? String(opts.text)
    : (value === undefined ? JSON.stringify({ ok: true }) : JSON.stringify(value))
  return {
    ok: opts.ok === undefined ? (status >= 200 && status < 300) : opts.ok,
    status,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? (opts.contentType || 'application/json') : null) },
    text: () => Promise.resolve(text),
    json: () => Promise.resolve(JSON.parse(text)),
  }
}
const defaultWire = (body) => {
  const value = responses[body.op]
  return wire(typeof value === 'function' ? value(body) : value)
}
const fetchStub = (url, init) => {
  const body = JSON.parse(init.body)
  fetchCalls.push(body)
  let out
  try {
    out = customHandler ? customHandler(body) : defaultWire(body)
  } catch (e) { return Promise.reject(e) }
  if (out && typeof out.then === 'function') return out
  return Promise.resolve(out)
}

/* ══════════════════════════════════════════════════════════════════════════
   ③ 加载 client.js
   ══════════════════════════════════════════════════════════════════════════ */
const source = readFileSync(clientPath, 'utf8')
const fn = new Function('window', 'document', 'require', 'navigator', 'fetch', 'setTimeout',
  'clearInterval', 'setInterval', 'URL', 'Blob', 'console', source)
fn(windowStub, documentStub, (name) => {
  if (name === 'react') return React
  throw new Error('unexpected require: ' + name)
}, { clipboard: { writeText: () => Promise.resolve() } }, fetchStub, setTimeout,
(clearIntervalStub), (setIntervalStub), URL, Blob, console)
function clearIntervalStub(id) { globalIntervals.delete(id) }
function setIntervalStub(fn2, ms) {
  const id = ++globalIntervalId
  globalIntervals.set(id, { fn: fn2, ms })
  return id
}

const mod = windowStub.__def.factory((name) => {
  if (name === 'react') return React
  throw new Error('unexpected require: ' + name)
})
ok(typeof mod.apply === 'function', 'client.js 工厂可执行并导出 apply')

let panelRender = null
const slotRenders = new Map()
mod.apply({
  slots: {
    inject: (name, run) => run(),
    register: (meta, render) => {
      if (meta.id === 'redteam-console') panelRender = render
      slotRenders.set(meta.id, render)
    },
  },
  effect: (f) => f(),
})
const headerToggle = slotRenders.get('redteam-header-toggle')
ok(typeof panelRender === 'function' && typeof headerToggle === 'function', '拿到面板与会话头部开关的渲染函数')

/* ══════════════════════════════════════════════════════════════════════════
   ④ 渲染/交互辅助
   ══════════════════════════════════════════════════════════════════════════ */
const flush = () => new Promise((r) => setTimeout(r, 0))
const textOf = (node) => {
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (node && node.props && node.props.children !== undefined) return textOf(node.props.children)
  return ''
}

function renderOnce(extras) {
  renderedNow = new Set()
  hostSink = []
  const texts = []
  for (const el of extras || []) renderTree(el, texts)
  renderTree(panelRender(), texts)
  /* 本轮没有渲染的组件 = 卸载：先跑它们的 effect cleanup，再移出实例表 */
  for (const [key, inst] of Array.from(instances.entries())) {
    if (!renderedNow.has(inst)) {
      unmountInstance(inst)
      instances.delete(key)
    }
  }
  for (const inst of renderedNow) runEffects(inst)
  return { texts: texts.join(' '), hosts: hostSink.slice() }
}

async function renderRounds(rounds = 8, extras = null) {
  const list = extras === null ? [headerToggle({})] : extras
  let out = { texts: '', hosts: [] }
  for (let i = 0; i < rounds; i += 1) {
    out = renderOnce(list)
    await flush()
    await flush()
    await flush()
  }
  return out
}

function resetHarness() {
  for (const inst of Array.from(instances.values())) unmountInstance(inst)
  instances.clear()
  windowIntervals.clear()
  windowTimeouts.clear()
  globalIntervals.clear()
  docListenersList.clear()
  winListenersList.clear()
  hostSink = []
  focusablesForRefs = []
  fetchCalls.length = 0
  reloadCalls = 0
  documentStub.activeElement = null
  ls.clear()
  responses = baseResponses()
  customHandler = null
}

const sessionToggle = (sid, title) => headerToggle({
  sessionId: sid,
  useSessions: (sel) => sel({ byId: { [sid]: { id: sid, displayTitle: title || sid, blank: false } } }),
})

const clickHost = async (host, extras = null) => {
  if (!host || !host.handlers || typeof host.handlers.onClick !== 'function') throw new Error('元素没有 onClick')
  host.handlers.onClick({ preventDefault() {}, stopPropagation() {}, currentTarget: {}, target: {} })
  return renderRounds(8, extras)
}

async function goTab(label, extras = null) {
  let r = await renderRounds(8, extras)
  const hit = r.hosts.find((x) => x.props.role === 'tab' && textOf(x.props.children).trim() === label)
  if (hit === undefined) throw new Error('找不到页签：' + label)
  return clickHost(hit, extras)
}

const findButton = (hosts, text) => hosts.find((x) => x.tag === 'button' && textOf(x.props.children).trim() === text)

const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const runIntervals = (ms) => {
  for (const t of Array.from(globalIntervals.values())) if (ms === undefined || t.ms === ms) t.fn()
}
const runNextWindowTimeout = async () => {
  const first = windowTimeouts.entries().next()
  if (first.done) return false
  const [id, t] = first.value
  windowTimeouts.delete(id)
  t.fn()
  await flush()
  await flush()
  return true
}
const dispatchDocKey = (key, opts = {}) => {
  let prevented = false
  let stopped = false
  const ev = {
    key, shiftKey: opts.shiftKey === true,
    preventDefault() { prevented = true },
    stopPropagation() { stopped = true },
  }
  for (const fn2 of Array.from(docListenersList.get('keydown') || [])) fn2(ev)
  return { prevented, stopped }
}

/* ══════════════════════════════════════════════════════════════════════════
   ⑤ 预置数据
   ══════════════════════════════════════════════════════════════════════════ */
const ENGINE = 'demo'
const ENG = { id: ENGINE, name: '演示单位', scope: [], status: 'active', created_at: '2026-01-01T00:00:00Z' }
const ASSET = {
  id: 1, ip: '10.1.1.1', scope: 'internal', state: 'live', priority: 'high', potential: '服务器权限',
  primary_name: 'a.example.com', segment_cidr: '10.1.1.0/24',
  discovered_at: '2026-01-02T03:04:05Z', last_seen: '2026-01-03T03:04:05Z', first_seen: '2026-01-02T03:04:05Z',
  test_status: 'testing', blocked_count: 0, test_notes: '', test_surface: 'Web', open_ports: 1, passive: 0, active: 1,
  ports: [{ port: 80, proto: 'tcp', state: 'open', service: 'http', provenance: 'active', banner: 'nginx', url: 'http://10.1.1.1/', title: '首页' }],
  fingerprints: [], names: [],
}
const VULN = {
  id: 1, title: '示例漏洞', cve: 'CVE-2026-1', severity: 'high', status: 'confirmed', confidence: 0.9,
  target: 'http://10.1.1.1/admin', asset_ip: '10.1.1.1', segment_cidr: '10.1.1.0/24', gained: '后台管理员',
  evidence: 'GET /admin HTTP/1.1\nHost: x', source: 'nuclei', found_by_agent: 'vuln-scan',
  found_at: '2026-01-02T03:04:05Z', note: '', shot_count: 2,
  http_evidence: [{ id: 1, label: 'HTTP 证据', method: 'GET', status: 200, request: 'GET /admin HTTP/1.1\nHost: x', response: 'HTTP/1.1 200 OK' }],
}
const BROKEN_ISSUE = { kind: 'env-missing', detail: '缺少环境变量 FOFA_KEY', fix: '在 $DSH_HOME/.env 里写 FOFA_KEY=...' }
const SKILL_BROKEN = {
  name: 'fofa-recon', description: '【侦察】FOFA 测绘', category: '侦察', whenToUse: '信息收集',
  provider: 'redteam', source: 'plugin', dir: '/tmp/skills', fromPlugin: true,
  modelInvocable: true, userInvocable: true, availability: 'broken',
  problems: ['缺少环境变量 FOFA_KEY'], needs_user: ['FOFA_KEY'], issues: [BROKEN_ISSUE],
}

function baseResponses(over = {}) {
  return Object.assign({
    bootstrap: { ok: true, root: '/tmp/rt', engagements: [ENG], current: ENGINE },
    sessionBinding: (body) => ({ ok: true, session: body.session, root_session: body.session, bound: null, current: ENGINE }),
    sessionBindings: (body) => ({ ok: true, session: body.session, root_session: body.session, bound: null, current: ENGINE, agents: {} }),
    bindSessionEngagement: (body) => ({ ok: true, session: body.session, bound: body.engagement }),
    activateEngagement: { ok: true, current: ENGINE },
    openEngagement: { ok: true, engagement: ENG },
    snapshot: {
      ok: true, engagement: ENG,
      stats: { segments: 1, assets: 1, liveAssets: 1, openPorts: 1, fingerprints: 0, vulns: 1, passiveSignals: 0, activeSignals: 1 },
      tests: { untested: 0, testing: 1, tested: 0, blocked: 0, abandoned: 0, no_surface: 0 },
      segments: [{ cidr: '10.1.1.0/24', assets: 1, live: 1, org: '示例', scope: 'internal', ports: 1 }],
    },
    assets: { ok: true, total: 1, items: [ASSET] },
    asset: { ok: true, asset: ASSET },
    domains: { ok: true, items: [{ domain: 'a.example.com', count: 1, assets: [{ id: 1, ip: '10.1.1.1', segment: '10.1.1.0/24', state: 'live', names: ['a.example.com'] }] }] },
    web: { ok: true, items: [{ port_id: 1, url: 'http://10.1.1.1/', title: '首页', ip: '10.1.1.1', port: 80, segment_cidr: '10.1.1.0/24', service: 'http', product: 'nginx', version: '1.24' }] },
    discoveryTimeline: { ok: true, span: { total: 1, first: '2026-01-02T03:04:05Z', last: '2026-01-02T03:04:05Z' }, days: [], recent: [] },
    activeTests: { ok: true, testing: [], recent: [], queue: [], untested: 0, stats: { testing: 0, untested: 0, tested: 0, abandoned: 0, blocked: 0, no_surface: 0 } },
    agentsStatus: (body) => ({
      ok: true, max: 3, used: 1, free: 2, total_children: 1,
      running: [{ parent: 'root-A', label: '信息收集', activity: 'running', mode: 'child' }],
      scope: body && body.session ? 'session' : 'global', session: (body && body.session) || null, root_session: (body && body.session) || null,
      global: { used: 2, total_children: 2, running: [] },
    }),
    consoleDigest: { ok: true, sections: {
      assets: { count: 1, at: '2026-01-02T03:04:05Z' }, findings: { count: 1, at: '2026-01-02T03:04:05Z' },
      scores: { count: 1, at: '2026-01-02T03:04:05Z' }, sessions: { count: 1, at: '2026-01-02T03:04:05Z' },
      testing: { count: 1, at: '2026-01-02T03:04:05Z' }, artifacts: { count: 2, at: '2026-01-02T03:04:05Z' },
    } },
    version: {
      ok: true, plugin: { name: 'dsh-redteam-mode', version: '0.16.5' },
      install: { mode: 'package', dir: '/tmp/profile' }, current: '0.16.5', latest: '0.16.5',
      updateAvailable: false, blockers: [], notes: [], running_agents: [],
    },
    updateCheck: {
      ok: true, current: '0.16.5', latest: '0.16.5', updateAvailable: false,
      install: { mode: 'package', dir: '/tmp/profile', packageManager: 'pnpm' },
      blockers: [], notes: [], running_agents: [],
    },
    prompts: { ok: true, roles: [
      { role: 'plan', title: '主会话（指挥）', content: '# 指挥', updated_at: '2026-01-01T00:00:00Z', planner: true },
      { role: 'internal-recon', title: '内网信息收集', content: '# 内网信息收集', updated_at: '2026-01-01T00:00:00Z' },
    ] },
    savePrompt: { ok: true, role: 'plan', bytes: 3 },
    resetPrompts: { ok: true, reset: ['plan'] },
    sessions: { ok: true, totals: { webshells: 1, webshellsOnline: 1, tunnels: 1, tunnelsActive: 0, tunnelsLegit: 1, tunnelsSelfOnly: 0, credentials: 1, access: 1 },
      webshells: [{ id: 1, url: 'http://10.1.1.1/s.jsp', shell_type: 'behinder', status: 'online', pass_key: 'e45', asset_ip: '10.1.1.1', privilege: 'root', last_check: '2026-01-02T03:04:05Z', latency_ms: 30, check_note: '', note: '', secret_ref: '', created_at: '2026-01-02T03:04:05Z' }],
      tunnels: [{ id: 1, kind: 'suo5', listen: '127.0.0.1:1080', entry: 'http://10.1.1.1/s.jsp', reach: '10.1.1.0/24', entry_kind: 'target-http', entry_kind_label: '经目标 WebShell', legit: true, status: 'down', auth_required: false, auth_mode: 'none', auth_status: 'none', command: 'suo5 -t ... -l 1080', created_at: '2026-01-02T03:04:05Z' }] },
    probeSessions: { ok: true, webshells: [], tunnels: [] },
    updateWebshell: { ok: true, updated: true },
    updateTunnel: { ok: true, updated: true },
    vulns: { ok: true, total: 1, items: [VULN], stats: { bySeverity: { critical: 0, high: 1, medium: 0, low: 0, info: 0 }, byStatus: { confirmed: 1, exploited: 0 }, withGained: 1, targetGroups: 1 } },
    updateVuln: { ok: true, updated: true },
    credentials: { ok: true, items: [{ id: 1, host: '10.1.1.1', username: 'admin', secret_value: 'Admin@123', secret_type: 'password', privilege: '管理员', source: '注入拖库', tool: 'sqlmap', secret_ref: 'r1', found_by_agent: 'exploit', found_at: '2026-01-02T03:04:05Z', note: '' }] },
    access: { ok: true, items: [{ id: 1, host: '10.1.1.1', username: 'admin', method: 'webshell', privilege: 'root', session_ref: 's1' }] },
    attackFiles: { ok: true, items: [{ folder: '10.1.1.1', target: '10.1.1.1', count: 1, files: [{ id: 1, name: 'poc.py', kind: 'poc', description: '验证脚本', path: '/tmp/poc.py' }] }] },
    readAttackFile: { ok: true, id: 1, name: 'poc.py', kind: 'poc', content: 'print(1)' },
    skillCatalog: {
      ok: true, total: 2, fromPlugin: 1,
      availability: {
        summary: { available: 1, broken: 1, unknown: 0 }, checked_at: '2026-01-01T00:00:00Z', cached: false,
        broken: [{ name: 'fofa-recon', issues: [BROKEN_ISSUE], problems: ['缺少环境变量 FOFA_KEY'], needs_user: ['FOFA_KEY'] }],
        note: '',
      },
      byDir: [{ key: '/tmp/skills', n: 2 }], bySource: [{ key: 'plugin', n: 2 }],
      items: [
        SKILL_BROKEN,
        { name: 'agent-experience', description: 'DSH 通用技能', category: '未分类', whenToUse: '', provider: 'dsh', source: 'builtin', dir: '/tmp/dsh', fromPlugin: false, modelInvocable: true, userInvocable: true, availability: 'available', problems: [], needs_user: [], issues: [] },
      ],
    },
    skillRead: { ok: true, name: 'fofa-recon', description: '【侦察】FOFA 测绘', category: '侦察', whenToUse: '信息收集', provider: 'redteam', source: 'plugin', path: '/tmp/skills/fofa.md', content: '# FOFA' },
    pocSearch: { ok: true, stats: { total: 1, verified: 1, reused: 0, byKind: [], bySource: [], byCategory: [], byEngagement: [{ engagement: ENGINE, n: 1 }] },
      templates: { dir: '/tmp/tpl', total: 0, items: [] },
      items: [{ id: 1, code: 'cve-2026-1', title: '示例 POC', kind: 'poc', category: 'rce', cve: 'CVE-2026-1', component: 'demo', verified: 1, source: 'web', hit_count: 0, engagement_name: ENGINE, asset_target: '10.1.1.1', found_by_agent: 'internal-recon', created_at: '2026-01-02T03:04:05Z', description: '说明' }] },
    pocGet: { ok: true, id: 1, title: '示例 POC', kind: 'poc', category: 'rce', content: 'id: x', usage: 'nuclei -t x', description: 'd', cve: 'CVE-2026-1', component: 'demo', verified: 1, hit_count: 0, source: 'web', found_by_agent: 'internal-recon' },
    pocUse: { ok: true, hit_count: 1 },
    scores: { ok: true, summary: { achievedPoints: 0, pointCount: 0, hitPointCount: 0, hitCount: 0, countedHits: 0, selfCreatedHits: 0, serviceCappedHits: 0 }, ruleGroups: [] },
    scoreChain: { ok: true, summary: { points: 0, hits: 0 }, stages: [] },
    scoreReport: { ok: true, target: ENGINE, markdown: '# report', summary: { points: 0, count: 0, withRequests: 0, missingRequests: 0, incomplete: 0 }, items: [], stages: [] },
    shotData: { ok: true, id: 11, mime: 'image/png', bytes: 8, base64: 'iVBORw0KGgo=' },
    setAgentsMax: { ok: true, max: 3, source: 'settings' },
    updateApply: { ok: true, installed: '0.16.6', bundleRegistered: 'present', restart: { log: '/tmp/update.log', port: '3080' } },
  }, over)
}

/* ══════════════════════════════════════════════════════════════════════════
   ⑥ 断言
   ══════════════════════════════════════════════════════════════════════════ */
console.log('— api() 错误语义（F11）')
{
  resetHarness()
  customHandler = () => wire(undefined, { status: 401, ok: false, text: 'unauthorized', contentType: 'text/plain' })
  let err = null
  try { await mod.api({ op: 'version' }) } catch (e) { err = e }
  ok(err instanceof Error && err.status === 401 && /登录状态已失效/.test(err.message) && /401/.test(err.message),
    '401 纯文本响应 -> 可读的登录失效提示（不再显示 JSON Parse error）')
  customHandler = () => wire({ ok: false, error: 'cross-origin request rejected' }, { status: 403, ok: false })
  err = null
  try { await mod.api({ op: 'version' }) } catch (e) { err = e }
  ok(err && err.status === 403 && err.message === 'cross-origin request rejected', 'HTTP 403 的 JSON error 原文透出')
  customHandler = () => wire(undefined, { status: 200, ok: true, text: '<html>bad gateway</html>', contentType: 'text/html' })
  err = null
  try { await mod.api({ op: 'version' }) } catch (e) { err = e }
  ok(err && /非 JSON/.test(err.message) && /200/.test(err.message), '2xx 非 JSON -> 明确报错（不把 HTML 当数据）')
  customHandler = () => wire(undefined, { status: 200, ok: true, text: '' })
  err = null
  try { await mod.api({ op: 'version' }) } catch (e) { err = e }
  ok(err && /空响应/.test(err.message), '2xx 空响应 -> 明确报错')
  customHandler = () => wire({ ok: false, error: 'engagement 非法' }, { status: 400, ok: false })
  err = null
  try { await mod.api({ op: 'snapshot', engagement: '../x' }) } catch (e) { err = e }
  ok(err && err.message === 'engagement 非法', 'HTTP 400 的 JSON error 保持原文')
  customHandler = () => wire({ ok: false, error: '业务失败' })
  const body = await mod.api({ op: 'prompts', engagement: ENGINE })
  ok(body && body.ok === false && body.error === '业务失败', 'HTTP 200 的 {ok:false} 仍 resolve（由业务分支显式处理）')
  customHandler = () => Promise.reject(new Error('Failed to fetch'))
  err = null
  try { await mod.api({ op: 'version' }) } catch (e) { err = e }
  ok(err && err.status === 0 && /无法连接 dsh web/.test(err.message), '网络错误 -> 可读连接失败提示')
}

console.log('\n— 401 在面板上的错误提示（F11）')
{
  resetHarness()
  customHandler = (body) => {
    if (body.op === 'bootstrap') return wire(undefined, { status: 401, ok: false, text: 'unauthorized', contentType: 'text/plain' })
    return defaultWire(body)
  }
  const r = await renderRounds(8)
  ok(r.texts.includes('登录状态已失效') && r.texts.includes('401'), '未登录时面板显示可读提示')
  ok(!r.texts.includes('JSON Parse error') && !r.texts.includes('Unexpected token'), '不再把 JSON 解析错误原文甩给用户')
}

console.log('\n— 角色标签与速览（PR-02）')
{
  resetHarness()
  ok(mod.ROLE_LABEL['internal-recon'] === '内网信息收集', 'ROLE_LABEL 补上 internal-recon')
  ok(Object.keys(mod.ROLE_LABEL).length === 7 && mod.ROLE_TITLES.plan === '主会话（指挥）', '7 个角色标签与 store ROLE_TITLES 对齐')
  ok(JSON.stringify(mod.ROLE_ORDER) === JSON.stringify(['recon', 'assess', 'vuln-scan', 'exploit', 'internal-recon', 'internal']),
    'ROLE_ORDER 含 internal-recon 且顺序与 store 一致')
  const r = await goTab('智能体', [sessionToggle('child-1')])
  ok(r.texts.includes('角色分工') && r.texts.includes('内网信息收集') && r.texts.includes('internal-recon'),
    '智能体页速览包含 internal-recon（不再是"六个角色"漏项）')
  const calls = fetchCalls.filter((x) => x.op === 'agentsStatus')
  ok(calls.length > 0 && calls.some((x) => x.session === 'child-1'), 'agentsStatus 请求带当前会话 id（F7 客户端侧）')
  ok(r.texts.includes('全局在跑 2'), '当前会话名额与全局在跑分开显示（fixture：本会话 1 / 全局 2）')
}

console.log('\n— 态势二级页签与 ARIA（F5）')
{
  resetHarness()
  let r = await renderRounds(8)
  /* 先通过一级分区「态势」回到 overview（前面用例切过页签） */
  const group = r.hosts.find((x) => x.props.role === 'button' && textOf(x.props.children).trim() === '态势')
  ok(group !== undefined, '一级分区有「态势」入口')
  r = await clickHost(group)
  const tabs = r.hosts.filter((x) => x.props.role === 'tab')
  const overviewTab = tabs.find((x) => textOf(x.props.children).trim() === '态势总览')
  ok(overviewTab !== undefined, '存在「态势总览」二级页签')
  ok(overviewTab.props['aria-selected'] === 'true' && overviewTab.props.style === undefined, '默认 overview：态势总览页签可见且选中')
  const visible = tabs.filter((x) => x.props.style === undefined)
  ok(visible.length === 1, '默认 overview 时二级 tablist 有且仅有 1 个可见页签（实际 ' + visible.length + '）')
  const selected = tabs.filter((x) => x.props['aria-selected'] === 'true')
  ok(selected.length === 1 && selected[0] === overviewTab, 'aria-selected 只落在可见的态势总览页签上（不再指向隐藏元素）')
  r = await goTab('资产测绘')
  const tabs2 = r.hosts.filter((x) => x.props.role === 'tab')
  const ov2 = tabs2.find((x) => textOf(x.props.children).trim() === '态势总览')
  const assets2 = tabs2.find((x) => textOf(x.props.children).trim() === '资产测绘')
  ok(ov2.props.style && ov2.props.style.display === 'none', '切到资产测绘后态势总览页签隐藏')
  ok(assets2.props.style === undefined && assets2.props['aria-selected'] === 'true', '选中态落在可见的资产测绘页签上')
}

console.log('\n— 会话入口手动标记失败提示（F2）')
{
  resetHarness()
  let r = await goTab('会话隧道')
  ok(r.texts.includes('标记失效') && r.texts.includes('标记可用'), '会话页渲染出 WebShell/隧道标记按钮')
  responses.updateTunnel = { ok: false, error: '这条隧道必须配置认证：kind=suo5，auth_mode 必须是 basic' }
  const sessionsBefore = fetchCalls.filter((x) => x.op === 'sessions').length
  let btn = findButton(r.hosts, '标记可用')
  r = await clickHost(btn)
  ok(r.texts.includes('必须配置认证'), '隧道标记返回 ok:false 时显示服务端错误（不再静默）')
  ok(fetchCalls.filter((x) => x.op === 'sessions').length === sessionsBefore, '标记失败不触发重新加载（不假装成功）')
  responses.updateWebshell = { ok: false, error: 'WebShell 状态更新失败：陈旧 id' }
  btn = findButton(r.hosts, '标记失效')
  r = await clickHost(btn)
  ok(r.texts.includes('WebShell 状态更新失败'), 'WebShell 标记返回 ok:false 时显示错误')
  /* 成功路径仍然提示并刷新 */
  responses.updateTunnel = { ok: true, updated: true }
  btn = findButton(r.hosts, '标记可用')
  r = await clickHost(btn)
  ok(r.texts.includes('已标记为可用'), '标记成功时给出成功提示')
  ok(fetchCalls.filter((x) => x.op === 'sessions').length > sessionsBefore, '标记成功后重新拉取会话数据')
}

console.log('\n— 当前测试轮询 inflight 竞态（F4）')
{
  resetHarness()
  const d1 = deferred()
  const d2 = deferred()
  let activeCalls = 0
  const mkActive = (id, ip) => ({
    ok: true,
    testing: [Object.assign({}, ASSET, { id, ip, primary_name: '', test_notes: '' })],
    recent: [], queue: [], untested: 0,
    stats: { testing: 1, untested: 0, tested: 0, abandoned: 0, blocked: 0, no_surface: 0 },
  })
  customHandler = (body) => {
    if (body.op === 'activeTests') {
      activeCalls += 1
      if (activeCalls === 1) return d1.promise
      if (activeCalls === 2) return d2.promise
      return wire(mkActive(13, '10.7.7.7'))
    }
    return defaultWire(body)
  }
  let r = await goTab('资产测绘')
  const entry = r.hosts.find((x) => x.props.role === 'button' && textOf(x.props.children).includes('当前测试'))
  ok(entry !== undefined, '资产测绘页有「当前测试」入口')
  r = await clickHost(entry)
  ok(activeCalls === 1, '进入当前测试发起第 1 次请求（在途）')
  ok(r.texts.includes('加载中'), '首次请求在途时显示加载中')
  const refreshBtn = r.hosts.find((x) => x.tag === 'button' && x.props.title === '刷新名册、快照与当前页面数据')
  ok(refreshBtn !== undefined, '面板头部有全局刷新按钮')
  r = await clickHost(refreshBtn)
  ok(activeCalls === 2, '刷新时即使旧请求仍在途也发起新请求（修复前会被 inflight 挡死）')
  d1.resolve(wire(mkActive(11, '10.9.9.9')))
  await renderRounds(5)
  d2.resolve(wire(mkActive(12, '10.8.8.8')))
  r = await renderRounds(6)
  ok(r.texts.includes('10.8.8.8') && !r.texts.includes('10.9.9.9'), '过期响应被丢弃，显示刷新后的新数据')
  runIntervals(5000)
  r = await renderRounds(6)
  ok(activeCalls === 3, '5 秒轮询继续发起请求（inflight 已复位，不再永久停摆）')
  ok(r.texts.includes('10.7.7.7'), '轮询返回的新数据渲染出来')
}

console.log('\n— 凭据与文件未读红点（F6）')
{
  resetHarness()
  /* 模拟升级前的已读快照：其它页签都看过（不再亮红点），只有「凭据与文件」比快照新 */
  ls.set('rt-unread:' + ENGINE, JSON.stringify({
    assets: { count: 1, at: '2026-01-02T03:04:05Z' },
    findings: { count: 1, at: '2026-01-02T03:04:05Z' },
    scores: { count: 1, at: '2026-01-02T03:04:05Z' },
    sessions: { count: 1, at: '2026-01-02T03:04:05Z' },
    testing: { count: 1, at: '2026-01-02T03:04:05Z' },
    artifacts: { count: 0, at: null },
  }))
  let r = await renderRounds(8)
  const artifactsTab = r.hosts.find((x) => x.props.role === 'tab' && textOf(x.props.children).includes('凭据与文件'))
  const dot = r.hosts.find((x) => String(x.props.className || '').includes('rt-tab-dot'))
  ok(dot !== undefined && dot.props['aria-label'] === '有新内容', '凭据与文件页签出现未读红点（digest.artifacts）')
  ok(artifactsTab !== undefined && String(artifactsTab.props.title).includes('有新内容'), '页签 title 说明有新内容')
  r = await clickHost(artifactsTab)
  ok(!r.hosts.some((x) => String(x.props.className || '').includes('rt-tab-dot')), '点开「凭据与文件」后红点消失')
  ok(r.texts.includes('凭据与文件'), '页签仍正常渲染')

  /* 旧 store 没有 artifacts 段：回退 attackfiles，升级窗口期也能提示 */
  resetHarness()
  responses.consoleDigest = { ok: true, sections: { attackfiles: { count: 3, at: '2026-01-03T00:00:00Z' } } }
  ls.set('rt-unread:' + ENGINE, JSON.stringify({ artifacts: { count: 0, at: null } }))
  const r2 = await renderRounds(8)
  ok(r2.hosts.some((x) => String(x.props.className || '').includes('rt-tab-dot')), '旧 store 没有 artifacts 段时回退 attackfiles 仍能提示')
}

console.log('\n— 资产页错误不静默（F11）')
{
  resetHarness()
  responses.domains = { ok: false, error: '域名读取失败' }
  responses.web = { ok: false, error: 'Web 读取失败' }
  responses.asset = { ok: false, error: '资产详情读取失败' }
  let r = await goTab('资产测绘')
  r = await clickHost(findButton(r.hosts, '域名'))
  ok(r.texts.includes('域名读取失败'), '域名视图失败时显示错误（不是"暂无域名数据"）')
  r = await clickHost(findButton(r.hosts, 'Web'))
  ok(r.texts.includes('Web 读取失败'), 'Web 视图失败时显示错误')
  r = await clickHost(findButton(r.hosts, '列表'))
  const row = r.hosts.find((x) => x.props.className === 'rt-row' && x.handlers.onClick)
  ok(row !== undefined, '资产列表有可展开行')
  r = await clickHost(row)
  ok(r.texts.includes('资产详情读取失败'), '资产详情失败时显示错误（不再永远"加载中…"）')
}

console.log('\n— 凭据与文件错误不静默（F11）')
{
  resetHarness()
  responses.attackFiles = { ok: false, error: '攻击文件读取失败' }
  responses.credentials = { ok: false, error: '凭据读取失败' }
  responses.access = { ok: false, error: '访问会话读取失败' }
  const r = await goTab('凭据与文件')
  ok(r.texts.includes('攻击文件：攻击文件读取失败') && r.texts.includes('凭据：凭据读取失败') && r.texts.includes('访问会话：访问会话读取失败'),
    'ArtifactsTab 三个请求失败都汇总显示（不再被空回调吞掉）')
  ok(!r.texts.includes('刷新中…'), '请求结束后按钮恢复（busy 不再同步复位）')
}

console.log('\n— 漏洞详情截图数与更新失败提示（F8 / F11）')
{
  resetHarness()
  let r = await goTab('漏洞战果')
  r = await clickHost(findButton(r.hosts, '按目标聚合'))   /* 切到平铺列表，直接点漏洞行 */
  let row = r.hosts.find((x) => x.props.className === 'rt-vrow' && x.handlers.onClick)
  ok(row !== undefined, '漏洞战果可展开漏洞详情')
  r = await clickHost(row)
  ok(r.texts.includes('2 张截图'), '漏洞详情显示 store 下发的 shot_count（2 张截图）')
  responses.updateVuln = { ok: true, updated: false }
  r = await clickHost(findButton(r.hosts, '确认'))
  ok(r.texts.includes('未更新：找不到这条漏洞'), 'updated:false 不再当成功（明确提示未更新）')
  ok(!r.texts.includes('已更新为「已确认」'), '不显示成功文案')
  responses.updateVuln = { ok: false, error: '状态更新被拒绝' }
  r = await clickHost(findButton(r.hosts, '确认'))
  ok(r.texts.includes('状态更新被拒绝'), 'updateVuln 返回 ok:false 时显示错误')
}

console.log('\n— 漏洞截图数旧 host 兼容（F8）')
{
  resetHarness()
  const oldVuln = Object.assign({}, VULN)
  delete oldVuln.shot_count
  responses.vulns = { ok: true, total: 1, items: [oldVuln], stats: { bySeverity: { high: 1 }, byStatus: { confirmed: 1 }, withGained: 1, targetGroups: 1 } }
  let r = await goTab('漏洞战果')
  r = await clickHost(findButton(r.hosts, '按目标聚合'))
  const row = r.hosts.find((x) => x.props.className === 'rt-vrow' && x.handlers.onClick)
  r = await clickHost(row)
  ok(r.texts.includes('截图数未统计') && !r.texts.includes('0 张截图'), '旧 host 不下发 shot_count 时如实写未统计，不再恒显示 0 张')
}

console.log('\n— 技能详情展示 issues 修复建议（F9）')
{
  resetHarness()
  let r = await goTab('技能库')
  const skillRow = r.hosts.find((x) => x.props.role === 'button' && String(x.props['aria-label'] || '').includes('查看技能 fofa-recon'))
  ok(skillRow !== undefined, '技能列表可点开技能')
  r = await clickHost(skillRow)
  ok(r.texts.includes('缺少环境变量 FOFA_KEY'), '详情显示 issues.detail（不可用原因）')
  ok(r.texts.includes('修复：在 $DSH_HOME/.env 里写 FOFA_KEY=...'), '详情显示 issues.fix（修复方法）')

  /* 旧 host：items[] 没有 issues，只有 availability.broken[] 带 → 客户端回退 */
  resetHarness()
  const oldItem = Object.assign({}, SKILL_BROKEN)
  delete oldItem.issues
  responses.skillCatalog.items = [oldItem]
  r = await goTab('技能库')
  const row2 = r.hosts.find((x) => x.props.role === 'button' && String(x.props['aria-label'] || '').includes('查看技能 fofa-recon'))
  r = await clickHost(row2)
  ok(r.texts.includes('修复：在 $DSH_HOME/.env 里写 FOFA_KEY=...'), '旧 host 没有 items[].issues 时从 availability.broken 回退显示修复方法')
}

console.log('\n— 知识库标记复用失败提示（F11）')
{
  resetHarness()
  let r = await goTab('知识库')
  const card = r.hosts.find((x) => x.props.role === 'button' && String(x.props.className || '').includes('rt-kb-headline'))
  ok(card !== undefined, '知识库条目可展开')
  r = await clickHost(card)
  const useBtn = findButton(r.hosts, '记一次复用')
  ok(useBtn !== undefined, '展开后出现「记一次复用」按钮')
  responses.pocUse = { ok: false, error: '标记复用失败：POC 不存在' }
  r = await clickHost(useBtn)
  ok(r.texts.includes('标记复用失败：POC 不存在'), 'pocUse 返回 ok:false 时显示错误')
  ok(!r.texts.includes('已记一次复用'), '不显示成功提示')
}

console.log('\n— 更新弹窗无障碍（F12）')
{
  resetHarness()
  const newVersion = {
    ok: true, current: '0.16.5', latest: '0.16.6', updateAvailable: true,
    install: { mode: 'package', dir: '/tmp/profile', packageManager: 'pnpm' },
    blockers: [], notes: [], running_agents: [],
  }
  responses.updateCheck = newVersion
  responses.version = Object.assign({}, newVersion, { plugin: { name: 'dsh-redteam-mode', version: '0.16.5' } })
  const prevFocus = { name: 'prev', focus() { documentStub.activeElement = prevFocus } }
  const btn1 = { name: 'btn1', disabled: false, focus() { documentStub.activeElement = btn1 } }
  const btn2 = { name: 'btn2', disabled: false, focus() { documentStub.activeElement = btn2 } }
  focusablesForRefs = [btn1, btn2]
  documentStub.activeElement = prevFocus
  let r = await renderRounds(8)
  const openBtn = r.hosts.find((x) => x.tag === 'button' && textOf(x.props.children).includes('有新版本 v0.16.6'))
  ok(openBtn !== undefined, '发现新版本时出现更新入口')
  r = await clickHost(openBtn)
  ok(documentStub.activeElement === btn1, '打开弹窗后焦点进入弹窗内第一个可操作元素')
  const modal = r.hosts.find((x) => String(x.props.className || '').includes('rt-modal-box'))
  ok(modal !== undefined && modal.props.role === 'dialog' && modal.props['aria-modal'] === 'true', '弹窗有 role=dialog + aria-modal=true')
  ok(modal.props['aria-labelledby'] === 'rt-update-modal-title', '弹窗用 aria-labelledby 关联标题')
  const title = r.hosts.find((x) => x.props.id === 'rt-update-modal-title')
  ok(title !== undefined && textOf(title.props.children).includes('更新 RedTeam 模式'), '标题 id 存在且文案正确')
  const overlay = r.hosts.find((x) => x.props.className === 'rt-modal')
  ok(overlay !== undefined && overlay.props['aria-hidden'] === undefined, '弹窗不再标 aria-hidden=true')
  documentStub.activeElement = btn2
  let ev = dispatchDocKey('Tab')
  ok(ev.prevented && documentStub.activeElement === btn1, 'Tab 到最后一个按钮后回到第一个（焦点圈定在弹窗内）')
  documentStub.activeElement = btn1
  ev = dispatchDocKey('Tab', { shiftKey: true })
  ok(ev.prevented && documentStub.activeElement === btn2, 'Shift+Tab 从第一个回到最后一个')
  dispatchDocKey('Escape')
  r = await renderRounds(8)
  ok(!r.hosts.some((x) => String(x.props.className || '').includes('rt-modal-box')), 'Esc 关闭更新弹窗')
  ok(documentStub.activeElement === prevFocus, '关闭弹窗后焦点还回原来的元素')
}

console.log('\n— 更新/重启健壮性（F10，mock fetch，不触达真实 host）')
{
  resetHarness()
  const newVersion = {
    ok: true, current: '0.16.5', latest: '0.16.6', updateAvailable: true,
    install: { mode: 'package', dir: '/tmp/profile', packageManager: 'pnpm' },
    blockers: [], notes: [], running_agents: [],
  }
  responses.updateCheck = newVersion
  responses.version = Object.assign({}, newVersion, { plugin: { name: 'dsh-redteam-mode', version: '0.16.5' } })
  responses.updateApply = { ok: true, installed: '0.16.6', bundleRegistered: 'failed', restart: { log: '/tmp/update.log', port: '3080' } }
  let r = await renderRounds(8)
  const openBtn = r.hosts.find((x) => x.tag === 'button' && textOf(x.props.children).includes('有新版本 v0.16.6'))
  r = await clickHost(openBtn)
  const applyBtn = findButton(r.hosts, '一键更新并重启')
  ok(applyBtn !== undefined, '更新弹窗有「一键更新并重启」按钮')
  let versionPolls = 0
  customHandler = (body) => {
    if (body.op === 'version') {
      versionPolls += 1
      if (versionPolls === 1) return Promise.reject(new Error('Failed to fetch'))
      return wire({ ok: true, plugin: { name: 'dsh-redteam-mode', version: '0.16.6' }, current: '0.16.6', latest: '0.16.6' })
    }
    return defaultWire(body)
  }
  r = await clickHost(applyBtn)
  ok(fetchCalls.some((x) => x.op === 'updateApply'), '（测试替身）客户端发出 updateApply 请求；未触达真实 host')
  ok(r.texts.includes('未能把插件登记进 profile'), 'bundleRegistered=failed 在弹窗里明示')
  ok(r.texts.includes('正在等待新进程就绪并自动重连'), '更新后进入轮询重连状态')
  ok(!/6 秒后自动刷新/.test(r.texts), '不再使用固定 6 秒倒计时刷新')
  ok(await runNextWindowTimeout(), '存在探活定时器（第一次探活）')
  r = await renderRounds(6)
  ok(r.texts.includes('第 1 次重试'), '第一次探活失败后进入退避重试并显示重试次数')
  ok(reloadCalls === 0, '服务未恢复时不刷新页面')
  ok(await runNextWindowTimeout(), '存在第二次探活定时器')
  r = await renderRounds(6)
  ok(versionPolls === 2 && reloadCalls === 1, '新版本探活成功后刷新页面（不再固定 6 秒盲刷）')
}

console.log('\n— PR-04 客户端文案不再引用 redteam_chain_add')
{
  const clientSrc = readFileSync(clientPath, 'utf8')
  ok(!clientSrc.includes('redteam_chain_add'), 'client.js 不再出现 redteam_chain_add')
  ok(clientSrc.includes('redteam_score_hit 的 command') && clientSrc.includes('redteam_score_hit 记分'),
    '改用 redteam_score_hit 的 command / result 引导')
}

console.log(`\n通过 ${pass}/${pass + fail}`)
process.exit(fail === 0 ? 0 : 1)
