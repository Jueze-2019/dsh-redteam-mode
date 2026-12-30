/**
 * 判定规则的"工具层"回归测试（零依赖）
 *
 * 跑法：node packages/redteam-tools/test/rule-tools.test.mjs
 *
 * store 层的规则（packages/redteam-store/test/rules.test.mjs）之外，这里确认
 * **智能体真正调用的那几个工具**会把规则带到输出里：
 *   · redteam_score_hit 自己注册的账号 → counted=false + warning（不计分）
 *   · redteam_tunnel_add 自己 VPS 上的通道 → legit=false + warning（不算突破）
 *   · redteam_sessions / redteam_tunnel_list 明确暴露 entry_kind 与 legit
 *   · redteam_chain_add 带分时同样遵守自建不计分
 */
import { register } from 'node:module'
register(new URL('data:text/javascript,export function resolve(s,c,n){if(s==="@deepseek-ai/dsh-tools")return{shortCircuit:true,url:"data:text/javascript,export const defineTool=(t)=>t"};return n(s,c)}'), import.meta.url)
const { apply } = await import('../lib/index.js')
const { RedteamStore } = await import('../../redteam-store/lib/core.js')
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const root = mkdtempSync(join(tmpdir(), 'rt-rule-tools-'))
const store = new RedteamStore(root)
store.openEngagement('工具规则测试')
const tools = new Map()
apply({ redteam: store, tools: { register: (t) => tools.set(t.name, t) } })
const call = async (n, a) => JSON.parse(await tools.get(n).execute(a || {}, { agent: { session: { id: 's1' } } }))
let pass = 0
let fail = 0
const ok = (cond, msg) => { if (cond) { pass += 1; console.log(`  ✓ ${msg}`) } else { fail += 1; console.log(`  ✗ ${msg}`) } }

const accessT = (await call('redteam_access_add', { host: 't', username: 'tomcat', method: 'web' })).id
const accessT80 = (await call('redteam_access_add', { host: 't:80', username: 'admin', method: 'web' })).id
const accessT9090 = (await call('redteam_access_add', { host: 't:9090', username: 'u9', method: 'web' })).id
const accessReal = (await call('redteam_access_add', { host: 'real.example:8443', username: 'svc-demo', method: 'web' })).id
const accessApi = (await call('redteam_access_add', { host: 'api.example:8443', username: 'api-admin', method: 'web' })).id
const accessStorage = (await call('redteam_access_add', { host: 'minio.example:9000', username: 'minioadmin', method: 's3' })).id

/* 自己注册的账号：记录但明确不计分 */
const self = await call('redteam_score_hit', { code: 'web-app', points: 50, target: 'http://t/register', evidence: '自建 ztest/1', self_created: true })
ok(self.counted === false && /自己注册|不计分/.test(self.warning || ''), 'score_hit：自建账号 counted=false 且给出原因')
ok(self.summary.achievedPoints === 0 && self.summary.selfCreatedHits === 1, 'score_hit：自建账号不加分，summary 单独计数')

/* 拿到别人已有的账号：照常计分 */
const real = await call('redteam_score_hit', { code: 'web-app', points: 50, target: 'http://t/admin', access_id: accessT, evidence: '普通账号 tomcat/ExamplePass2024（普通档 50，已登录）' })
ok(real.counted === true && real.summary.achievedPoints === 50,
  'score_hit：拿到已有账号照常计分（规则 6 业务系统普通账号 50 分）')

/* 服务封顶：同一资产同一端口只算一次（拿到最高权限账号即拿满） */
const cappedBase = real.summary.achievedPoints
const dup = await call('redteam_score_hit', { code: 'web-app', points: 50, target: 'http://t:80/a', access_id: accessT80, evidence: '普通账号 u2/x（普通档 50，已登录）' })
const dup2 = await call('redteam_score_hit', { code: 'web-app', points: 50, target: 'http://t:80/b', access_id: accessT80, evidence: '普通账号 u3/y（普通档 50，已登录）' })
ok(dup2.counted === false && dup2.capped_by_service === true,
  'score_hit：同一个系统刷第二个账号 → counted=false（按「同一系统只算最高权限一次」）')
ok(/已经拿满|只算一次/.test(dup2.warning || ''), 'score_hit：封顶时把原因写进 warning（智能体据此停止刷账号）')
ok(dup2.summary.achievedPoints === cappedBase, 'score_hit：被顶掉的重复命中不给总分加分（总分不变）')
ok(dup2.service === 't:80', 'score_hit：返回里给出判定用的服务标签')
const better = await call('redteam_score_hit', { code: 'web-app', points: 100, target: 'http://t:80/admin', access_id: accessT80, evidence: '管理员 admin/Admin@2024（管理员档 100，已登录）' })
ok(better.counted === true, 'score_hit：同一系统拿到管理员 → 该条计分（普通账号那几条转为不计分）')
ok(better.summary.achievedPoints === 100,
  `score_hit：同一个系统按最高权限那条算（普通 50 → 管理员 100，不累加）实际 ${better.summary.achievedPoints}`)
const otherPort = await call('redteam_score_hit', { code: 'web-app', points: 50, target: 'http://t:9090/a', access_id: accessT9090, evidence: '普通账号 u9/z（普通档 50，已登录）' })
ok(otherPort.counted === true, 'score_hit：换端口（另一个服务）照常计分')
const dbDup = await call('redteam_score_hit', { code: 'db-credential', points: 50, target: '10.0.0.5:3306', evidence: 'MySQL root/root（管理员档 50）' })
const dbDup2 = await call('redteam_score_hit', { code: 'db-credential', points: 10, target: '10.0.0.5:3306', evidence: 'MySQL app/app（普通档 10）' })
ok(dbDup.counted === true && dbDup2.counted === false, 'score_hit：同一个库刷第二个账号同样封顶')
const board = await call('redteam_score_list', {})
ok(board.summary.serviceCappedHits >= 2 && board.items.some((p) => p.capped > 0),
  'score_list：面板把被封顶的命中单独计数（summary.serviceCappedHits）')
const chain = await call('redteam_attack_chain', {})
ok(chain.totals.serviceCappedHits >= 2 && chain.stages.some((s) => s.scored.some((x) => x.capped === true)),
  'attack_chain：链路里标出被封顶的命中（capped=true）')

/* 隧道：自己 VPS 上的不算突破 */
const t1 = await call('redteam_tunnel_add', { kind: 'socks5', listen: '127.0.0.1:1080', entry: 'my vps', entry_kind: 'self-only' })
ok(t1.legit === false && /self-only/.test(t1.warning || ''), 'tunnel_add：self-only 标注不算突破并给出原因')
const frpCred = await call('redteam_credential_add', { host: '127.0.0.1', username: 'frp-test', secret_type: 'token', secret_value: 'TestOnlyToken' })
const t2 = await call('redteam_tunnel_add', { kind: 'frp', listen: '127.0.0.1:1081', entry: '目标反弹到我的VPS', entry_kind: 'target-outbound', auth_mode: 'token', auth_ref: String(frpCred.id) })
ok(t2.legit === true && t2.auth_status === 'ok', 'tunnel_add：目标反弹 shell + token → 算真隧道且认证完整')
const tNoAuth = await call('redteam_tunnel_add', { kind: 'frp', listen: '127.0.0.1:1089', entry: '无认证 frp', entry_kind: 'target-outbound' })
ok(tNoAuth.ok === false && /必须配置认证/.test(tNoAuth.error || ''), 'tunnel_add：frp 无认证拒绝登记')
const tPublicSuo5 = await call('redteam_tunnel_add', { kind: 'suo5', listen: '0.0.0.0:1088', entry: '公网 suo5', entry_kind: 'target-http' })
ok(tPublicSuo5.ok === false && /必须配置认证/.test(tPublicSuo5.error || ''), 'tunnel_add：公网 suo5 无认证拒绝登记')
const t3 = await call('redteam_tunnel_add', { kind: 'socks5', listen: '127.0.0.1:1082' })
ok(t3.legit === null && /entry_kind/.test(t3.warning || ''), 'tunnel_add：未声明 entry_kind → 待确认并提示补上')

/* 会话总览与隧道列表都要暴露判定 */
const sess = await call('redteam_sessions', {})
ok(sess.totals.tunnelsLegit === 1 && sess.totals.tunnelsSelfOnly === 1, 'sessions：分开统计目标侧通道与自建通道')
ok(sess.tunnels.every((t) => 'legit' in t && 'entry_kind' in t), 'sessions：每条隧道都带 entry_kind / legit')
ok(/不算突破/.test(sess.hint || ''), 'sessions：提示里写清 legit=false 不算突破')
const list = await call('redteam_tunnel_list', {})
/* 注意 Array.join 会把 null 变成空串，所以显式 String() 一下 */
ok(list.items.map((t) => String(t.legit)).join(',') === 'null,true,false',
  'tunnel_list：逐条给出 legit 判定（实际 ' + list.items.map((t) => String(t.legit)).join(',') + '）')

/* vuln_add 带 request 时自动存 HTTP 证据，不再单独调 http_evidence_add */
const vulnWithReq = await call('redteam_vuln_add', { title: '越权读取用户列表', severity: 'high', status: 'confirmed', target: 'http://api.example:8443/api/users', evidence: '返回 200 且含 12000 条姓名/手机号', request: 'GET /api/users HTTP/1.1\nHost: api.example:8443', response: 'HTTP/1.1 200 OK\n\n[...]' })
ok(vulnWithReq.http_evidence_id > 0, 'vuln_add：request 自动保存 HTTP 证据')

/* score_hit 带 command 时自动生成动作记录，不再单独调 chain_add */
const stepSelf = await call('redteam_score_hit', { code: 'web-app', target: 'http://self.example:8443/admin', evidence: '自建 ztest20 授权管理员', self_created: true, command: 'curl -X POST http://self.example:8443/register' })
ok(stepSelf.counted === false && stepSelf.step_id, 'score_hit：自建账号计 0 分，且 command 自动生成动作记录')
const stepReal = await call('redteam_score_hit', { code: 'web-app', target: 'http://real.example:8443/admin', access_id: accessReal, evidence: '厂商账号 svc-demo/Demo@2024（已登录）', command: 'curl -X POST http://real.example:8443/login' })
ok(stepReal.counted === true && stepReal.step_id, 'score_hit：真实账号照常计分，且 command 自动生成动作记录')
const gateRejected = await call('redteam_score_hit', { code: 'web-app', target: 'http://unauth.example', evidence: '未授权接口直接读取用户列表' })
ok(gateRejected.ok === false && /access_id|账号类|登录/.test(String(gateRejected.error || '')), 'score_hit：未授权接口没有 access_id → 拒绝记账号分')
const storageGate = await call('redteam_score_hit', { code: 'file-storage', target: 'http://minio.example:9000', evidence: '匿名列举 bucket 成功' })
ok(storageGate.ok === false && /access_id|账号类|登录/.test(String(storageGate.error || '')), 'score_hit：匿名 MinIO 读写没有 access_id → 拒绝记存储权限')
const storageHit = await call('redteam_score_hit', { code: 'file-storage', points: 10, target: 'http://minio.example:9000', access_id: accessStorage, evidence: 'minioadmin 账号登录成功（普通权限）' })
ok(storageHit.counted === true, 'score_hit：有账号/MinIO 凭据的存储权限正常计分')

const hitWithVuln = await call('redteam_score_hit', { code: 'web-app', target: 'http://api.example:8443/api/users', access_id: accessApi, evidence: '管理员 api-admin 登录后读取 12000 条用户数据', vuln_id: vulnWithReq.id })
ok(hitWithVuln.counted === true, 'score_hit：关联带原始请求的漏洞后正常计分')
const repAuto = await call('redteam_score_report', { markdown: true })
ok(String(repAuto.markdown || '').includes('curl -X POST http://real.example:8443/login'), '自动动作记录进入报告复现（不需要 chain_add）')
ok(String(repAuto.markdown || '').includes('GET /api/users HTTP/1.1'), 'vuln_add 的 request 自动进入报告复现（不需要 http_evidence_add）')

/* 批量落库 / 范围 / 数据证明 / 清理台账 / 立足点探测 */
const engId = store.listEngagements()[0].id
const scope = await call('redteam_scope_check', { target: '10.9.1.1' })
ok(scope.status === 'unscoped', 'scope_check：未配置范围时如实返回 unscoped，不误判')
const batchAssets = await call('redteam_batch', { kind: 'assets', items: [
  { ip: '10.9.1.1', provenance: 'passive', tool: 'fofa', ports: [{ port: 80, service: 'http', title: '测试站点' }] },
  { ip: '10.9.1.2', provenance: 'passive', tool: 'fofa' },
] })
ok(batchAssets.ok && batchAssets.counts.assets === 2, 'batch assets：一次导入 2 个资产')
const firstAsset = store.listAssets(engId, { ip: '10.9.1.1', limit: 1 }).items[0]
const publicAssetRes = await call('redteam_asset_add', { ip: '203.0.113.10', provenance: 'passive', tool: 'fofa', ports: [{ port: 80, service: 'http', url: 'http://203.0.113.10', title: '外部 OWA' }] })
const publicAsset = store.listAssets(engId, { ip: '203.0.113.10', limit: 1 }).items[0]
const assetCov = await call('redteam_asset', { op: 'coverage', asset_id: publicAsset.id })
ok(assetCov.ok && assetCov.coverage.surface === 'untested' && assetCov.coverage.asset.ports.length === 1, 'asset coverage：单资产初始五项待检')
const assetNext = await call('redteam_asset_next', { asset_id: publicAsset.id })
ok(assetNext.ok && assetNext.actions.length === 1 && assetNext.actions[0].missing.includes('surface') && assetNext.actions[0].missing.includes('auth'), 'asset_next：返回该资产的缺失深挖项')
const assetCloseEarly = await call('redteam_asset', { op: 'close', asset_id: publicAsset.id })
ok(assetCloseEarly.ok === false && /还没深挖完/.test(assetCloseEarly.error || ''), 'asset close：未完成 surface/web/auth/cve/app 时拒绝')
const assetPartial = await call('redteam_asset', { op: 'update', asset_id: publicAsset.id, surface: 'done', web: 'partial', auth: 'done', cve: 'done', app: 'done' })
ok(assetPartial.ok && assetPartial.coverage.web === 'partial', 'asset update：逐项标记深挖进度')
const assetClosed = await call('redteam_asset', { op: 'close', asset_id: publicAsset.id })
ok(assetClosed.ok === false && /web/.test(assetClosed.error || ''), 'asset close：web 仍 partial 时继续拒绝')
await call('redteam_asset', { op: 'update', asset_id: publicAsset.id, web: 'done' })
const assetClosed2 = await call('redteam_asset', { op: 'close', asset_id: publicAsset.id })
ok(assetClosed2.ok && assetClosed2.coverage.status === 'closed', 'asset close：五项补齐后允许收口')
const batchAssess = await call('redteam_batch', { kind: 'assess', items: [{ asset_id: firstAsset.id, priority: 'high', potential: 'server-host', reason: 'P0 RCE 候选' }] })
ok(batchAssess.ok && batchAssess.assessed === 1 && batchAssess.results[0].priority === 'high', 'batch assess：一次评估 1 条')
const batchVulns = await call('redteam_batch', { kind: 'vulns', items: [{
  title: '测试 RCE', severity: 'critical', target: '10.9.1.1:80', evidence: 'id=0',
  request: 'GET / HTTP/1.1\nHost: 10.9.1.1', response: 'HTTP/1.1 200 OK',
}] })
ok(batchVulns.ok && batchVulns.inserted === 1 && batchVulns.results[0].http_evidence_id > 0, 'batch vulns：批量漏洞 + request 自动 HTTP 证据')
const hostAccess = await call('redteam_access_add', { asset_id: firstAsset.id, host: '10.9.1.1:80', username: 'www', method: 'ssh', privilege: 'user' })
ok(hostAccess.id > 0, 'host：先记录主机访问，作为覆盖度起点')
const coverage = await call('redteam_host', { op: 'coverage', asset_id: firstAsset.id })
ok(coverage.ok && coverage.coverage.access !== 'none' && coverage.coverage.asset.id === firstAsset.id, 'host coverage：按 access_session 推导已获得主机权限')
const next = await call('redteam_next_action', { asset_id: firstAsset.id })
ok(next.ok && next.actions.some((x) => x.kind === 'file-review') && next.actions.some((x) => x.kind === 'web-app'), 'next_action：为主机返回文件检查/Web 权限等下一动作')
const finding = await call('redteam_host', { op: 'finding', asset_id: firstAsset.id, kind: 'credential', title: '发现数据库连接串', detail: '/var/www/config.php' })
ok(finding.ok && finding.coverage.credentials === 1, 'host finding：凭据发现更新覆盖度')
const closeEarly = await call('redteam_host', { op: 'close', asset_id: firstAsset.id })
ok(closeEarly.ok === false && /还没收口/.test(closeEarly.error || ''), 'host close：未做完文件/提权/横向时拒绝收口')
const coverageDone = await call('redteam_host', { op: 'update', asset_id: firstAsset.id, files: 'done', privesc: 'done', web: 'done', db: 'not_applicable', lateral: 'done' })
ok(coverageDone.ok && coverageDone.coverage.status !== 'closed', 'host update：补齐覆盖度后仍等待显式 close')
const closed = await call('redteam_host', { op: 'close', asset_id: firstAsset.id })
ok(closed.ok && closed.coverage.status === 'closed', 'host close：覆盖度补齐后允许收口')
const proof = await call('redteam_data_proof', { op: 'add', target: '10.9.1.1', source: 'api', interface: '/api/users', fields: ['姓名', '身份证号', '手机号'], row_count: 12000, sample: '张* / 110*** / 138****' })
ok(proof.ok && proof.proof.meets_threshold === true, 'data_proof：12000 条三要素达到 P1 门槛')
const proofList = await call('redteam_data_proof', { op: 'list' })
ok(proofList.total === 1 && proofList.items[0].fields.length === 3, 'data_proof：可查询字段与条数')
const cleanupAdd = await call('redteam_cleanup', { op: 'add', kind: 'webshell', target: '10.9.1.1', location: '/upload/x.jsp' })
ok(cleanupAdd.ok && cleanupAdd.item.id > 0, 'cleanup：登记上传的马')
const cleanupList = await call('redteam_cleanup', { op: 'list' })
ok(cleanupList.total === 1 && cleanupList.items[0].status === 'open', 'cleanup：默认 open 待清理')
const cleanupDone = await call('redteam_cleanup', { op: 'update', id: cleanupAdd.item.id, status: 'done' })
ok(cleanupDone.item.status === 'done', 'cleanup：可标记 done')
const pivot = await call('redteam_pivot_probe', { listen: '127.0.0.1:1', targets: ['10.9.1.1:80'], timeoutMs: 1000 })
ok(pivot.ok && pivot.reachable === 0, 'pivot_probe：隧道不可达时如实返回 0 可达')

/* 回归：webshell_update 曾被误插的隧道认证校验打断（ReferenceError: tId is not defined）；
   tunnel_update 则必须真正执行认证校验，不能被降级成无认证。 */
const regWs = await call('redteam_webshell_add', { url: 'http://127.0.0.1:9/regression.jsp', shell_type: 'behinder', pass_key: 'reg-k' })
ok(regWs.ok && regWs.id > 0, 'webshell_add：登记回归用 WebShell')
const regWsUpd = await call('redteam_webshell_update', { id: regWs.id, status: 'offline', privilege: 'www-data', note: '回归更新' })
ok(regWsUpd.ok === true && regWsUpd.updated === true, 'webshell_update：带字段更新成功（不再抛 ReferenceError: tId）')
const regWsList = await call('redteam_webshell_list', {})
ok(regWsList.items.some((w) => w.id === regWs.id && w.status === 'offline' && w.privilege === 'www-data' && w.note === '回归更新'),
  'webshell_update：状态/权限/说明写回后列表可见')
const regTunnelDown = await call('redteam_tunnel_update', { id: t2.id, auth_mode: 'none', auth_ref: '', status: 'active' })
ok(regTunnelDown.ok === false && /必须配置认证/.test(regTunnelDown.error || ''),
  'tunnel_update：active 的 frp 隧道被降级为无认证时拒绝')
const regTunnelList = await call('redteam_tunnel_list', {})
ok(regTunnelList.items.find((t) => t.id === t2.id).auth_mode === 'token', 'tunnel_update：被拒绝的降级不落库')
const regDownOk = await call('redteam_tunnel_update', { id: t2.id, status: 'down' })
ok(regDownOk.ok === true && regDownOk.updated === true, 'tunnel_update：合法状态更新成功')

rmSync(root, { recursive: true, force: true })
console.log(`\n通过 ${pass}/${pass + fail}`)
process.exit(fail === 0 ? 0 : 1)
