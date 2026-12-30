/**
 * redteam-ui host 侧剩余问题回归测试（零依赖，纯 Node）
 *
 * 跑法：node packages/redteam-ui/test/remaining-ui-host.test.mjs
 *
 * 覆盖：
 *   · F3  `/redteam/api` 入口 engagement 校验：路径穿越 / 未知 id 被拒；已有靶标与
 *         pocSearch 的来源名过滤正常；
 *   · F7  agentsStatus：带 session 时按解析到的根会话统计，global 字段保留全局数字；
 *         不带 session 的旧调用保持全局口径；
 *   · F9  skillCatalog 的 items[] 带 issues（不可用原因 + 修复方法）；
 *   · F10 重启脚本：.cjs 文件名、execArgv 传递、spawn error/新进程立即退出的日志与退出码；
 *         bundleRegistered=failed 的提示文案。
 *
 * ⚠️ 不调用真实 updateApply / 不重启任何进程：F10 只在临时目录生成并运行「重启脚本本身」，
 *    被拉起的只是 `node -e 'process.exit(...)'` 之类的假进程，旧 pid 用不存在的 999999。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  apply,
  validateEngagement,
  restartScript,
  RESTART_SCRIPT_NAME,
  bundleRegistrationNote,
} from '../lib/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const indexPath = join(here, '..', 'lib', 'index.js')

let pass = 0
let fail = 0
const ok = (cond, msg) => { if (cond) { pass += 1; console.log('  ✓ ' + msg) } else { fail += 1; console.log('  ✗ ' + msg) } }

/* ══════════════════════════════════════════════════════════════════════════
   host 桥接替身：注册 /redteam/api handler 后直接以伪 req/res 调它
   ══════════════════════════════════════════════════════════════════════════ */
function makeServerCtx(overrides = {}) {
  const routes = []
  const ctx = {
    redteam: overrides.redteam || {},
    webServer: { register: (r) => { routes.push(r); return () => {} }, port: 3080 },
    skills: overrides.skills || { list: async () => [], get: async () => undefined },
    agentPresets: overrides.agentPresets || {
      acquireScope: async () => ({ key: 'scope-test', [Symbol.asyncDispose]: async () => {} }),
    },
    effect: (f) => f(),
    get: overrides.get || (() => undefined),
  }
  apply(ctx)
  if (routes.length !== 1 || routes[0].path !== '/redteam/api') throw new Error('未注册 /redteam/api 路由')
  return { ctx, handler: routes[0].handler }
}

/** 调 handler：要求读到 body、写回 HTTP 状态与 JSON。 */
function callApi(handler, body, opts = {}) {
  return new Promise((resolve, reject) => {
    let status = 200
    let raw = ''
    let timer = null
    const req = {
      method: opts.method || 'POST',
      headers: Object.assign({ host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }, opts.headers || {}),
      socket: { remoteAddress: opts.remoteAddress || '127.0.0.1' },
      listeners: {},
      on(event, cb) { (this.listeners[event] || (this.listeners[event] = [])).push(cb); return this },
      destroy() {},
    }
    const res = {
      writeHead(s) { status = s },
      end(chunk) {
        if (timer !== null) clearTimeout(timer)
        raw = String(chunk || '')
        let parsed = null
        try { parsed = raw ? JSON.parse(raw) : null } catch (e) { parsed = raw }
        resolve({ status, body: parsed, raw })
      },
    }
    timer = setTimeout(() => reject(new Error('API handler 超时：' + (body && body.op))), 5000)
    let p
    try { p = handler(req, res) } catch (e) { clearTimeout(timer); reject(e); return }
    Promise.resolve(p).catch((e) => { clearTimeout(timer); reject(e) })
    /* readBody 在 handler 第一次 await 前已同步挂好监听，这里直接喂 body */
    const text = typeof opts.rawBody === 'string' ? opts.rawBody : JSON.stringify(body)
    const buf = Buffer.from(text)
    for (const cb of req.listeners.data || []) cb(buf)
    for (const cb of req.listeners.end || []) cb()
  })
}

/* ══════════════════════════════════════════════════════════════════════════
   F3：engagement 入口校验
   ══════════════════════════════════════════════════════════════════════════ */
console.log('— F3 /redteam/api 入口 engagement 校验')
{
  const calls = []
  const engagements = [{ id: 'demo', name: '演示单位' }, { id: 'client-a', name: '客户A' }]
  const store = {
    root: '/tmp/rt-host-engagement-test',
    /* store 的 prompts 分发会用 dbPathOf 校验靶标真实存在；替身指向本测试文件（存在即可） */
    dbPathOf: () => fileURLToPath(import.meta.url),
    listEngagements: () => engagements.slice(),
    activeEngagementId: () => 'demo',
    openEngagement: (name, scope) => {
      calls.push(['openEngagement', name])
      const created = { id: 'new-unit', name: name, scope: scope || [] }
      engagements.push({ id: created.id, name: created.name })
      return created
    },
    snapshot: (id) => ({ engagement: { id: id, name: '演示单位', scope: [], status: 'active' }, stats: {}, tests: {}, segments: [] }),
    listPrompts: (id) => { calls.push(['listPrompts', id]); return [] },
    savePrompt: (id, role, content) => { calls.push(['savePrompt', id, role, content]); return { role: role, bytes: String(content || '').length } },
    resetPrompts: (id, role) => { calls.push(['resetPrompts', id, role]); return { reset: [role || 'plan'] } },
    searchPocs: (req) => { calls.push(['searchPocs', req.engagement]); return [] },
    pocStats: () => ({ total: 0, verified: 0, reused: 0, byKind: [], bySource: [], byCategory: [], byEngagement: [] }),
    templateStats: () => ({ total: 0 }),
    nucleiTemplatesDir: () => null,
  }

  ok(validateEngagement(store, { op: 'snapshot', engagement: '../outside' }) !== null, '直接校验：../outside 被拒')
  ok(validateEngagement(store, { op: 'snapshot', engagement: 'demo' }) === null, '直接校验：已有靶标 id 通过')
  ok(validateEngagement(store, { op: 'pocSearch', engagement: '演示单位' }) === null, 'pocSearch 的来源名过滤允许非 id 名称')
  ok(validateEngagement(store, { op: 'snapshot', engagement: '' }) === null, '空 engagement 由 store 的 engagement required 处理，不在入口误杀')

  const { handler } = makeServerCtx({ redteam: store })

  let r = await callApi(handler, { op: 'prompts', engagement: '../outside' })
  ok(r.status === 400 && r.body && r.body.ok === false && /engagement/.test(r.body.error), '../outside 被入口拒绝（HTTP 400）')
  r = await callApi(handler, { op: 'savePrompt', engagement: '../outside', role: 'plan', content: 'PWNED' })
  ok(r.status === 400 && r.body.ok === false, 'savePrompt 穿越被拒')
  ok(calls.length === 0, '被拒请求不会触达 store（不会写/读数据根外路径）')

  r = await callApi(handler, { op: 'snapshot', engagement: 'unknown-slug' })
  ok(r.status === 400 && /不存在或非法/.test(r.body.error), '未知 engagement 被拒（白名单校验）')
  r = await callApi(handler, { op: 'snapshot', engagement: { path: '../x' } })
  ok(r.status === 400 && /必须是字符串/.test(r.body.error), '非字符串 engagement 被拒')
  r = await callApi(handler, { op: 'prompts', engagement: 'demo/../../outside' })
  ok(r.status === 400 && /非法/.test(r.body.error), '含路径分隔符/.. 的 engagement 被直接拒绝')

  r = await callApi(handler, { op: 'snapshot', engagement: 'demo' })
  ok(r.status === 200 && r.body.ok === true && r.body.engagement.id === 'demo', '已有靶标正常下发')
  r = await callApi(handler, { op: 'prompts', engagement: 'client-a' })
  ok(r.status === 200 && r.body.ok === true && calls.some((c) => c[0] === 'listPrompts' && c[1] === 'client-a'), '已有靶标 prompts 正常')
  r = await callApi(handler, { op: 'savePrompt', engagement: 'client-a', role: 'plan', content: '合法内容' })
  ok(r.status === 200 && r.body.ok === true && calls.some((c) => c[0] === 'savePrompt' && c[1] === 'client-a'), '已有靶标 savePrompt 正常')
  r = await callApi(handler, { op: 'pocSearch', engagement: '演示单位' })
  ok(r.status === 200 && r.body.ok === true && calls.some((c) => c[0] === 'searchPocs' && c[1] === '演示单位'), 'pocSearch 的来源名称过滤不被误杀')
  r = await callApi(handler, { op: 'openEngagement', name: '新单位' })
  ok(r.status === 200 && r.body.ok === true && r.body.engagement.id === 'new-unit', 'openEngagement 按 name 新建不受 engagement 校验影响')
  r = await callApi(handler, { op: 'snapshot', engagement: 'new-unit' })
  ok(r.status === 200 && r.body.ok === true, '新建靶标立刻可用（合法 id 短缓存未命中时强制刷新，不会误杀）')
  r = await callApi(handler, { op: 'bootstrap', engagement: 'demo' })
  ok(r.status === 200 && r.body.ok === true && r.body.current === 'demo', 'bootstrap 的当前指针参数正常')
  r = await callApi(handler, { op: 'prompts', engagement: '../outside' }, { method: 'GET' })
  ok(r.status === 405, '非 POST 仍 405')
}

/* ══════════════════════════════════════════════════════════════════════════
   F7：agentsStatus 按当前根会话统计
   ══════════════════════════════════════════════════════════════════════════ */
console.log('\n— F7 agentsStatus 按根会话统计（I-6）')
{
  delete process.env.REDTEAM_MAX_AGENTS
  const sessionsList = [
    { id: 'root-A', header: { id: 'root-A' } },
    { id: 'root-B', header: { id: 'root-B' } },
    { id: 'child-A', header: { id: 'child-A', parentSession: 'root-A' } },
    { id: 'child-B', header: { id: 'child-B', parentSession: 'root-B' } },
  ]
  const childMap = {
    'root-A': [{ kind: 'child', id: 'a1', label: '信息收集', activity: 'running', parentId: 'root-A', mode: 'child' }],
    'root-B': [
      { kind: 'child', id: 'b1', label: '漏洞利用', activity: 'running', parentId: 'root-B', mode: 'child' },
      { kind: 'child', id: 'b2', label: '资产梳理', activity: 'idle', parentId: 'root-B', mode: 'child' },
    ],
  }
  const ctxGet = (name) => {
    if (name === 'subagents') return { listDescendants: async (rootId) => childMap[rootId] || [] }
    if (name === 'sessions') return { list: () => sessionsList }
    return undefined
  }
  const { handler } = makeServerCtx({
    redteam: { root: join(tmpdir(), 'rt-host-agents-' + process.pid) },
    get: ctxGet,
  })

  let r = await callApi(handler, { op: 'agentsStatus', session: 'child-A' })
  ok(r.status === 200 && r.body.ok === true, '带 session（子智能体会话）的 agentsStatus 正常')
  ok(r.body.used === 1 && r.body.total_children === 1, '只统计解析到的根会话 root-A（在跑 1 / 子会话 1）')
  ok(r.body.root_session === 'root-A' && r.body.scope === 'session', '沿 parentSession 解析到根会话 root-A')
  ok(r.body.global && r.body.global.used === 2 && r.body.global.total_children === 3, '保留 global 字段（全局在跑 2 / 子会话 3）')
  ok(r.body.free === 2 && /当前会话/.test(r.body.note) && /全局另有 1 个/.test(r.body.note), '剩余名额按当前会话算，note 说明全局另有 1 个')

  r = await callApi(handler, { op: 'agentsStatus', session: 'root-B' })
  ok(r.body.used === 1 && r.body.total_children === 2, '根会话 root-B：在跑 1（另有 1 个 idle 子会话不计占用）')

  r = await callApi(handler, { op: 'agentsStatus' })
  ok(r.body.used === 2 && r.body.scope === 'global' && r.body.root_session === null, '不带 session：保持全局口径（兼容旧调用）')
  ok(/按全局统计/.test(r.body.note), '全局口径在 note 里明确标注')
  ok(r.body.global && r.body.global.used === 2, '全局调用仍带 global 字段')

  r = await callApi(handler, { op: 'agentsStatus', session: 'ghost' })
  ok(r.body.root_session === 'ghost' && r.body.used === 0 && /不在 sessions 注册表/.test(r.body.note), '未知会话按 0 统计并明确提示')
  r = await callApi(handler, { op: 'agentsStatus', session: { bad: 1 } })
  ok(r.body.ok === false && /session 必须是字符串/.test(r.body.error), 'session 非字符串被拒')
}

/* ══════════════════════════════════════════════════════════════════════════
   F9：skillCatalog items 带 issues
   ══════════════════════════════════════════════════════════════════════════ */
console.log('\n— F9 skillCatalog items 带 issues')
{
  const tmp = mkdtempSync(join(tmpdir(), 'rt-skill-'))
  const envName = 'REDTEAM_UI_TEST_MISSING_KEY'
  delete process.env[envName]
  const skillPath = join(tmp, 'broken-skill.md')
  const content = '# broken\n\n使用 process.env.' + envName + ' 作为必需环境变量。\n'
  writeFileSync(skillPath, content, 'utf8')
  const summary = {
    name: 'broken-skill', description: '【侦察】缺 key 的技能', whenToUse: '测试',
    provider: 'redteam', source: 'plugin',
    resourceBase: { kind: 'directory', path: tmp },
    invocation: { modelInvocable: true, userInvocable: true },
  }
  const skills = {
    list: async () => [summary],
    get: async (name) => ({
      name, description: summary.description, whenToUse: summary.whenToUse,
      provider: summary.provider, source: summary.source, path: skillPath, content,
    }),
  }
  const { handler } = makeServerCtx({ skills })
  const r = await callApi(handler, { op: 'skillCatalog', refresh: true })
  ok(r.status === 200 && r.body.ok === true, 'skillCatalog 正常返回')
  const item = r.body.items && r.body.items[0]
  ok(item && item.availability === 'broken', '缺环境变量的技能判为 broken')
  ok(Array.isArray(item.issues) && item.issues.length > 0, 'items[] 带 issues（以前只有 availability.broken 里有）')
  const issue = (item.issues || []).find((x) => x.kind === 'env-missing' && String(x.detail).includes(envName))
  ok(issue !== undefined, 'issues 含缺失环境变量的具体原因')
  ok(issue && typeof issue.fix === 'string' && issue.fix.length > 0, 'issues 含修复方法 fix')
  ok(r.body.availability && r.body.availability.broken.length === 1
    && r.body.availability.broken[0].issues.length === item.issues.length, 'availability.broken 原字段保持兼容')
  ok(item.problems.length > 0 && item.needs_user.includes('环境变量 ' + envName), 'problems / needs_user 仍照常下发')
  rmSync(tmp, { recursive: true, force: true })
}

/* ══════════════════════════════════════════════════════════════════════════
   F10：重启脚本与 bundle 登记提示
   ══════════════════════════════════════════════════════════════════════════ */
console.log('\n— F10 重启脚本健壮性')
{
  ok(RESTART_SCRIPT_NAME === 'restart-dsh-web.cjs', '重启脚本文件名是 .cjs（避免 type=module 下 .sh 被 Node 拒绝）')
  const indexSrc = readFileSync(indexPath, 'utf8')
  ok(!indexSrc.includes('restart-dsh-web.sh'), 'host 不再生成 .sh 重启脚本')
  ok(indexSrc.includes('RESTART_SCRIPT_NAME') && indexSrc.includes("restartChild.on('error'"), 'applyUpdate 给重启脚本 spawn 挂 error 监听')
  ok(/restartChild\.on\('exit'/.test(indexSrc), 'applyUpdate 给重启脚本 spawn 挂 exit 监听')
  ok(indexSrc.includes('process.execArgv') && indexSrc.includes('CFG.execArgv'), 'applyUpdate 把 process.execArgv 传给新进程')
  ok(/if \(!scriptFailed\) process\.exit\(0\)/.test(indexSrc), '重启脚本启动失败时不退出旧进程（避免直接宕机）')
  ok(bundleRegistrationNote('failed', 'dsh-redteam-mode').includes('dsh.profile.bundles')
    && bundleRegistrationNote('failed', 'dsh-redteam-mode').includes('可能不会自动加载'), 'bundleRegistered=failed 有明确警示')
  ok(bundleRegistrationNote('added', 'dsh-redteam-mode').includes('已把')
    && bundleRegistrationNote('present', 'dsh-redteam-mode') === '', 'added / present 说明正确')
  ok(indexSrc.includes('bundleRegistrationNote(result.bundleRegistered'), 'updateApply 响应的 note 里带 bundle 登记结果')

  const tmp = mkdtempSync(join(tmpdir(), 'rt-restart-'))
  const runScript = (scriptPath) => {
    try {
      execFileSync(process.execPath, [scriptPath], { timeout: 20000, stdio: 'pipe' })
      return 0
    } catch (error) {
      return error.status === undefined || error.status === null ? 1 : error.status
    }
  }

  /* ① 新进程立即以非 0 退出：必须记录日志 + 非 0 退出，不能误导为成功 */
  const log1 = join(tmp, 'update1.log')
  const script1 = join(tmp, 'restart-test1.cjs')
  writeFileSync(script1, restartScript(999999, 0, process.execPath, ['-e', 'process.exit(3)'], log1, tmp, ['--no-warnings']), 'utf8')
  const code1 = runScript(script1)
  const text1 = readFileSync(log1, 'utf8')
  ok(code1 === 1, '新进程立即异常退出时脚本以非 0 退出')
  ok(text1.includes('启动后立即退出') && text1.includes('code=3'), '日志记录新进程退出码')
  ok(text1.includes('--no-warnings'), 'execArgv 随 argv 一起传给新进程（日志可见）')
  ok(!text1.includes('视为启动成功'), '异常退出时不写"启动成功"')

  /* ② 命令不存在：spawn error 不丢诊断，也不能写"已拉起/成功" */
  const log2 = join(tmp, 'update2.log')
  const script2 = join(tmp, 'restart-test2.cjs')
  writeFileSync(script2, restartScript(999999, 0, join(tmp, 'no-such-command-xyz'), [], log2, tmp, []), 'utf8')
  const code2 = runScript(script2)
  const text2 = readFileSync(log2, 'utf8')
  ok(code2 === 1, '命令不存在时脚本以非 0 退出')
  ok(text2.includes('拉起新进程失败') && !text2.includes('视为启动成功'), 'spawn error 被记录（不再无条件记"已拉起新进程"）')

  /* ③ 新进程正常退出（code=0）：不报错，日志可辨认 */
  const log3 = join(tmp, 'update3.log')
  const script3 = join(tmp, 'restart-test3.cjs')
  writeFileSync(script3, restartScript(999999, 0, process.execPath, ['-e', 'process.exit(0)'], log3, tmp, []), 'utf8')
  const code3 = runScript(script3)
  const text3 = readFileSync(log3, 'utf8')
  ok(code3 === 0 && text3.includes('新进程已退出（code=0）'), '新进程正常退出（code=0）按正常处理')

  rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n通过 ${pass}/${pass + fail}`)
process.exit(fail === 0 ? 0 : 1)
