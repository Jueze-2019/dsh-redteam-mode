/**
 * P0 回归测试（工具层）：评分门槛 / preflight / SOCKS5 探针 / batch 裁剪 /
 * agent_slot 并发记账 / 文件源路径根。
 *
 * 对应 v0.16.4 审计确认的高危与中危问题：
 *   H-1 score_hit 解析优先级与 store 不一致导致账号/边界门槛可绕过；
 *   H-2 preflight include 必崩 + include 语义 + 无关技能误判 + .env export 解析；
 *   H-3 socks5Probe 对端关闭时永久挂起；
 *   H-4 redteam_batch 绕过 profile 裁剪；
 *   M-2 边界门槛接受 entry_kind 未声明或非 active 的隧道；
 *   M-4 账号 host:port 误拒；
 *   M-5 agent_slot 占用低估 / release 无 key 清空全部 / 无关子代理误释放；
 *   M-1 maxAgentsNow 读不到 settings.json；
 *   C1 工具层把会话工作目录作为源文件允许根传入 store。
 *
 * 跑法：node packages/redteam-tools/test/p0-regressions.test.mjs
 */
import { register } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

register(new URL(
  'data:text/javascript,export function resolve(s,c,n){if(s==="@deepseek-ai/dsh-tools")return{shortCircuit:true,url:"data:text/javascript,export const defineTool=(t)=>t"};return n(s,c)}',
), import.meta.url)

const { apply } = await import('../lib/index.js')
const { RedteamStore } = await import('../../redteam-store/lib/core.js')

let pass = 0
let fail = 0
const ok = (cond, msg) => {
  if (cond) { pass += 1; console.log('  ✓ ' + msg) } else { fail += 1; console.log('  ✗ ' + msg) }
}

/**
 * 构建一个 profile 作用域的工具表 + 事件监听表。
 * @param profile - 角色 profile。
 * @param store - RedteamStore 实例。
 * @param options - `{ sessions, children, workingDirectory, skills, redteamMode, subagents }`。
 */
function makeTools(profile, store, options = {}) {
  const tools = new Map()
  const handlers = new Map()
  const sessions = options.sessions || []
  const children = options.children || []
  const subagents = options.subagents || {
    listDescendants: async () => children,
    listChildren: async () => children,
  }
  const ctx = {
    redteam: store,
    tools: { register: (tool) => tools.set(tool.name, tool) },
    on: (event, listener) => handlers.set(event, listener),
    get: (name) => {
      if (name === 'subagents') return subagents
      if (name === 'sessions') {
        return {
          list: () => sessions,
          get: (id) => sessions.find((s) => s && String(s.id) === String(id)),
        }
      }
      if (name === 'workingDirectory') return options.workingDirectory
      if (name === 'skills') return options.skills
      if (name === 'redteamMode') return options.redteamMode
      return undefined
    },
  }
  apply(ctx, { profile })
  return { tools, handlers, children, sessions }
}

async function call(tools, name, args, exec) {
  const tool = tools.get(name)
  if (tool === undefined) throw new Error('tool not registered: ' + name)
  const raw = await tool.execute(args, exec || { agent: { session: { id: 'p0-main', header: { id: 'p0-main' } } } })
  return typeof raw === 'string' ? JSON.parse(raw) : raw
}

const root = mkdtempSync(join(tmpdir(), 'rt-p0-tools-'))
const outside = mkdtempSync(join(tmpdir(), 'rt-p0-tools-out-'))
const savedEnv = {
  DSH_HOME: process.env.DSH_HOME,
  FOFA_KEY: process.env.FOFA_KEY,
  REDTEAM_VPS_KEY: process.env.REDTEAM_VPS_KEY,
  REDTEAM_VPS_HOST: process.env.REDTEAM_VPS_HOST,
}
try {
  /* ════════════════════════════════════════════════════════════════════
     一、H-1 / M-2 / M-4：score_hit 门槛与 store 解析一致
     ════════════════════════════════════════════════════════════════════ */
  console.log('— H-1/M-2/M-4 score_hit：解析优先级、边界门槛、账号 host:port')
  const store = new RedteamStore(join(root, 'store1'))
  const id = store.openEngagement('P0 工具回归').id
  const { tools } = makeTools('all', store)
  const p = store.listScorePoints(id).items
  const pointOf = (code) => p.find((x) => x.code === code)
  const webApp = pointOf('web-app')
  const boundaryLogical = pointOf('boundary-logical')
  const terminal = pointOf('terminal-access')
  ok(webApp !== undefined && boundaryLogical !== undefined && terminal !== undefined, '得分点 web-app / boundary-logical / terminal-access 存在')

  const tNull = store.addTunnel(id, { kind: 'socks5', listen: '127.0.0.1:1181', reach: '10.0.0.0/8' })
  const tOk = store.addTunnel(id, { kind: 'socks5', listen: '127.0.0.1:1182', entry_kind: 'target-http', reach: '10.0.0.0/8' })
  const tDown = store.addTunnel(id, { kind: 'socks5', listen: '127.0.0.1:1183', entry_kind: 'target-http', reach: '10.0.0.0/8' })
  store.updateTunnel(id, tDown.id, { status: 'down' })
  const boundaryOf = (tunnelId) => ({
    entry_zone: 'internet', target_zone: 'intranet', isolation: 'firewall',
    target_asset: '10.9.2.10:80', tunnel_id: tunnelId,
  })

  const bypassAcct = await call(tools, 'redteam_score_hit', {
    engagement: id, code: 'terminal-access', point_id: webApp.id,
    target: 'http://acct.example:8080/admin', evidence: '未登录账号绕过测试', points: 50,
  })
  ok(bypassAcct.ok === false && /账号类得分必须绑定有效登录/.test(bypassAcct.error || ''),
    'code 与 point_id 冲突时按 point_id 校验：账号类仍要求 access_id（不能绕过）')

  const bypassBoundary = await call(tools, 'redteam_score_hit', {
    engagement: id, code: 'terminal-access', point_id: boundaryLogical.id,
    target: '10.9.7.1', evidence: '未给 boundary 绕过', points: 1000,
  })
  ok(bypassBoundary.ok === false && /边界突破必须提供 boundary 对象/.test(bypassBoundary.error || ''),
    'code 与 point_id 冲突时按 point_id 校验：边界类仍要求 boundary 对象（不能绕过）')

  const nameOnly = await call(tools, 'redteam_score_hit', {
    engagement: id, point_name: boundaryLogical.name, target: '10.9.1.2', evidence: '只用 point_name', points: 1000,
  })
  ok(nameOnly.ok === false && /边界突破必须提供 boundary 对象/.test(nameOnly.error || ''),
    '仅用 point_name 命中边界得分点也走边界门槛')

  const legitNull = await call(tools, 'redteam_score_hit', {
    engagement: id, code: 'boundary-logical', target: '10.9.2.1', evidence: 'legit=null 隧道', points: 1000,
    boundary: boundaryOf(tNull.id),
  })
  ok(legitNull.ok === false && /entry_kind|待确认/.test(legitNull.error || ''),
    '边界门槛：entry_kind 未声明（legit=null，待确认）的隧道被拒绝')

  const downTunnel = await call(tools, 'redteam_score_hit', {
    engagement: id, code: 'boundary-logical', target: '10.9.2.2', evidence: 'down 隧道', points: 1000,
    boundary: boundaryOf(tDown.id),
  })
  ok(downTunnel.ok === false && /不是 active/.test(downTunnel.error || ''),
    '边界门槛：非 active 隧道被拒绝')

  const boundaryOk = await call(tools, 'redteam_score_hit', {
    engagement: id, code: 'boundary-logical', target: '10.9.2.3', evidence: '经 target-http 隧道进入内网', points: 1000,
    boundary: boundaryOf(tOk.id),
  })
  ok(boundaryOk.ok === true && boundaryOk.point_id === boundaryLogical.id,
    '边界门槛：legit=true 且 active 的目标侧隧道可通过')

  const accessNoPort = store.addAccess(id, { host: '10.9.8.1', username: 'admin', method: 'web', privilege: '管理员' })
  const acctNoPort = await call(tools, 'redteam_score_hit', {
    engagement: id, code: 'web-app', target: 'http://10.9.8.1:8080/admin', evidence: '后台管理员可登录',
    access_id: accessNoPort.id, points: 50,
  })
  ok(acctNoPort.ok === true, '账号门槛：access.host 不带端口与 target 带端口视为一致（不再误拒）')

  const accessWithPort = store.addAccess(id, { host: '10.9.8.2:8080', username: 'admin2', method: 'web', privilege: '管理员' })
  const acctWithPort = await call(tools, 'redteam_score_hit', {
    engagement: id, code: 'web-app', target: 'http://10.9.8.2:8080/admin', evidence: '后台管理员可登录',
    access_id: accessWithPort.id, points: 50,
  })
  ok(acctWithPort.ok === true, '账号门槛：双方都带端口且一致时通过')

  const accessWrongPort = store.addAccess(id, { host: '10.9.8.3:8080', username: 'admin3', method: 'web', privilege: '管理员' })
  const acctWrongPort = await call(tools, 'redteam_score_hit', {
    engagement: id, code: 'web-app', target: 'http://10.9.8.3:9090/admin', evidence: '后台管理员可登录',
    access_id: accessWrongPort.id, points: 50,
  })
  ok(acctWrongPort.ok === false && /端口.*不一致/.test(acctWrongPort.error || ''),
    '账号门槛：双方都带端口但端口不同仍被拒绝')

  const pointIdWins = await call(tools, 'redteam_score_hit', {
    engagement: id, code: 'boundary-logical', point_id: terminal.id,
    target: 'pc-001', evidence: 'point_id 优先：按 terminal-access 记分', points: 10,
  })
  ok(pointIdWins.ok === true && pointIdWins.point_id === terminal.id,
    'code 与 point_id 冲突时按 point_id 落库，且不误用 code 的门槛')

  const orphan = await call(tools, 'redteam_score_hit', {
    engagement: id, point_id: 999999, target: '10.9.7.3', evidence: '不存在的 point_id',
  })
  ok(orphan.ok === false && /point_id=999999 不存在/.test(orphan.error || ''),
    '显式 point_id 不存在时直接报错，不写孤儿命中')

  const sessions = await call(tools, 'redteam_sessions', { engagement: id })
  const sessionTunnel = (sessions.tunnels || []).find((t) => t.id === tOk.id)
  ok(sessionTunnel !== undefined && sessionTunnel.auth_status === 'not-needed'
    && sessionTunnel.auth_mode === 'none' && sessionTunnel.auth_required === false,
    'redteam_sessions：隧道返回 auth_mode / auth_required / auth_status')

  store.importBundle(id, { assets: [{ ip: '10.9.9.9', scope: 'external' }] })
  const hostAsset = store.listAssets(id, { ip: '10.9.9.9' }).items[0]
  await call(tools, 'redteam_host', { engagement: id, op: 'update', asset_id: hostAsset.id, status: 'blocked', access: 'user' })
  const cov = store.getHostCoverage(id, hostAsset.id)
  ok(cov && cov.status === 'blocked', 'redteam_host op=update：status 不再被静默忽略')

  /* ════════════════════════════════════════════════════════════════════
     二、H-2 preflight：include / 红队技能范围 / .env export 解析
     ════════════════════════════════════════════════════════════════════ */
  console.log('\n— H-2 preflight：include 不崩、范围正确、.env export 解析')
  const dshHome = join(root, 'dsh-home')
  const pluginRoot = join(root, 'plugin-skills')
  mkdirSync(join(dshHome, 'skills'), { recursive: true })
  mkdirSync(pluginRoot, { recursive: true })
  writeFileSync(join(pluginRoot, 'fofa-recon.md'), 'KEY = os.environ["FOFA_KEY"]\n', 'utf8')
  writeFileSync(join(pluginRoot, 'good-skill.md'), '# 不需要外部资源\n', 'utf8')
  writeFileSync(join(dshHome, 'skills', 'home-skill.md'), '# 不需要外部资源\n', 'utf8')
  const vpsKey = join(root, 'vps-id_rsa')
  writeFileSync(vpsKey, 'FAKE-KEY', 'utf8')
  process.env.DSH_HOME = dshHome
  process.env.REDTEAM_VPS_KEY = vpsKey
  process.env.REDTEAM_VPS_HOST = 'root@example.invalid'
  delete process.env.FOFA_KEY

  const skillDefs = new Map([
    ['fofa-recon', { name: 'fofa-recon', description: '【侦察】FOFA 测绘', path: join(pluginRoot, 'fofa-recon.md'), content: 'KEY = os.environ["FOFA_KEY"]\n' }],
    ['good-skill', { name: 'good-skill', description: '【侦察】可用的红队技能', path: join(pluginRoot, 'good-skill.md'), content: '# 不需要外部资源\n' }],
    ['home-skill', { name: 'home-skill', description: '旧副本技能（无【】前缀，但在 $DSH_HOME/skills）', path: join(dshHome, 'skills', 'home-skill.md'), content: '# 不需要外部资源\n' }],
    ['unrelated', { name: 'unrelated', description: 'DSH docs unrelated skill', path: '/tmp/redteam-unrelated-doc.md', content: 'KEY = os.environ["UNRELATED_KEY"]\n' }],
  ])
  const skillList = [
    { name: 'fofa-recon', description: skillDefs.get('fofa-recon').description, resourceBase: { kind: 'directory', path: pluginRoot } },
    { name: 'good-skill', description: skillDefs.get('good-skill').description, resourceBase: { kind: 'directory', path: pluginRoot } },
    { name: 'home-skill', description: skillDefs.get('home-skill').description, resourceBase: { kind: 'directory', path: join(dshHome, 'skills') } },
    { name: 'unrelated', description: skillDefs.get('unrelated').description, resourceBase: { kind: 'directory', path: '/tmp' } },
  ]
  const skillsStub = {
    list: async () => skillList,
    get: async (name) => skillDefs.get(name) || { name, content: '', path: null },
  }
  const preTools = makeTools('all', store, { skills: skillsStub, sessions: [] }).tools
  const preExec = { agent: { session: { id: 'p0-preflight', header: { id: 'p0-preflight' } } } }

  const incGood = await call(preTools, 'redteam_preflight', { include: 'good-skill' }, preExec)
  ok(incGood.ok !== undefined && incGood.error === undefined, 'preflight include 不再抛 ReferenceError')
  ok(incGood.all_checked && incGood.all_checked.total === 1 && incGood.broken.length === 0
    && incGood.available.includes('good-skill'),
    'preflight include=good-skill：只检查这一项（1 项，无 broken）')
  ok(Array.isArray(incGood.include && incGood.include.unknown) && incGood.include.unknown.length === 0,
    'preflight include：已知技能 unknown 为空')

  const incUnknown = await call(preTools, 'redteam_preflight', { include: 'good-skill,nope' }, preExec)
  ok(incUnknown.ok === false && incUnknown.include && incUnknown.include.unknown[0] === 'nope',
    'preflight include 含未知技能：列出 include.unknown 且 ok=false')
  ok(incUnknown.all_checked && incUnknown.all_checked.total === 1, 'preflight include 含未知技能：只检查存在的那个')

  const incUnrelated = await call(preTools, 'redteam_preflight', { include: 'unrelated' }, preExec)
  ok(incUnrelated.all_checked && incUnrelated.all_checked.total === 1
    && incUnrelated.broken.length === 1 && incUnrelated.broken[0].name === 'unrelated',
    'preflight 显式 include 非红队技能：按名字精确检查（不再被红队过滤排除）')

  const defNoEnv = await call(preTools, 'redteam_preflight', {}, preExec)
  ok(defNoEnv.all_checked && defNoEnv.all_checked.total === 3,
    'preflight 省略 include：只检查 3 个红队技能（unrelated 不参与，all_checked.total=' + (defNoEnv.all_checked && defNoEnv.all_checked.total) + '）')
  ok(defNoEnv.broken.length === 1 && defNoEnv.broken[0].name === 'fofa-recon'
    && !defNoEnv.broken.some((x) => x.name === 'unrelated'),
    'preflight 省略 include：只有缺 key 的红队技能进 broken，无关坏技能不拖垮 ok')
  ok(defNoEnv.available.includes('home-skill'), 'preflight：$DSH_HOME/skills 下无【】前缀的技能也纳入红队范围')

  writeFileSync(join(dshHome, '.env'), 'export FOFA_KEY=test-key-1234\n', 'utf8')
  const withEnv = await call(preTools, 'redteam_preflight', {}, preExec)
  ok(withEnv.ok === true && withEnv.broken.length === 0,
    'preflight：.env 的 export KEY=... 能解析（FOFA_KEY 已配置，ok=true）')
  ok(withEnv.onboarding && withEnv.onboarding.configured.env_file.keys.includes('FOFA_KEY'),
    'preflight：env_file.keys 列出 export 风格的 FOFA_KEY')
  ok(withEnv.onboarding && withEnv.onboarding.complete === true, 'preflight：全量红队技能可用且缺失项补齐后 onboarding.complete=true')

  const emptyPre = makeTools('all', store, {
    skills: { list: async () => [], get: async () => undefined }, sessions: [],
  }).tools
  const zero = await call(emptyPre, 'redteam_preflight', {}, preExec)
  ok(zero.ok === false && zero.all_checked && zero.all_checked.total === 0
    && zero.onboarding && zero.onboarding.complete === false,
    'preflight：一项红队技能都没检查到时不算就绪（ok=false / onboarding.complete=false）')

  /* ════════════════════════════════════════════════════════════════════
     三、H-4 redteam_batch 遵守 profile 裁剪
     ════════════════════════════════════════════════════════════════════ */
  console.log('\n— H-4 redteam_batch：按 profile 允许的 kind 执行')
  const batchStore = new RedteamStore(join(root, 'store-batch'))
  const bid = batchStore.openEngagement('P0 批量权限').id
  const recon = makeTools('recon', batchStore)
  ok(recon.tools.has('redteam_batch') && !recon.tools.has('redteam_asset_assess') && !recon.tools.has('redteam_vuln_add'),
    'profile=recon：redteam_batch 在，单条 assess/vuln_add 被裁')
  const reconAssess = await call(recon.tools, 'redteam_batch', {
    engagement: bid, kind: 'assess', items: [{ ip: '10.9.3.1', priority: 'high', potential: 'web-app', reason: 'bypass' }],
  })
  ok(reconAssess.ok === false && /裁剪/.test(reconAssess.error || ''),
    'profile=recon：redteam_batch kind=assess 被拒绝')
  const reconVulns = await call(recon.tools, 'redteam_batch', {
    engagement: bid, kind: 'vulns', items: [{ title: 'bypass-vuln', severity: 'high', target: 'http://10.9.3.1', evidence: 'x' }],
  })
  ok(reconVulns.ok === false && /裁剪/.test(reconVulns.error || ''),
    'profile=recon：redteam_batch kind=vulns 被拒绝（不能通过 batch 写漏洞）')
  const reconAssets = await call(recon.tools, 'redteam_batch', {
    engagement: bid, kind: 'assets', items: [{ ip: '10.9.3.1', provenance: 'active', tool: 'manual' }],
  })
  ok(reconAssets.ok === true && reconAssets.accepted === 1, 'profile=recon：redteam_batch kind=assets 允许')
  ok(batchStore.listVulns(bid).items.length === 0 && batchStore.listHttpEvidence(bid).length === 0,
    'profile=recon：被拒的 assess/vulns 没有落库')

  const internalRecon = makeTools('internal-recon', batchStore)
  ok(internalRecon.tools.has('redteam_batch') && !internalRecon.tools.has('redteam_vuln_add')
    && !internalRecon.tools.has('redteam_http_evidence_add'),
    'profile=internal-recon：redteam_batch 在，vuln_add/http_evidence_add 被裁')
  const irVulns = await call(internalRecon.tools, 'redteam_batch', {
    engagement: bid, kind: 'vulns',
    items: [{ title: 'bypass-vuln2', severity: 'critical', target: 'http://10.9.3.2', evidence: 'x', request: 'GET / HTTP/1.1\nHost: x' }],
  })
  ok(irVulns.ok === false && /裁剪/.test(irVulns.error || ''),
    'profile=internal-recon：redteam_batch kind=vulns 被拒绝（同时不能绕过 HTTP 证据裁剪）')
  ok(batchStore.listVulns(bid).items.length === 0 && batchStore.listHttpEvidence(bid).length === 0,
    'profile=internal-recon：vulns/HTTP 证据都没有落库')
  const irAssess = await call(internalRecon.tools, 'redteam_batch', {
    engagement: bid, kind: 'assess', items: [{ ip: '10.9.3.1', priority: 'medium' }],
  })
  ok(irAssess.ok === true && irAssess.assessed === 1, 'profile=internal-recon：assess 本身未裁剪，batch assess 仍可用')

  const vulnScan = makeTools('vuln-scan', batchStore)
  ok(vulnScan.tools.has('redteam_batch') && !vulnScan.tools.has('redteam_asset_assess') && vulnScan.tools.has('redteam_vuln_add'),
    'profile=vuln-scan：batch 在，assess 被裁，vuln_add 可用')
  const vsAssess = await call(vulnScan.tools, 'redteam_batch', {
    engagement: bid, kind: 'assess', items: [{ ip: '10.9.3.1', priority: 'high' }],
  })
  ok(vsAssess.ok === false && /裁剪/.test(vsAssess.error || ''), 'profile=vuln-scan：redteam_batch kind=assess 被拒绝')
  const assetRow = batchStore.listAssets(bid, { ip: '10.9.3.1' }).items[0]
  const vsVulns = await call(vulnScan.tools, 'redteam_batch', {
    engagement: bid, kind: 'vulns',
    items: [{ title: 'scan-ok', severity: 'high', asset_id: assetRow.id, target: 'http://10.9.3.1', evidence: 'x', request: 'GET / HTTP/1.1\nHost: x' }],
  })
  ok(vsVulns.ok === true && vsVulns.inserted === 1 && typeof vsVulns.results[0].http_evidence_id === 'number',
    'profile=vuln-scan：kind=vulns 正常写入并保存 HTTP 证据')
  ok(batchStore.listVulns(bid).items.length === 1 && batchStore.listHttpEvidence(bid).length === 1,
    'profile=vuln-scan：漏洞与 HTTP 证据各 1 条')

  const exploit = makeTools('exploit', batchStore)
  const exAssess = await call(exploit.tools, 'redteam_batch', {
    engagement: bid, kind: 'assess', items: [{ ip: '10.9.3.1', priority: 'high' }],
  })
  ok(exAssess.ok === false && /裁剪/.test(exAssess.error || ''), 'profile=exploit：redteam_batch kind=assess 被拒绝')

  /* ════════════════════════════════════════════════════════════════════
     四、M-1 / M-5 agent_slot 并发记账
     ════════════════════════════════════════════════════════════════════ */
  console.log('\n— M-1/M-5 agent_slot：settings 生效、占用不低估、release 只放最早、start/end 精准释放')
  const slotStore = new RedteamStore(join(root, 'store-slot'))
  const slotChildren = []
  const slotSessions = [
    { id: 'slot-root', header: { id: 'slot-root', agentPreset: 'redteam' } },
    { id: 'slot-worker-1', header: { id: 'slot-worker-1', parentSession: 'slot-root', agentPreset: 'redteam-worker' } },
    { id: 'slot-fork-1', header: { id: 'slot-fork-1', parentSession: 'slot-root', agentPreset: 'redteam' } },
  ]
  const slot = makeTools('all', slotStore, { children: slotChildren, sessions: slotSessions })
  ok(typeof slot.handlers.get('subagent/start') === 'function' && typeof slot.handlers.get('subagent/end') === 'function',
    'subagent/start 与 subagent/end 监听器都已注册')
  const slotExec = (sessionId) => ({ agent: { session: { id: sessionId, header: { id: sessionId } } } })
  writeFileSync(join(slotStore.root, 'settings.json'), JSON.stringify({ maxAgents: 5 }, null, 2), 'utf8')
  const st5 = await call(slot.tools, 'redteam_agent_slot', { action: 'status' }, slotExec('slot-root'))
  ok(st5.max === 5, 'agent_slot：读取 settings.json 的并发上限（max=' + st5.max + '，不再恒为默认 3）')
  writeFileSync(join(slotStore.root, 'settings.json'), JSON.stringify({ maxAgents: 3 }, null, 2), 'utf8')

  const sa1 = await call(slot.tools, 'redteam_agent_slot', { action: 'acquire', label: 'A' }, slotExec('slot-root'))
  const sa2 = await call(slot.tools, 'redteam_agent_slot', { action: 'acquire', label: 'B' }, slotExec('slot-root'))
  const sa3 = await call(slot.tools, 'redteam_agent_slot', { action: 'acquire', label: 'C' }, slotExec('slot-root'))
  ok(sa1.ok && sa2.ok && sa3.ok && sa3.used === 3 && sa3.free === 0, 'agent_slot：三次预留后 used=3 / free=0')
  const relNoKey = await call(slot.tools, 'redteam_agent_slot', { action: 'release' }, slotExec('slot-root'))
  ok(relNoKey.ok === true && relNoKey.released === true && relNoKey.reservations.length === 2
    && relNoKey.used === 2 && relNoKey.free === 1,
    'agent_slot release 不带 key：只释放最早一条（剩 2 条，used=2）')
  ok(relNoKey.reservations.some((r) => r.key === sa2.slot) && relNoKey.reservations.some((r) => r.key === sa3.slot),
    'agent_slot release 不带 key：保留的是后两条预留')
  await call(slot.tools, 'redteam_agent_slot', { action: 'release' }, slotExec('slot-root'))
  await call(slot.tools, 'redteam_agent_slot', { action: 'release' }, slotExec('slot-root'))

  /* 2 个已在跑 + max=3：只允许再占 1 个（旧实现 Math.max 会允许占 2 个以上） */
  slotChildren.length = 0
  slotChildren.push(
    { kind: 'child', id: 'live-1', parentId: 'slot-root', depth: 1, activity: 'running', label: 'live-1' },
    { kind: 'child', id: 'live-2', parentId: 'slot-root', depth: 1, activity: 'running', label: 'live-2' },
  )
  const ob = await call(slot.tools, 'redteam_agent_slot', { action: 'status' }, slotExec('slot-root'))
  ok(ob.used === 2 && ob.free === 1, 'agent_slot：2 个 running 子会话 → used=2 / free=1')
  const ob1 = await call(slot.tools, 'redteam_agent_slot', { action: 'acquire', label: 'D' }, slotExec('slot-root'))
  ok(ob1.ok === true && ob1.used === 3 && ob1.free === 0, 'agent_slot：2 在跑 + 1 预留后 used=3')
  const ob2 = await call(slot.tools, 'redteam_agent_slot', { action: 'acquire', label: 'E' }, slotExec('slot-root'))
  ok(ob2.ok === false && /并发已满/.test(ob2.error || ''),
    'agent_slot：2 在跑 + 1 预留时再 acquire 被拒绝（不再低估占用）')
  slotChildren.length = 0

  const lifeRoot = 'slot-lifecycle-root'
  const lifeSessions = [
    { id: lifeRoot, header: { id: lifeRoot, agentPreset: 'redteam' } },
    { id: 'life-worker', header: { id: 'life-worker', parentSession: lifeRoot, agentPreset: 'redteam-worker' } },
    { id: 'life-fork', header: { id: 'life-fork', parentSession: lifeRoot, agentPreset: 'redteam' } },
  ]
  const lifeChildren = []
  const life = makeTools('all', slotStore, { children: lifeChildren, sessions: lifeSessions })
  const lifeExec = { agent: { session: { id: lifeRoot, header: { id: lifeRoot } } } }
  const la = await call(life.tools, 'redteam_agent_slot', { action: 'acquire', label: 'L-A' }, lifeExec)
  const lb = await call(life.tools, 'redteam_agent_slot', { action: 'acquire', label: 'L-B' }, lifeExec)
  ok(la.ok && lb.ok, 'agent_slot：lifecycle 场景先占 2 个预留')
  life.handlers.get('subagent/start')({ id: 'life-worker', parentSessionId: lifeRoot })
  let lifeSt = await call(life.tools, 'redteam_agent_slot', { action: 'status' }, lifeExec)
  ok(lifeSt.reservations.length === 1 && lifeSt.reservations[0].key === lb.slot,
    'subagent/start（worker）：启动即消耗最早一条预留，避免 running+预留双算')
  lifeChildren.push({ kind: 'child', id: 'life-worker', parentId: lifeRoot, depth: 1, activity: 'running', label: 'worker' })
  lifeSt = await call(life.tools, 'redteam_agent_slot', { action: 'status' }, lifeExec)
  ok(lifeSt.used === 2 && lifeSt.running_from_registry === 1 && lifeSt.reservations.length === 1,
    'agent_slot：1 个 worker 在跑 + 1 条预留 → used=2（不双算也不低估）')
  lifeChildren.length = 0
  life.handlers.get('subagent/end')({ id: 'life-worker', parentSessionId: lifeRoot })
  lifeSt = await call(life.tools, 'redteam_agent_slot', { action: 'status' }, lifeExec)
  ok(lifeSt.reservations.length === 1 && lifeSt.reservations[0].key === lb.slot,
    'subagent/end（已 start 的 worker）：按记录清理，不误删其它预留')

  life.handlers.get('subagent/start')({ id: 'life-fork', parentSessionId: lifeRoot })
  lifeSt = await call(life.tools, 'redteam_agent_slot', { action: 'status' }, lifeExec)
  ok(lifeSt.reservations.length === 1, 'subagent/start（fork/非 worker）：不消耗并发预留')
  life.handlers.get('subagent/end')({ id: 'life-fork', parentSessionId: lifeRoot })
  lifeSt = await call(life.tools, 'redteam_agent_slot', { action: 'status' }, lifeExec)
  ok(lifeSt.reservations.length === 1, 'subagent/end（fork/非 worker）：结束也不消耗预留')

  life.handlers.get('subagent/end')({ id: 'ghost-child', parentSessionId: lifeRoot })
  lifeSt = await call(life.tools, 'redteam_agent_slot', { action: 'status' }, lifeExec)
  ok(lifeSt.reservations.length === 0 && lifeSt.used === 0,
    'subagent/end（无 start 记录的旧版/手工路径）：兜底释放最早一条预留')

  /* ════════════════════════════════════════════════════════════════════
     五、H-3 SOCKS5 探针对端关闭时不再挂起
     ════════════════════════════════════════════════════════════════════ */
  console.log('\n— H-3 socks5Probe：对端 accept 后立即断开时必须快速返回')
  const server = createServer((socket) => { socket.destroy() })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const started = Date.now()
  let probe
  try {
    probe = await Promise.race([
      call(tools, 'redteam_pivot_probe', {
        engagement: id, listen: '127.0.0.1:' + port, targets: ['10.0.0.1:80'], timeoutMs: 1500,
      }),
      new Promise((resolve) => setTimeout(() => resolve({ __timeout: true }), 4000)),
    ])
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
  const elapsed = Date.now() - started
  ok(probe.__timeout !== true, 'socks5Probe：对端关闭后不再永久 pending（' + elapsed + 'ms 内返回）')
  ok(probe.ok === true && probe.reachable === 0 && probe.probes[0] && probe.probes[0].ok === false,
    'socks5Probe：对端提前关闭如实返回不可达')

  /* ════════════════════════════════════════════════════════════════════
     六、C1 工具层：会话工作目录作为源文件允许根
     ════════════════════════════════════════════════════════════════════ */
  console.log('\n— C1 工具层：会话工作目录内文件可读，目录外仍被拒绝')
  const pathStore = new RedteamStore(join(root, 'store-path'))
  const pid = pathStore.openEngagement('P0 路径根').id
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'poc-from-workspace.txt'), 'POC-FROM-WORKSPACE', 'utf8')
  writeFileSync(join(pathStore.dirOf(pid), 'runs', 'shot.png'), 'PNGDATA', 'utf8')
  const outsideFile = join(outside, 'host-secret.txt')
  writeFileSync(outsideFile, 'HOST-SECRET', 'utf8')
  const pathTools = makeTools('all', pathStore, {
    sessions: [], workingDirectory: { get: () => workspace },
  }).tools
  const pathExec = {
    agent: { session: { id: 'p0-path-session', header: { id: 'p0-path-session', cwd: workspace } } },
  }
  const pocFromWs = await call(pathTools, 'redteam_poc_add', {
    title: 'P0 工作目录来源 POC', path: join(workspace, 'poc-from-workspace.txt'), category: 'rce',
  }, pathExec)
  ok(pocFromWs.ok === true && pathStore.getPoc(pocFromWs.code).content === 'POC-FROM-WORKSPACE',
    'redteam_poc_add：会话工作目录内的文件可读取入库（source_roots 已传入 store）')
  const pocOutside = await call(pathTools, 'redteam_poc_add', {
    title: 'P0 目录外 POC', path: outsideFile, category: 'rce',
  }, pathExec)
  ok(pocOutside.ok === false && /outside allowed roots|source not found/.test(pocOutside.error || ''),
    'redteam_poc_add：工作目录/ pocs 之外的文件被拒绝')
  const shotRel = await call(pathTools, 'redteam_shot_add', {
    engagement: pid, path: 'runs/shot.png', label: '相对靶标目录',
  }, pathExec)
  ok(shotRel.ok === true, 'redteam_shot_add：靶标目录内相对路径正常')
  const shotOutside = await call(pathTools, 'redteam_shot_add', {
    engagement: pid, path: outsideFile, label: '目录外',
  }, pathExec)
  ok(shotOutside.ok === false && /outside allowed roots|source not found/.test(shotOutside.error || ''),
    'redteam_shot_add：目录外绝对路径被拒绝')
  const afFromWs = await call(pathTools, 'redteam_attack_file_add', {
    engagement: pid, target: '10.0.0.2', name: 'wf.txt', evidence: 'e',
    path: join(workspace, 'poc-from-workspace.txt'),
  }, pathExec)
  ok(afFromWs.ok === true && afFromWs.path && afFromWs.path.includes('/attack-files/'),
    'redteam_attack_file_add：会话工作目录内文件可作为攻击文件来源')
  const afOutside = await call(pathTools, 'redteam_attack_file_add', {
    engagement: pid, target: '10.0.0.2', name: 'out.txt', evidence: 'e', path: outsideFile,
  }, pathExec)
  ok(afOutside.ok === false && /outside allowed roots|source not found/.test(afOutside.error || ''),
    'redteam_attack_file_add：目录外绝对路径被拒绝')
} finally {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
}

console.log(`\n通过 ${pass}/${pass + fail}`)
if (fail > 0) process.exit(1)
