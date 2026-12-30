/**
 * P0 回归测试：路径安全 / 隧道认证 / 旧库迁移 / 得分点校验 / 报告上限与脱敏。
 *
 * 覆盖 v0.16.4 审计确认的高危与高危相邻问题：
 *   C1   addShot / addAttackFile / savePoc 源路径可读任意本机文件；
 *   H1   未知 tunnel kind 绕过认证要求、非法 status、updateTunnel 回环改公网；
 *   H2   migrate 里 SCOPE_SQL / LEGACY_STAGE_MAP 未定义导致旧库回填静默失败；
 *   M2   addScoreHit 接受不存在的 point_id 写入孤儿命中；
 *   H3   scoreReport/scoreChain 默认 LIMIT 500 导致统计与面板不一致；
 *   H4   secrets:false 仍输出明文凭据（默认明文是产品既有要求，不改变）。
 *
 * 跑法：node packages/redteam-store/test/p0-regressions.test.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  RedteamStore, TUNNEL_KINDS, tunnelAuthRequirement, tunnelAuthStatus,
} from '../lib/core.js'
import { migrate } from '../lib/schema.js'

let pass = 0
let fail = 0
const ok = (cond, msg) => {
  if (cond) { pass += 1; console.log('  ✓ ' + msg) } else { fail += 1; console.log('  ✗ ' + msg) }
}
const throws = (fn, re, msg) => {
  let err
  try { fn() } catch (e) { err = e }
  const hit = err !== undefined && (re === undefined || re.test(String(err && err.message ? err.message : err)))
  ok(hit, msg + (hit ? '' : '（实际：' + (err === undefined ? '未抛错' : String(err.message || err)) + '）'))
}

const root = mkdtempSync(join(tmpdir(), 'rt-p0-store-'))
const outside = mkdtempSync(join(tmpdir(), 'rt-p0-outside-'))
const workdir = mkdtempSync(join(tmpdir(), 'rt-p0-workdir-'))
try {
  const store = new RedteamStore(root)
  const id = store.openEngagement('P0 回归靶标').id
  const targetDir = store.dirOf(id)
  mkdirSync(join(targetDir, 'runs'), { recursive: true })
  mkdirSync(store.pocsDirOf(), { recursive: true })

  const secret = join(outside, 'secret.txt')
  writeFileSync(secret, 'TOP-SECRET-OUTSIDE-CONTENT', 'utf8')
  const workFile = join(workdir, 'note.txt')
  writeFileSync(workFile, 'FROM-WORKSPACE', 'utf8')
  const outsideRel = join(root, 'engagements', 'outside.png')
  writeFileSync(outsideRel, 'OUTSIDE-TARGET-DIR', 'utf8')

  console.log('— C1 路径安全：三个写入入口都不允许读/复制根目录外的文件')
  throws(() => store.addShot(id, { path: secret }), /outside allowed roots/, 'addShot：绝对路径指向根目录外被拒绝')
  throws(() => store.addShot(id, { path: '../outside.png' }), /outside allowed roots/, 'addShot：相对路径 ../ 越界被拒绝')
  symlinkSync(secret, join(targetDir, 'runs', 'link.png'))
  throws(() => store.addShot(id, { path: 'runs/link.png' }), /outside allowed roots/, 'addShot：符号链接逃逸被拒绝')
  writeFileSync(join(targetDir, 'runs', 'ok.png'), 'PNGDATA', 'utf8')
  let shot
  try { shot = store.addShot(id, { path: 'runs/ok.png', label: '现场截图' }) } catch (e) { shot = undefined }
  ok(shot !== undefined && shot.ok === true, 'addShot：靶标目录内相对路径仍可正常登记')
  const fromBase64 = store.addShot(id, { data_base64: 'QUJD', label: 'base64' })
  ok(fromBase64.ok === true, 'addShot：data_base64 路径不受影响')

  throws(() => store.addAttackFile(id, { target: '10.0.0.1', name: 'a.txt', evidence: 'e', path: secret }),
    /outside allowed roots/, 'addAttackFile：绝对路径指向根目录外被拒绝')
  writeFileSync(join(root, 'engagements', 'outside-rel.txt'), 'x', 'utf8')
  throws(() => store.addAttackFile(id, { target: '10.0.0.1', name: 'b.txt', evidence: 'e', path: '../outside-rel.txt' }),
    /outside allowed roots/, 'addAttackFile：相对路径 ../ 越界被拒绝')
  writeFileSync(join(targetDir, 'runs', 'af.txt'), 'attack-file-body', 'utf8')
  let af
  try { af = store.addAttackFile(id, { target: '10.0.0.1', name: 'af.txt', evidence: 'e', path: 'runs/af.txt' }) } catch (e) { af = undefined }
  ok(af !== undefined && af.path && af.path.includes('/attack-files/'), 'addAttackFile：靶标目录内源文件仍可复制')

  throws(() => store.savePoc({ title: 'p0 outside', path: secret }), /outside allowed roots/, 'savePoc：绝对路径指向根目录外被拒绝')
  writeFileSync(join(root, 'poc-outside.txt'), 'POC-OUTSIDE', 'utf8')
  throws(() => store.savePoc({ title: 'p0 traversal', path: '../poc-outside.txt' }), /outside allowed roots/, 'savePoc：相对路径 ../ 越界被拒绝')
  symlinkSync(secret, join(store.pocsDirOf(), 'link.txt'))
  throws(() => store.savePoc({ title: 'p0 symlink', path: 'link.txt' }), /outside allowed roots/, 'savePoc：符号链接逃逸被拒绝')
  writeFileSync(join(store.pocsDirOf(), 'inside.txt'), 'POC-INSIDE', 'utf8')
  let poc
  try { poc = store.savePoc({ title: 'p0 inside', path: 'inside.txt', category: 'rce' }) } catch (e) { poc = undefined }
  ok(poc !== undefined && store.getPoc(poc.poc.code).content === 'POC-INSIDE', 'savePoc：pocs/ 内源文件仍可读取入库')
  let pocCwd
  try { pocCwd = store.savePoc({ title: 'p0 cwd', path: workFile, source_roots: [workdir], category: 'rce' }) } catch (e) { pocCwd = undefined }
  ok(pocCwd !== undefined && store.getPoc(pocCwd.poc.code).content === 'FROM-WORKSPACE', 'savePoc：显式传入的额外允许根（会话工作目录）可读取')

  console.log('\n— H1 隧道认证：未知 kind / 非法 status / 非回环无认证 / 回环改公网')
  ok(Array.isArray(TUNNEL_KINDS) && TUNNEL_KINDS.includes('suo5') && TUNNEL_KINDS.includes('other'),
    'TUNNEL_KINDS 白名单已导出')
  throws(() => store.addTunnel(id, { kind: 'stowaway', listen: '0.0.0.0:19000' }), /tunnel kind 非法/, 'addTunnel：未知 kind 被拒绝（不再默认放行）')
  throws(() => store.addTunnel(id, { kind: 'socks5', listen: '127.0.0.1:1090', status: 'totally-bogus' }),
    /tunnel status 非法/, 'addTunnel：非法 status 被拒绝')
  throws(() => store.addTunnel(id, { kind: 'socks5', listen: '0.0.0.0:1080', auth_mode: 'none' }),
    /必须配置认证/, 'addTunnel：非回环 socks5 无认证被拒绝')
  throws(() => store.addTunnel(id, { kind: 'frp', listen: '127.0.0.1:7000' }),
    /必须配置认证/, 'addTunnel：frp 即使回环也要求 token')
  const cred = store.addCredential(id, { host: '10.0.0.1', username: 'tunnel', secret_value: 'S3cret', source: 'test', tool: 'test' })
  let pubTunnel
  try {
    pubTunnel = store.addTunnel(id, { kind: 'socks5', listen: '0.0.0.0:1081', auth_mode: 'basic', auth_ref: String(cred.id), entry_kind: 'target-http', reach: '10.0.0.0/8' })
  } catch (e) { pubTunnel = undefined }
  ok(pubTunnel !== undefined && pubTunnel.auth_status === 'ok', 'addTunnel：对外 socks5 配 basic + 凭据引用可登记且 auth_status=ok')
  ok(tunnelAuthRequirement('stowaway', '0.0.0.0:1').required === true, '未知 kind 的非回环监听按必须认证（fail closed）')
  ok(tunnelAuthStatus({ kind: 'frp', listen: '127.0.0.1:7000', auth_mode: 'key', auth_ref: 'cred' }) === 'missing',
    'tunnelAuthStatus：认证方式与要求不匹配（frp 要求 token 却给 key）判 missing')
  ok(tunnelAuthStatus({ kind: 'socks5', listen: '127.0.0.1:1080', auth_mode: 'weird', auth_ref: 'x' }) === 'missing',
    'tunnelAuthStatus：未知 auth_mode 判 missing')
  const loop = store.addTunnel(id, { kind: 'socks5', listen: '127.0.0.1:1090', entry_kind: 'target-http', reach: '10.0.0.0/8' })
  throws(() => store.updateTunnel(id, loop.id, { listen: '0.0.0.0:1090' }),
    /必须配置认证/, 'updateTunnel：回环隧道改公网监听且仍无认证被拒绝')
  const loopDown = store.updateTunnel(id, loop.id, { status: 'down' })
  ok(loopDown.updated === true, 'updateTunnel：已有隧道可正常改状态为 down')

  console.log('\n— H2 旧库迁移：scope 与 stage_code 回填不再静默失败')
  const oldDb = new DatabaseSync(join(outside, 'old.db'))
  oldDb.exec(`
    CREATE TABLE asset (id INTEGER PRIMARY KEY AUTOINCREMENT, ip TEXT);
    CREATE TABLE attack_step (id INTEGER PRIMARY KEY AUTOINCREMENT, stage TEXT);
    INSERT INTO asset (ip) VALUES ('10.1.2.3'), ('8.8.8.8');
    INSERT INTO attack_step (stage) VALUES ('recon'), ('access'), ('pivot');
  `)
  migrate(oldDb)
  const scopes = oldDb.prepare('SELECT ip, scope FROM asset ORDER BY id').all()
  ok(scopes[0] && scopes[0].scope === 'internal' && scopes[1] && scopes[1].scope === 'external',
    'migrate：旧 asset 按 IP 回填 scope（10.1.2.3=internal / 8.8.8.8=external）')
  const stages = oldDb.prepare('SELECT stage, stage_code FROM attack_step ORDER BY id').all()
  ok(stages[0] && stages[0].stage_code === 'recon' && stages[1] && stages[1].stage_code === 'internal' && stages[2] && stages[2].stage_code === 'boundary',
    'migrate：旧 attack_step 按 LEGACY_STAGE_MAP 回填 stage_code')
  oldDb.close()

  console.log('\n— M2 addScoreHit：point_id 必须存在，不能再写孤儿命中')
  const points = store.listScorePoints(id).items
  const serverHost = points.find((p) => p.code === 'server-host')
  ok(serverHost !== undefined, '内置得分点 server-host 存在')
  throws(() => store.addScoreHit(id, { point_id: 999999, target: '10.0.0.1', evidence: 'x' }),
    /score point not found：point_id=999999 不存在/, 'addScoreHit：不存在的显式 point_id 被拒绝')
  const beforeHits = store.scoreChain(id).summary.hits
  const goodHit = store.addScoreHit(id, { point_id: serverHost.id, target: '10.0.0.1:22', evidence: 'root 权限', points: 50 })
  ok(goodHit.id > 0 && store.scoreChain(id).summary.hits === beforeHits + 1, 'addScoreHit：合法 point_id 正常写入并计入命中')
  throws(() => store.addScoreHit(id, { code: 'no-such-code', target: '10.0.0.1', evidence: 'x' }),
    /score point not found/, 'addScoreHit：未知 code 仍报 score point not found')

  console.log('\n— H3 报告上限：>500 条命中时 summary/markdown 仍按全量统计')
  const id2 = store.openEngagement('P0 报告上限').id
  const db = store.db(id2)
  const pInfo = db.prepare(`INSERT INTO score_point(code, name, category, points, description, enabled, sort_order, created_at, updated_at, builtin)
    VALUES(?,?,?,?,?,1,?,?,?,0)`).run('p0-many', 'P0 多项测试', '测试', 10, 'for report limit test', 0, new Date().toISOString(), new Date().toISOString())
  const pid = Number(pInfo.lastInsertRowid)
  const ins = db.prepare(`INSERT INTO score_hit(point_id, asset_id, vuln_id, step_id, target, evidence, note, self_created, port, recorded_by, recorded_at, points, multiplier)
    VALUES(?,NULL,NULL,NULL,?,?,NULL,0,NULL,?,?,?,1)`)
  for (let i = 0; i < 505; i += 1) {
    ins.run(pid, 't-' + i, 'evidence ' + i, 'p0-test', new Date(2026, 0, 1, 0, 0, i).toISOString(), 10)
  }
  const rep = store.scoreReport(id2)
  const board = store.listScorePoints(id2)
  ok(rep.summary.points === board.summary.achievedPoints, 'scoreReport 与面板总分一致（' + rep.summary.points + ' = ' + board.summary.achievedPoints + '）')
  ok(rep.summary.points === 5050 && rep.summary.count === 505, 'scoreReport：505 条命中全部计入统计（5050 分 / 505 项）')
  ok(rep.items.length === 500, 'scoreReport：items 列表仍按默认 limit=500 截断返回')
  ok(rep.markdown.includes('505 项'), 'scoreReport：markdown 报告正文按全量 505 项生成')
  const rep1 = store.scoreReport(id2, { limit: 1 })
  ok(rep1.items.length === 1 && rep1.summary.points === 5050 && rep1.markdown.includes('505 项'),
    'scoreReport：limit 只影响 items 列表，不影响统计与 markdown 正文')
  const chain = store.scoreChain(id2)
  ok(chain.summary.hits === 505 && chain.items.length === 505,
    'scoreChain：不再默认截断 500 条（hits=' + chain.summary.hits + '）')
  ok(chain.stages.reduce((n, st) => n + st.points, 0) === chain.summary.points,
    'scoreChain：各阶段分值之和 = 总分（' + chain.stages.reduce((n, st) => n + st.points, 0) + ' = ' + chain.summary.points + '）')

  console.log('\n— H4 报告凭据：默认明文（既有产品要求），secrets:false 时 markdown 与返回模型都脱敏')
  const id3 = store.openEngagement('P0 报告脱敏').id
  store.importBundle(id3, { assets: [{ ip: '10.20.30.40', scope: 'internal' }] })
  const [intAsset] = store.listAssets(id3, {}).items
  store.addCredential(id3, { asset_id: intAsset.id, host: '10.20.30.40', username: 'root', secret_value: 'R00t@2024', secret_type: 'password', privilege: '管理员', source: '配置文件泄露', tool: 'cat config.php' })
  store.addScoreHit(id3, { code: 'db-credential', points: 50, asset_id: intAsset.id, target: '10.20.30.40:3306', evidence: 'MySQL root 登录成功' })
  const plain = store.scoreReport(id3)
  const masked = store.scoreReport(id3, { secrets: false })
  ok(plain.markdown.includes('R00t@2024'), 'scoreReport 默认仍显示明文凭据（保留按用户要求的本机交付行为）')
  ok(!masked.markdown.includes('R00t@2024') && masked.markdown.includes('••••'),
    'scoreReport(secrets:false)：得分汇总表里的凭据脱敏为 ••••')
  ok(!JSON.stringify(masked.report).includes('R00t@2024'), 'scoreReport(secrets:false)：返回的 report 模型不含明文口令')
  ok(!JSON.stringify(masked.items).includes('R00t@2024'), 'scoreReport(secrets:false)：返回的 items 模型不含明文口令')
} finally {
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
  rmSync(workdir, { recursive: true, force: true })
}

console.log(`\n通过 ${pass}/${pass + fail}`)
if (fail > 0) process.exit(1)
