/**
 * 剩余 Medium/Low 回归测试（v0.16.5 审计 store.md / ui.md / preset.md）。
 *
 * 覆盖：
 *   M1 旧库隧道认证迁移 / active 处理；M3 addVuln/updateVuln 枚举；M4 资产 FTS 回填；
 *   M5 POC FTS 回填；M6 addShot 冲突与原子写；M7 fillTemplate $ 替换；M8 curl 单引号转义；
 *   M9 旧 POC code 路径穿越；M10 probeSessions 写回失败；M11 hitTrace 缺口判定；
 *   M12 importBundle 事务；M13 service 去重；M14 legacy 报告硬编码分数；
 *   M2 补充（asset/vuln/step 存在性）；L2 凭据 upsert；L3 shell_type other；L5 迁移/归档失败；
 *   L6 裸 host:port/path；L7 默认状态 unknown；L8 cleanup/linkScoreHitStep；L9 scoreChain achieved；
 *   L10 saveScorePoint 分值；L11 死代码清理（间接）；L12 readSkillFromRoot 净化；L13 settings 原子写；
 *   PR-03 obsolete 技能提示；F3 store 侧 engagement/prompts 路径防护；F6 consoleDigest.artifacts；
 *   F8 listVulns.shot_count。
 *
 * 跑法：node packages/redteam-store/test/remaining-store.test.mjs
 */
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import {
  RedteamStore, dispatch, CLEANUP_STATUSES,
  normalizeShellType, normalizeShellStatus, migrate, migrateKnowledge,
} from '../lib/core.js'
import { HAS_FTS5 } from '../lib/schema.js'
import { parseTarget, fillTemplate, buildCurlCommand } from '../lib/report-replay.js'
import { checkSkill, readSkillFromRoot, obsoleteRefsOf } from '../lib/skill-availability.js'
import { readSettings, settingsPathOf, writeSettings } from '../lib/settings.js'

let pass = 0
let fail = 0
const ok = (cond, msg) => {
  if (cond) { pass += 1; console.log('  ✓ ' + msg) } else { fail += 1; console.log('  ✗ ' + msg) }
}
const throws = (fn, re, msg) => {
  let err
  try { fn() } catch (error) { err = error }
  const hit = err !== undefined && (re === undefined || re.test(String(err && err.message ? err.message : err)))
  ok(hit, msg + (hit ? '' : '（实际：' + (err === undefined ? '未抛错' : String(err.message || err)) + '）'))
}

const root = mkdtempSync(join(tmpdir(), 'rt-remaining-'))
const outside = mkdtempSync(join(tmpdir(), 'rt-remaining-out-'))
const stores = []
const newStore = (dir) => {
  const s = new RedteamStore(dir)
  stores.push(s)
  return s
}

try {
  const store = newStore(root)

  /* ─────────────────────────────── M1 ─────────────────────────────── */
  console.log('— M1 旧库隧道认证迁移 / active 处理')
  {
    const oldDb = new DatabaseSync(join(outside, 'old-tunnel.db'))
    oldDb.exec(`
      CREATE TABLE tunnel (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        asset_id INTEGER, webshell_id INTEGER, kind TEXT, listen TEXT,
        entry TEXT, reach TEXT, entry_kind TEXT,
        status TEXT DEFAULT 'unknown', last_check TEXT, check_note TEXT, latency_ms INTEGER,
        pid TEXT, command TEXT, note TEXT, found_by_agent TEXT, created_at TEXT, updated_at TEXT, agent TEXT
      );
      INSERT INTO tunnel(kind, listen, status, note) VALUES ('frp', '0.0.0.0:7000', 'active', '旧公网隧道');
      INSERT INTO tunnel(kind, listen, status) VALUES ('socks5', '127.0.0.1:1090', 'active');
    `)
    migrate(oldDb)
    const cols = oldDb.prepare('PRAGMA table_info(tunnel)').all().map((r) => r.name)
    ok(cols.includes('auth_mode') && cols.includes('auth_ref'), 'migrate：旧 tunnel 表补齐 auth_mode/auth_ref 列')
    const rows = oldDb.prepare('SELECT id, kind, listen, status, note, auth_mode, auth_ref FROM tunnel ORDER BY id').all()
    ok(rows[0].status === 'unknown' && /认证/.test(String(rows[0].note || '')) && /降级/.test(String(rows[0].note || '')),
      'M1：旧库无认证的 active 公网 frp 隧道被降级为 unknown 并写明原因')
    ok(rows[1].status === 'active', 'M1：仅本机回环、无需认证的旧隧道保持 active')
    oldDb.close()

    const eng = store.openEngagement('M1 隧道路径').id
    const db = store.db(eng)
    const tid = Number(db.prepare(`INSERT INTO tunnel(kind, listen, status, auth_mode, auth_ref, note)
      VALUES('frp','0.0.0.0:7001','active','none',NULL,'legacy')`).run().lastInsertRowid)
    let noteErr = null
    try { store.updateTunnel(eng, tid, { note: '仅改备注' }) } catch (error) { noteErr = error }
    ok(noteErr === null, 'M1：旧 active 缺认证隧道只改备注不再被拒绝')
    let activeErr = null
    try { store.updateTunnel(eng, tid, { status: 'active' }) } catch (error) { activeErr = error }
    ok(activeErr !== null && /必须配置认证/.test(activeErr.message), 'M1：显式保持/置为 active 仍要求认证')
    let listenErr = null
    try { store.updateTunnel(eng, tid, { listen: '0.0.0.0:7002' }) } catch (error) { listenErr = error }
    ok(listenErr !== null && /必须配置认证/.test(listenErr.message), 'M1：改监听地址仍要求认证')
  }

  /* ─────────────────────────────── M3 ─────────────────────────────── */
  console.log('\n— M3 addVuln / updateVuln 枚举与归一化')
  {
    const eng = store.openEngagement('M3 漏洞枚举').id
    const v = store.addVuln(eng, {
      title: '枚举测试', severity: 'high', status: 'confirmed',
      target: 'http://10.0.0.5/a', evidence: 'x',
    })
    const row = () => store.listVulns(eng, { limit: 10 }).items.find((x) => x.id === v.id)
    ok(row().severity === 'high' && row().status === 'confirmed', 'addVuln：高危/已确认正常入库')
    store.addVuln(eng, { title: '枚举测试', target: 'http://10.0.0.5/a' })
    ok(row().severity === 'high' && row().status === 'confirmed',
      'M3：addVuln 更新分支未传 severity/status 时保留旧值（不再降级 info / 改状态）')
    throws(() => store.addVuln(eng, { title: '枚举测试', target: 'http://10.0.0.5/a', severity: 'urgent' }),
      /vuln severity 非法/, 'M3：addVuln 非法 severity 显式报错')
    throws(() => store.addVuln(eng, { title: '枚举测试', target: 'http://10.0.0.5/a', status: 'totally-invalid' }),
      /vuln status 非法/, 'M3：addVuln 非法 status 显式报错（不再原样写库）')
    throws(() => store.updateVuln(eng, v.id, { status: 'bogus' }),
      /vuln status 非法/, 'M3：updateVuln 非法 status 报错（不再静默保留旧值）')
    throws(() => store.updateVuln(eng, v.id, { severity: 'bogus' }),
      /vuln severity 非法/, 'M3：updateVuln 非法 severity 报错')
    ok(row().severity === 'high' && row().status === 'confirmed', 'M3：非法枚举被拒后库内值不变')
    store.updateVuln(eng, v.id, { evidence: '补充证据' })
    ok(row().severity === 'high' && row().status === 'confirmed' && row().evidence === '补充证据',
      'M3：updateVuln 只更新 evidence 时保留 status/severity')
    store.updateVuln(eng, v.id, { status: 'exploited' })
    ok(row().status === 'exploited', 'M3：updateVuln 合法 status 正常更新')
    const def = store.addVuln(eng, { title: '默认值测试', target: 'http://10.0.0.5/b', evidence: 'x' })
    const defRow = store.listVulns(eng, { limit: 10 }).items.find((x) => x.id === def.id)
    ok(defRow.severity === 'info' && defRow.status === 'candidate', 'M3：新增未传 severity/status 用默认 info/candidate')
    throws(() => store.addVuln(eng, { title: '新漏洞坏值', severity: 'nope', evidence: 'x' }),
      /vuln severity 非法/, 'M3：addVuln 插入路径同样校验 severity')
    ok(store.updateVuln(eng, 999999, { status: 'confirmed' }).updated === false, 'M3：updateVuln 不存在的 id 仍返回 updated:false')
  }

  /* ─────────────────────────────── M4 / M5 ─────────────────────────────── */
  console.log('\n— M4 / M5 FTS 索引回填')
  {
    const ftsStore = newStore(join(root, 'fts-store'))
    const eng = ftsStore.openEngagement('FTS 回填').id
    const ts = new Date().toISOString()
    ftsStore.db(eng).prepare(`INSERT INTO asset(segment_cidr, ip, ip_int, state, confidence, first_seen, last_seen, scope)
      VALUES(?,?,?,?,?,?,?,?)`).run('10.66.0.0/24', '10.66.0.7', 0, 'live', 0.9, ts, ts, 'internal')
    ok(ftsStore.listAssets(eng, { q: '10.66.0.7' }).total === 1,
      'M4：缺 FTS 行的资产按 IP 检索仍有 LIKE 兜底（不再 0 条）')
    ftsStore.close()
    ok(ftsStore.listAssets(eng, { q: '10.66.0.7' }).total === 1, 'M4：重开库（补建索引）后按 IP 检索正常')
    if (HAS_FTS5) {
      const n = Number(ftsStore.db(eng).prepare('SELECT COUNT(*) AS n FROM asset_fts').get().n)
      ok(n === 1, 'M4：打开库时给缺索引的资产回填 asset_fts（实际 ' + n + ' 行）')
      ftsStore.db(eng).exec('DELETE FROM asset_fts')
      ok(ftsStore.listAssets(eng, { q: '10.66.0.7' }).total === 1, 'M4：索引被清空时 IP 检索仍走 LIKE 兜底')
    } else {
      ok(true, '（当前 Node 无 FTS5，跳过 asset_fts 回填断言）')
    }

    const kbStore = newStore(join(root, 'kb-store'))
    const kb = kbStore.kb()
    const oldId = Number(kb.prepare(`INSERT INTO poc(code, title, kind, content, created_at, updated_at, verified, hit_count)
      VALUES(?,?,?,?,?,?,?,?)`).run('old-poc', '老 POC sharedterm', 'poc', 'payload sharedterm', ts, ts, 0, 0).lastInsertRowid)
    ok(kbStore.searchPocs({ q: 'sharedterm' }).some((p) => p.code === 'old-poc'),
      'M5：未重建索引时老 POC 仍能通过 LIKE 兜底找到')
    kbStore.close()
    ok(kbStore.searchPocs({ q: 'sharedterm' }).some((p) => p.code === 'old-poc'), 'M5：重开知识库后老 POC 仍可检索')
    if (HAS_FTS5) {
      const n = Number(kbStore.kb().prepare('SELECT COUNT(*) AS n FROM poc_fts').get().n)
      ok(n === 1, 'M5：kb() 打开时回填缺失的 poc_fts 行（实际 ' + n + ' 行）')
    }
    kbStore.savePoc({ title: '新的 sharedterm 利用', code: 'new-sharedterm', content: 'new payload sharedterm', category: 'rce' })
    const both = kbStore.searchPocs({ q: 'sharedterm' }).map((p) => p.code)
    ok(both.includes('old-poc') && both.includes('new-sharedterm'),
      'M5：新增 POC 后老 POC 不再从全文检索结果中消失（' + both.join(',') + '）')
    if (HAS_FTS5) {
      kbStore.kb().prepare('DELETE FROM poc_fts WHERE poc_id = ?').run(String(oldId))
      const merged = kbStore.searchPocs({ q: 'sharedterm' }).map((p) => p.code)
      ok(merged.includes('old-poc') && merged.includes('new-sharedterm'),
        'M5：FTS 命中时仍合并 LIKE 结果（老 POC 缺 FTS 行也能被搜到）')
    }
  }

  /* ─────────────────────────────── M6 ─────────────────────────────── */
  console.log('\n— M6 addShot 显式文件名冲突 / 原子写')
  {
    const eng = store.openEngagement('M6 截图冲突').id
    const shotDir = store.shotsDirOf(eng)
    const first = store.addShot(eng, {
      data_base64: Buffer.from('FIRST-CONTENT').toString('base64'), file: 'collide.png', label: '第一张',
    })
    ok(first.ok === true && readFileSync(join(shotDir, 'collide.png'), 'utf8') === 'FIRST-CONTENT', 'M6：显式文件名正常落盘')
    let conflictErr = null
    try {
      store.addShot(eng, {
        data_base64: Buffer.from('SECOND-CONTENT').toString('base64'), file: 'collide.png', label: '第二张',
      })
    } catch (error) { conflictErr = error }
    ok(conflictErr !== null && /shot file already exists/.test(conflictErr.message),
      'M6：显式文件名冲突在落盘前被拒绝（专门错误提示）')
    ok(readFileSync(join(shotDir, 'collide.png'), 'utf8') === 'FIRST-CONTENT', 'M6：冲突时磁盘旧文件未被覆盖')
    const sameFileRows = store.listShots(eng).items.filter((x) => x.file === 'collide.png')
    ok(sameFileRows.length === 1 && sameFileRows[0].sha256 === first.sha256, 'M6：冲突后 DB 行与旧 sha256 保持一致')
    writeFileSync(join(shotDir, 'orphan.png'), 'ORPHAN-OLD', 'utf8')
    let orphanErr = null
    try {
      store.addShot(eng, { data_base64: Buffer.from('NEW').toString('base64'), file: 'orphan.png' })
    } catch (error) { orphanErr = error }
    ok(orphanErr !== null && /shot file already exists/.test(orphanErr.message),
      'M6：磁盘已存在同名孤儿文件也不覆盖')
    ok(readFileSync(join(shotDir, 'orphan.png'), 'utf8') === 'ORPHAN-OLD', 'M6：孤儿文件保持原内容')
    ok(readdirSync(shotDir).every((f) => !f.startsWith('.upload-')), 'M6：失败/成功后都不残留临时文件')
  }

  /* ─────────────────────────────── M7 / M8 / L6 ─────────────────────────────── */
  console.log('\n— M7 / M8 / L6 模板填充、curl 转义与 parseTarget')
  {
    const passValue = "P@ss$&word$'tail$1$$"
    const filled = fillTemplate('mysql -h <host> -u <user> -p<pass> -e "select 1"', {
      host: '10.1.1.4', user: 'root', pass: passValue,
    })
    ok(filled.cmd === 'mysql -h 10.1.1.4 -u root -p' + passValue + ' -e "select 1"',
      'M7：fillTemplate 不解释 $& / $\' / $1 / $$（实际 ' + JSON.stringify(filled.cmd) + '）')
    ok(filled.remaining.length === 0, 'M7：填充后无剩余占位符')
    const special = parseTarget("http://10.0.0.5/a'b")
    ok(special !== null && special.path === "/a'b", 'M8：parseTarget 能解析含单引号的 URL 路径')
    const curl = buildCurlCommand({
      url: "http://10.0.0.5/a'b", cookie: "sid=a'b", headers: ["X-Test: a'b"],
      method: 'POST', data: "x'; id; echo '",
    })
    ok(curl.includes("'http://10.0.0.5/a'\\''b'"), 'M8：URL 里的单引号被转义为 \'\\\'\'（实际 ' + curl + '）')
    ok(curl.includes("-b 'sid=a'\\''b'"), 'M8：Cookie 里的单引号被转义')
    ok(curl.includes("-H 'X-Test: a'\\''b'"), 'M8：Header 里的单引号被转义')
    ok(!curl.includes("'http://10.0.0.5/a'b'"), 'M8：不再产出被单引号提前闭合的 URL')
    const crlf = buildCurlCommand({ url: 'http://10.0.0.5/x', cookie: 'a\r\nb' })
    ok(crlf.includes("-b 'a b'"), 'M8：Cookie 里的 CR/LF 被压成空格')
    const t1 = parseTarget('10.0.0.5:8080/login')
    ok(t1.host === '10.0.0.5' && t1.port === 8080 && t1.path === '/login',
      'L6：裸 host:port/path 拆出 host/port/path（实际 ' + JSON.stringify(t1) + '）')
    const t2 = parseTarget('[2001:db8::1]:8080/x')
    ok(t2.host === '2001:db8::1' && t2.port === 8080 && t2.path === '/x' && t2.ipv6 === true,
      'L6：方括号 IPv6 + 端口 + 路径正确拆分')
    const t3 = parseTarget('10.0.0.5:22')
    ok(t3.host === '10.0.0.5' && t3.port === 22 && t3.path === null, 'L6：裸 host:port 行为保持')
    const t4 = parseTarget('http://h:8080/p')
    ok(t4.host === 'h' && t4.port === 8080 && t4.path === '/p', 'L6：URL 形式行为保持')
    const eng = store.openEngagement('L6 报告主机').id
    store.addScoreHit(eng, { code: 'db-credential', points: 50, target: '10.20.30.40:3306/admin', evidence: 'MySQL root 登录成功' })
    const rep = store.scoreReport(eng)
    const item = rep.items.find((x) => x.code === 'db-credential')
    ok(item && String(item.replay_cmd || '').includes('-h 10.20.30.40')
      && !String(item.replay_cmd || '').includes('-h 10.20.30.40:3306'),
    'L6：报告模板填充使用拆分后的 host（不带端口）：' + JSON.stringify(item && item.replay_cmd))
  }

  /* ─────────────────────────────── M9 ─────────────────────────────── */
  console.log('\n— M9 旧 POC code 路径穿越')
  {
    const badStore = newStore(join(root, 'poc-bad'))
    const pocsDir = badStore.pocsDirOf()
    mkdirSync(pocsDir, { recursive: true })
    const sibling = join(badStore.root, 'pocs-evil')
    mkdirSync(sibling, { recursive: true })
    writeFileSync(join(sibling, 'poc.txt'), 'KEEP', 'utf8')
    const kb = badStore.kb()
    const ts = new Date().toISOString()
    kb.prepare('INSERT INTO poc(code, title, content, path, created_at, updated_at) VALUES(?,?,?,?,?,?)')
      .run('../pocs-evil', '旧脏数据', 'ORIGINAL', join(sibling, 'poc.txt'), ts, ts)
    let upErr = null
    try { badStore.updatePoc('../pocs-evil', { content: 'OVERWRITTEN' }) } catch (error) { upErr = error }
    ok(upErr !== null && /outside allowed roots|path outside/.test(upErr.message),
      'M9：updatePoc 对指向 pocs/ 外的旧 code 拒绝写盘')
    ok(readFileSync(join(sibling, 'poc.txt'), 'utf8') === 'KEEP', 'M9：兄弟目录文件未被覆盖')
    const del = badStore.deletePoc('../pocs-evil')
    ok(del.deleted === true && del.removed_files === 0 && existsSync(sibling)
      && readFileSync(join(sibling, 'poc.txt'), 'utf8') === 'KEEP',
    'M9：deletePoc 不删 pocs/ 外同前缀兄弟目录（只删库记录）')
    const good = badStore.savePoc({ title: '正常 POC 路径', content: 'v1', category: 'rce' })
    const updated = badStore.updatePoc(good.poc.code, { content: 'v2' })
    ok(updated.content === 'v2', 'M9：正常 POC 仍可更新正文')
    const deletedGood = badStore.deletePoc(good.poc.code)
    ok(deletedGood.deleted === true && !existsSync(join(pocsDir, good.poc.code)), 'M9：正常 POC 仍删除落盘目录')
  }

  /* ─────────────────────────────── M10 ─────────────────────────────── */
  console.log('\n— M10 probeSessions 回写失败与状态一致性')
  {
    const probeStore = newStore(join(root, 'probe-store'))
    const eng = probeStore.openEngagement('M10 探测').id
    const server = createServer((sock) => { sock.on('error', () => {}); sock.end('ok') })
    server.on('error', () => {})
    await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve))
    const port = server.address().port
    try {
      const db = probeStore.db(eng)
      const ts = new Date().toISOString()
      const ins = db.prepare(`INSERT INTO tunnel(kind, listen, entry_kind, auth_mode, auth_ref, status, created_at, updated_at)
        VALUES(?,?,?,?,?,?,?,?)`)
      const badId = Number(ins.run('socks5', `127.0.0.2:${port}`, 'target-http', 'none', null, 'down', ts, ts).lastInsertRowid)
      const loopId = Number(ins.run('socks5', `127.0.0.1:${port}`, 'target-http', 'none', null, 'down', ts, ts).lastInsertRowid)
      const ws = probeStore.addWebshell(eng, {
        url: 'http://127.0.0.1:1/closed.jsp', shell_type: 'behinder', pass_key: 'k-probe', status: 'offline',
      })
      const probed = await probeStore.probeSessions(eng, { timeoutMs: 1200 })
      const tBad = probed.tunnels.find((x) => x.id === badId)
      ok(tBad && tBad.persisted === false && tBad.status === 'down' && tBad.observed_status === 'active'
        && /必须配置认证/.test(String(tBad.update_error || '')),
      'M10：旧隧道回写被拒时返回 persisted:false / update_error，不再假装 active')
      const badRow = probeStore.listTunnels(eng).find((x) => x.id === badId)
      ok(badRow.status === 'down' && (badRow.last_check === null || badRow.last_check === undefined),
        'M10：回写失败后数据库状态保持 down（与返回值一致）')
      const tLoop = probed.tunnels.find((x) => x.id === loopId)
      ok(tLoop && tLoop.persisted === true && tLoop.status === 'active', 'M10：回环隧道探测成功并正常写回 active')
      const w = probed.webshells.find((x) => x.id === ws.id)
      ok(w && w.persisted === true && w.status === 'offline' && w.update_error === undefined,
        'M10：WebShell 探测失败回写 offline（catch 分支清定时器且结果落库）')
      const wsRow = probeStore.listWebshells(eng).find((x) => x.id === ws.id)
      ok(wsRow.status === 'offline' && typeof wsRow.last_check === 'string', 'M10：WebShell 探测结果写回 last_check')
      const wsFail = probeStore.addWebshell(eng, {
        url: 'http://127.0.0.1:1/fail.jsp', shell_type: 'behinder', pass_key: 'k-fail', status: 'offline',
      })
      const origUpdateWebshell = probeStore.updateWebshell.bind(probeStore)
      probeStore.updateWebshell = () => { throw new Error('写回模拟失败') }
      let probedFail
      try { probedFail = await probeStore.probeSessions(eng, { timeoutMs: 1200 }) } finally {
        probeStore.updateWebshell = origUpdateWebshell
      }
      const wf = probedFail.webshells.find((x) => x.id === wsFail.id)
      ok(wf && wf.persisted === false && wf.status === 'offline' && wf.observed_status === 'offline'
        && /写回模拟失败/.test(String(wf.update_error || '')),
      'M10：WebShell 回写失败时返回 persisted:false / update_error（不再空吞）')
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  }

  /* ─────────────────────────────── M11 ─────────────────────────────── */
  console.log('\n— M11 hitTrace 缺口判定（当前 code）')
  {
    const eng = store.openEngagement('M11 复现缺口').id
    store.importBundle(eng, { assets: [{ ip: '10.88.0.10', scope: 'internal' }, { ip: '10.88.0.11', scope: 'internal' }] })
    const assets = store.listAssets(eng, {}).items
    const a1 = assets.find((a) => a.ip === '10.88.0.10')
    const a2 = assets.find((a) => a.ip === '10.88.0.11')
    const v1 = store.addVuln(eng, {
      asset_id: a1.id, title: '边界漏洞', severity: 'high', status: 'exploited',
      target: '10.88.0.10:8080', evidence: 'x',
    })
    const step1 = store.addChainStep(eng, {
      stage: 'exploit', stage_code: 'boundary', title: '建隧道',
      tool: 'suo5 -t http://10.88.0.10:8080/shell.jsp -l 1080', result: 'ok',
      asset_id: a1.id, vuln_id: v1.id,
    })
    store.addScoreHit(eng, {
      code: 'boundary-logical', points: 1000, asset_id: a1.id, vuln_id: v1.id, step_id: step1.id,
      target: '10.88.0.0/24', evidence: '经隧道进入内网',
      boundary_evidence: '入口区：互联网；落点区：办公网；隔离：防火墙；靶标内网资产：10.88.0.11:22',
    })
    let rep = store.scoreReport(eng)
    let item = rep.items.find((x) => x.code === 'boundary-logical')
    ok(item && item.incomplete === true && item.gaps.some((g) => /隧道/.test(g)),
      'M11：boundary-logical 缺隧道 → incomplete:true 且 gaps 标出隧道缺口')
    store.addTunnel(eng, {
      asset_id: a1.id, kind: 'suo5', listen: '127.0.0.1:1080',
      entry: 'http://10.88.0.10:8080/shell.jsp', reach: '10.88.0.0/24', entry_kind: 'target-http',
    })
    rep = store.scoreReport(eng)
    item = rep.items.find((x) => x.code === 'boundary-logical')
    ok(item && item.incomplete === false && item.gaps.length === 0, 'M11：补登目标侧隧道后 boundary-logical 复现链完整')

    const v2 = store.addVuln(eng, {
      asset_id: a2.id, title: 'Web 后台账号', severity: 'medium', status: 'exploited',
      target: 'http://10.88.0.11:8080/admin', evidence: '登录成功',
    })
    const step2 = store.addChainStep(eng, {
      stage: 'exploit', stage_code: 'internal', title: '登录后台',
      tool: 'curl -s -X POST http://10.88.0.11:8080/login -d "u=a&p=b"', result: '200',
      asset_id: a2.id, vuln_id: v2.id,
    })
    store.addScoreHit(eng, {
      code: 'web-app', points: 50, asset_id: a2.id, vuln_id: v2.id, step_id: step2.id,
      target: 'http://10.88.0.11:8080/admin', evidence: '后台管理员 admin 登录成功',
    })
    rep = store.scoreReport(eng)
    item = rep.items.find((x) => x.code === 'web-app')
    ok(item && item.incomplete === true && item.gaps.some((g) => /凭据/.test(g)),
      'M11：web-app 缺凭据 → gaps 标出凭据缺口')
    store.addCredential(eng, {
      asset_id: a2.id, host: '10.88.0.11', username: 'admin', secret_value: 'Admin@123', source: '弱口令',
    })
    rep = store.scoreReport(eng)
    item = rep.items.find((x) => x.code === 'web-app')
    ok(item && item.incomplete === false, 'M11：补登凭据后 web-app 复现链完整')
  }

  /* ─────────────────────────────── M12 / M13 ─────────────────────────────── */
  console.log('\n— M12 / M13 importBundle 事务与服务去重')
  {
    const eng = store.openEngagement('M12 导入事务').id
    const db = store.db(eng)
    let badErr = null
    try { store.importBundle(eng, { scan: { tool: 'bad-scan' }, assets: [{ ip: null }] }) } catch (error) { badErr = error }
    ok(badErr !== null, 'M12：导入失败确实抛错（' + String(badErr && badErr.message) + '）')
    ok(db.prepare('SELECT COUNT(*) AS n FROM scan_run').get().n === 0, 'M12：失败回滚后不留 completed 的 scan_run 记录')
    ok(db.prepare('SELECT COUNT(*) AS n FROM asset').get().n === 0, 'M12：失败回滚后不留半截资产')
    db.exec('BEGIN')
    let nestedErr = null
    try { store.importBundle(eng, { scan: { tool: 'nested' }, assets: [{ ip: '10.77.0.1' }] }) } catch (error) { nestedErr = error }
    db.exec('ROLLBACK')
    ok(nestedErr === null, 'M12：importBundle 可在调用方事务内用 SAVEPOINT 执行（不报事务嵌套错误）')
    ok(db.prepare('SELECT COUNT(*) AS n FROM scan_run').get().n === 0
      && db.prepare('SELECT COUNT(*) AS n FROM asset').get().n === 0,
    'M12：外层事务回滚同时撤销 scan_run 与资产')
    const okImp = store.importBundle(eng, { scan: { tool: 'ok-scan' }, assets: [{ ip: '10.77.0.2' }] })
    ok(okImp.scan_run_id > 0
      && db.prepare('SELECT status FROM scan_run WHERE id = ?').get(okImp.scan_run_id).status === 'completed',
    'M12：成功导入保留 completed 的 scan_run 记录')

    const eng13 = store.openEngagement('M13 service 去重').id
    store.importBundle(eng13, {
      assets: [{ ip: '10.78.0.5', ports: [{ port: 8080, proto: 'tcp', service: 'http', product: 'nginx', version: '1.0', banner: 'nginx' }] }],
    })
    store.importBundle(eng13, {
      assets: [{ ip: '10.78.0.5', ports: [{ port: 8080, proto: 'tcp', service: 'http', product: 'apache', version: '2.4', banner: 'apache' }] }],
    })
    const svcRows = store.db(eng13).prepare('SELECT * FROM service').all()
    ok(svcRows.length === 1 && svcRows[0].product === 'apache' && svcRows[0].version === '2.4',
      'M13：同一端口重复导入只保留一条 service 并刷新字段（实际 ' + svcRows.length + ' 条）')
    const a13 = store.listAssets(eng13, {}).items.find((a) => a.ip === '10.78.0.5')
    ok(a13 && a13.ports.length === 1, 'M13：资产详情的 ports 不因重复导入出现重复行')
  }

  /* ─────────────────────────────── M14 ─────────────────────────────── */
  console.log('\n— M14 legacy 报告不再硬编码分数')
  {
    const eng = store.openEngagement('M14 legacy').id
    store.addScoreHit(eng, {
      code: 'terminal-access', points: 10, target: 'pc-001', evidence: '受控终端 1',
      note: '收口复核校正：档位下调',
    })
    store.addScoreHit(eng, { code: 'terminal-access', points: 5, target: 'pc-002', evidence: '受控终端 2' })
    const rep = store.scoreReport(eng, { layout: 'legacy' })
    ok(!rep.markdown.includes('16180') && !rep.markdown.includes('16090'),
      'M14：legacy 报告不再输出写死的 16180/16090')
    ok(rep.markdown.includes('档位校正') && rep.markdown.includes('其中校正条目 10 分'),
      'M14：档位校正段落按有效分动态计算')
    ok(rep.markdown.includes('本报告计分合计 ' + rep.summary.points + ' 分'), 'M14：校正段落合计与实际 summary 一致')
  }

  /* ─────────────────────────────── L2 ─────────────────────────────── */
  console.log('\n— L2 addCredential upsert 字段')
  {
    const eng = store.openEngagement('L2 凭据字段').id
    store.importBundle(eng, { assets: [{ ip: '10.20.1.5', scope: 'internal' }] })
    const asset = store.listAssets(eng, {}).items[0]
    store.addCredential(eng, {
      host: '10.20.1.5', username: 'root', secret_type: 'password', secret_value: 'p1',
      source: 'old-source', tool: 'old-tool', found_by_agent: 'recon',
    })
    store.addCredential(eng, {
      host: '10.20.1.5', username: 'root', secret_type: 'password', secret_value: 'p2',
      source: 'new-source', tool: 'new-tool', found_by_agent: 'exploit', asset_id: asset.id,
    })
    let row = store.listCredentials(eng, { host: '10.20.1.5' }).find((c) => c.username === 'root')
    ok(row && row.secret_value === 'p2' && row.source === 'new-source' && row.tool === 'new-tool'
      && row.found_by_agent === 'exploit' && Number(row.asset_id) === Number(asset.id),
    'L2：重复登记刷新 secret_value/source/tool/found_by_agent/asset_id')
    store.addCredential(eng, { host: '10.20.1.5', username: 'root', secret_type: 'password', secret_value: 'p3' })
    row = store.listCredentials(eng, { host: '10.20.1.5' }).find((c) => c.username === 'root')
    ok(row.secret_value === 'p3' && row.source === 'new-source' && row.tool === 'new-tool'
      && row.found_by_agent === 'exploit' && Number(row.asset_id) === Number(asset.id),
    'L2：未提供的 source/tool/found_by_agent/asset_id 保留旧值')
  }

  /* ─────────────────────────────── L3 / L7 ─────────────────────────────── */
  console.log('\n— L3 / L7 shell_type other 与默认状态 unknown')
  {
    ok(normalizeShellType('other') === 'custom' && normalizeShellType('其它') === 'custom'
      && normalizeShellType('custom') === 'custom', 'L3：normalizeShellType 接受 other/其它 别名并映射 custom')
    throws(() => normalizeShellType('bogus'), /webshell shell_type 非法/, 'L3：非法 shell_type 仍报错')
    ok(normalizeShellStatus('') === 'unknown', 'L7：normalizeShellStatus 空值默认 unknown（不再默认 online）')
    throws(() => normalizeShellStatus('bogus'), /webshell status 非法/, 'L7：非法 status 仍报错')
    const eng = store.openEngagement('L7 WebShell 默认状态').id
    const wsUnknown = store.addWebshell(eng, {
      url: 'http://10.9.0.1/ws.jsp', shell_type: 'other', pass_key: 'k1',
    })
    let row = store.listWebshells(eng).find((x) => x.id === wsUnknown.id)
    ok(row && row.shell_type === 'custom' && row.status === 'unknown',
      'L3/L7：addWebshell shell_type=other 入库 custom，未传 status 默认 unknown')
    const wsOnline = store.addWebshell(eng, {
      url: 'http://10.9.0.1/ws2.jsp', shell_type: 'behinder', pass_key: 'k2', status: 'online',
    })
    row = store.listWebshells(eng).find((x) => x.id === wsOnline.id)
    ok(row && row.status === 'online', 'L7：显式 status=online 正常入库')
    store.addWebshell(eng, { url: 'http://10.9.0.1/ws2.jsp', shell_type: 'behinder', pass_key: 'k2' })
    row = store.listWebshells(eng).find((x) => x.id === wsOnline.id)
    ok(row && row.status === 'online', 'L7：同入口重复登记未传 status 时保留原状态（不降级为 unknown）')
  }

  /* ─────────────────────────────── L8 ─────────────────────────────── */
  console.log('\n— L8 cleanup status 与 linkScoreHitStep')
  {
    const eng = store.openEngagement('L8 清理与关联').id
    ok(Array.isArray(CLEANUP_STATUSES) && CLEANUP_STATUSES.includes('kept'), 'L8：CLEANUP_STATUSES 白名单导出（open/done/kept）')
    throws(() => store.addCleanup(eng, { kind: 'webshell', status: 'bogus' }), /cleanup status 非法/, 'L8：addCleanup 非法 status 被拒绝')
    const c = store.addCleanup(eng, { kind: 'webshell', target: '10.9.0.1', location: '/x.jsp' })
    ok(c.status === 'open', 'L8：addCleanup 默认 status=open')
    throws(() => store.updateCleanup(eng, { id: c.id, status: 'bogus' }), /cleanup status 非法/, 'L8：updateCleanup 非法 status 被拒绝')
    const done = store.updateCleanup(eng, { id: c.id, status: 'done' })
    ok(done.status === 'done' && store.listCleanup(eng, { status: 'done' }).items.some((x) => x.id === c.id),
      'L8：updateCleanup 合法 status=done 生效且可按状态筛选')
    const hit = store.addScoreHit(eng, { code: 'terminal-access', points: 10, target: 'pc-link', evidence: '受控终端' })
    const step = store.addChainStep(eng, { stage: 'exploit', stage_code: 'internal', title: '关联步骤' })
    const linked = store.linkScoreHitStep(eng, hit.id, step.id)
    const hitRow = store.db(eng).prepare('SELECT step_id FROM score_hit WHERE id = ?').get(hit.id)
    ok(linked.hit_id === hit.id && Number(hitRow.step_id) === step.id, 'L8：linkScoreHitStep 正常关联写入 step_id')
    throws(() => store.linkScoreHitStep(eng, 999999, step.id), /score hit not found/, 'L8：linkScoreHitStep 拒绝不存在的 hit')
    throws(() => store.linkScoreHitStep(eng, hit.id, 999999), /attack step not found/, 'L8：linkScoreHitStep 拒绝不存在的 step')
  }

  /* ─────────────────────────────── L9 ─────────────────────────────── */
  console.log('\n— L9 scoreChain achieved 按 counted 判定')
  {
    const eng = store.openEngagement('L9 攻击链达成').id
    store.addScoreHit(eng, {
      code: 'web-app', target: 'http://self.example:8080/register',
      evidence: '自己注册 ztest', self_created: true,
    })
    let chain = store.scoreChain(eng)
    let webItem = chain.items.find((x) => x.code === 'web-app')
    ok(chain.summary.points === 0 && webItem && webItem.counted === false, 'L9：自建账号命中不计分')
    ok(!chain.achieved.some((p) => p.code === 'web-app') && chain.missing.some((p) => p.code === 'web-app'),
      'L9：自建账号命中不计入 scoreChain.achieved（仍算 missing）')
    store.addScoreHit(eng, { code: 'terminal-access', points: 10, target: 'pc-001', evidence: '办公 PC pc-001' })
    chain = store.scoreChain(eng)
    ok(chain.achieved.some((p) => p.code === 'terminal-access') && !chain.missing.some((p) => p.code === 'terminal-access'),
      'L9：真正计分的命中进入 achieved')
  }

  /* ─────────────────────────────── L10 ─────────────────────────────── */
  console.log('\n— L10 saveScorePoint 分值校验')
  {
    const eng = store.openEngagement('L10 自建分值').id
    throws(() => store.saveScorePoint(eng, { name: '负分点', code: 'neg-point', points: -100 }),
      /score point points 非法|负数/, 'L10：负分被拒绝')
    throws(() => store.saveScorePoint(eng, { name: '小数分', code: 'frac-point', points: 1.5 }),
      /整数/, 'L10：非整数分值被拒绝')
    throws(() => store.saveScorePoint(eng, { name: '超大分', code: 'huge-point', points: 1e12 }),
      /超出上限/, 'L10：超出上限分值被拒绝')
    const zero = store.saveScorePoint(eng, { name: '零分点', code: 'zero-point', points: 0 })
    ok(zero.points === 0 && zero.id > 0, 'L10：0 分自建点允许创建')
    const custom = store.saveScorePoint(eng, { name: '正常自建点', code: 'custom-point', points: 30 })
    ok(custom.points === 30, 'L10：合法自建点正常写入')
    const renamed = store.saveScorePoint(eng, { id: custom.id, name: '改名后的自建点' })
    ok(renamed.points === 30, 'L10：更新时未传 points 保留原分值（不清成 0）')
    throws(() => store.saveScorePoint(eng, { id: custom.id, name: '改名后的自建点', points: -1 }),
      /score point points 非法|负数/, 'L10：更新自建点时同样校验负分')
    const row = store.listScorePoints(eng).items.find((p) => p.id === custom.id)
    ok(row && row.name === '改名后的自建点' && Number(row.points) === 30, 'L10：非法更新不落库')
  }

  /* ─────────────────────────────── L13 ─────────────────────────────── */
  console.log('\n— L13 settings 原子写')
  {
    const sroot = join(root, 'settings-store')
    const first = writeSettings(sroot, { maxAgents: 5 })
    const second = writeSettings(sroot, { foo: 'bar' })
    const read = readSettings(sroot)
    ok(first.maxAgents === 5 && second.maxAgents === 5 && second.foo === 'bar'
      && read.maxAgents === 5 && read.foo === 'bar', 'L13：writeSettings 合并读取-写入且保留已有字段')
    ok(JSON.parse(readFileSync(settingsPathOf(sroot), 'utf8')).foo === 'bar', 'L13：落盘为合法 JSON')
    ok(readdirSync(sroot).every((f) => !f.includes('.tmp-')), 'L13：rename 后不残留临时文件')
  }

  /* ─────────────────────────────── L12 / PR-03 ─────────────────────────────── */
  console.log('\n— L12 / PR-03 skill-availability 名称净化与 obsolete 提示')
  {
    const oldSkill = checkSkill({
      name: 'old-skill', content: '# 旧技能\n用 redteam_chain_add 记录动作\n',
    }, { env: {} })
    ok(oldSkill.status === 'broken' && oldSkill.issues.some((i) => i.kind === 'obsolete' && i.tool === 'redteam_chain_add'),
      'PR-03：引用已移除 redteam_chain_add 的旧技能被判 obsolete/broken')
    ok(oldSkill.problems.some((p) => /已移除的工具/.test(p) && /redteam_chain_add/.test(p)),
      'PR-03：问题文本说明是旧版副本、工具已移除')
    ok(oldSkill.issues.some((i) => i.kind === 'obsolete' && /同步为随包新版/.test(String(i.fix || ''))),
      'PR-03：给出"同步随包新版"的修复提示')
    const negSkill = checkSkill({
      name: 'new-skill', content: '- `redteam_chain_add` 不再单独调，命令写进 score_hit\n',
    }, { env: {} })
    ok(negSkill.status === 'available' && !negSkill.issues.some((i) => i.kind === 'obsolete'),
      'PR-03："不再单独调 redteam_chain_add" 的说明不误判为 obsolete')
    ok(obsoleteRefsOf('redteam_chain_add 记动作').length === 1
      && obsoleteRefsOf('不再使用 redteam_chain_add').length === 0,
    'PR-03：obsoleteRefsOf 按语境区分旧用法与否定说明')
    const skillsRoot = join(root, 'skills-root')
    const outsideRoot = join(root, 'skills-outside')
    mkdirSync(skillsRoot, { recursive: true })
    mkdirSync(outsideRoot, { recursive: true })
    writeFileSync(join(skillsRoot, 'ok.md'), '# ok\n', 'utf8')
    writeFileSync(join(outsideRoot, 'secret.md'), '# secret\n', 'utf8')
    ok(readSkillFromRoot(skillsRoot, 'ok')?.content.includes('ok'), 'L12：readSkillFromRoot 正常同名技能仍可读取')
    ok(readSkillFromRoot(skillsRoot, '../skills-outside/secret') === null, 'L12：readSkillFromRoot 拒绝 ../ 穿越技能名')
    ok(readSkillFromRoot(skillsRoot, 'sub/ok') === null, 'L12：readSkillFromRoot 拒绝带路径分隔符的技能名')
    symlinkSync(join(outsideRoot, 'secret.md'), join(skillsRoot, 'link.md'))
    ok(readSkillFromRoot(skillsRoot, 'link') === null, 'L12：readSkillFromRoot 拒绝符号链接逃逸')
  }

  /* ─────────────────────────────── F6 / F8 ─────────────────────────────── */
  console.log('\n— F6 / F8 consoleDigest.artifacts 与 listVulns.shot_count')
  {
    const eng = store.openEngagement('F6 未读摘要').id
    store.addCredential(eng, { host: '10.30.0.1', username: 'u', secret_type: 'password', secret_value: 'p' })
    store.addAccess(eng, { host: '10.30.0.1', username: 'u', method: 'ssh' })
    store.addAttackFile(eng, { target: '10.30.0.1', name: 'exp.sh', kind: 'exp', evidence: '回显 uid=0', content: 'id' })
    const digest = store.consoleDigest(eng)
    ok(digest.sections.artifacts && digest.sections.artifacts.count === 3
      && typeof digest.sections.artifacts.at === 'string',
    'F6：consoleDigest 增加 artifacts 段（凭据+访问+攻击文件计数与最近时间）')
    ok(digest.sections.attackfiles && digest.sections.attackfiles.count === 1,
      'F6：原有 attackfiles 段保留（向后兼容）')
    const v1 = store.addVuln(eng, {
      title: '有截图的漏洞', severity: 'high', status: 'confirmed',
      target: 'http://10.30.0.1/a', evidence: 'x',
    })
    const v2 = store.addVuln(eng, {
      title: '无截图的漏洞', severity: 'low', status: 'candidate',
      target: 'http://10.30.0.1/b', evidence: 'x',
    })
    store.addShot(eng, {
      data_base64: Buffer.from('PNGDATA').toString('base64'), file: 'vuln-shot.png',
      vuln_id: v1.id, target: '10.30.0.1', label: '漏洞截图',
    })
    const vulns = store.listVulns(eng, { limit: 50 }).items
    ok(vulns.find((v) => v.id === v1.id)?.shot_count === 1, 'F8：listVulns 返回 shot_count（关联截图的漏洞 = 1）')
    ok(vulns.find((v) => v.id === v2.id)?.shot_count === 0, 'F8：无截图漏洞 shot_count = 0')
    const viaOp = dispatch(store, { op: 'vulns', engagement: eng, limit: 50 })
    ok(viaOp.ok === true && viaOp.items.find((v) => v.id === v1.id)?.shot_count === 1,
      'F8：dispatch op=vulns 同样带 shot_count')
  }

  /* ─────────────────────────────── F3 ─────────────────────────────── */
  console.log('\n— F3 store 侧 engagement/prompts 路径防护')
  {
    const evilDir = join(root, 'engagements-evil')
    ok(!existsSync(evilDir), 'F3：（前置）engagements-evil 不存在')
    throws(() => store.dirOf('../engagements-evil'), /engagement id 非法/, 'F3：dirOf 拒绝 ../ 路径穿越')
    throws(() => store.dirOf('a/b'), /engagement id 非法/, 'F3：dirOf 拒绝多段路径')
    throws(() => store.dirOf('..'), /engagement id 非法/, 'F3：dirOf 拒绝 ..')
    throws(() => store.dirOf(''), /engagement id 非法/, 'F3：dirOf 拒绝空 id')
    throws(() => store.promptsDirOf('../engagements-evil'), /engagement id 非法/, 'F3：promptsDirOf 经 dirOf 拒绝穿越')
    let saveErr = null
    try { store.savePrompt('../engagements-evil', 'plan', 'PWNED') } catch (error) { saveErr = error }
    ok(saveErr !== null && /engagement id 非法/.test(saveErr.message), 'F3：savePrompt 拒绝路径穿越的 engagement')
    let resetErr = null
    try { store.resetPrompts('../engagements-evil') } catch (error) { resetErr = error }
    ok(resetErr !== null && /engagement id 非法/.test(resetErr.message), 'F3：resetPrompts 拒绝路径穿越的 engagement')
    const d1 = dispatch(store, { op: 'savePrompt', engagement: '../engagements-evil', role: 'plan', content: 'PWNED' })
    const d2 = dispatch(store, { op: 'prompts', engagement: '../engagements-evil' })
    ok(d1.ok === false && /非法/.test(String(d1.error || '')) && d2.ok === false,
      'F3：dispatch savePrompt/prompts 路径穿越均返回 ok:false')
    ok(!existsSync(evilDir), 'F3：路径穿越未在数据根外创建目录/文件')
    let unknownErr = null
    try { store.savePrompt('no-such-engagement', 'plan', 'x') } catch (error) { unknownErr = error }
    ok(unknownErr !== null && /engagement not found/.test(unknownErr.message),
      'F3：savePrompt 对未知 engagement 被拒绝（不建目录）')
    const unknownList = store.listPrompts('no-such-engagement')
    ok(unknownList.length === 7 && !existsSync(join(root, 'engagements', 'no-such-engagement')),
      'F3：listPrompts 对未知 engagement 不产生磁盘目录（返回空角色列表）')
    const dUnknown = dispatch(store, { op: 'prompts', engagement: 'no-such-engagement' })
    ok(dUnknown.ok === false && /not found/.test(String(dUnknown.error || '')),
      'F3：dispatch prompts 对未知 engagement 返回 ok:false（不伪装成功）')
    const f3Eng = store.openEngagement('F3 路径防护').id
    const valid = store.savePrompt(f3Eng, 'plan', '# 自定义人设')
    ok(valid.role === 'plan' && valid.bytes > 0, 'F3：合法 engagement 仍可保存提示词')
  }

  /* ─────────────────────────────── M2 补充 ─────────────────────────────── */
  console.log('\n— M2 补充：addScoreHit 关联 id 存在性校验')
  {
    const eng = store.openEngagement('M2 关联校验').id
    throws(() => store.addScoreHit(eng, { code: 'server-host', asset_id: 999999, evidence: 'x' }),
      /asset not found：asset_id=999999/, 'M2：不存在的 asset_id 被拒绝')
    throws(() => store.addScoreHit(eng, { code: 'server-host', vuln_id: 999999, evidence: 'x' }),
      /vuln not found：vuln_id=999999/, 'M2：不存在的 vuln_id 被拒绝')
    throws(() => store.addScoreHit(eng, { code: 'server-host', step_id: 999999, evidence: 'x' }),
      /attack step not found：step_id=999999/, 'M2：不存在的 step_id 被拒绝')
    throws(() => store.addScoreHit(eng, { code: 'server-host', asset_id: 'abc', evidence: 'x' }),
      /asset_id 非法/, 'M2：非数字 asset_id 被拒绝')
    store.importBundle(eng, { assets: [{ ip: '10.99.0.9', scope: 'internal' }] })
    const asset = store.listAssets(eng, {}).items[0]
    const vuln = store.addVuln(eng, {
      asset_id: asset.id, title: '关联校验', severity: 'high', status: 'confirmed',
      target: '10.99.0.9:22', evidence: 'x',
    })
    const step = store.addChainStep(eng, {
      stage: 'exploit', stage_code: 'internal', title: '关联步骤', asset_id: asset.id, vuln_id: vuln.id,
    })
    const hit = store.addScoreHit(eng, {
      code: 'server-host', asset_id: asset.id, vuln_id: vuln.id, step_id: step.id,
      target: '10.99.0.9:22', evidence: 'root',
    })
    const row = store.db(eng).prepare('SELECT asset_id, vuln_id, step_id FROM score_hit WHERE id = ?').get(hit.id)
    ok(hit.id > 0 && Number(row.asset_id) === asset.id && Number(row.vuln_id) === vuln.id
      && Number(row.step_id) === step.id, 'M2：合法 asset/vuln/step id 正常写入')
  }

  /* ─────────────────────────────── L5 ─────────────────────────────── */
  console.log('\n— L5 迁移失败显形与归档失败不丢历史')
  {
    const eng = store.openEngagement('L5 归档失败').id
    const runs = join(store.dirOf(eng), 'runs')
    rmSync(runs, { recursive: true, force: true })
    writeFileSync(runs, 'not-a-dir', 'utf8')
    const db = store.db(eng)
    const ts = new Date().toISOString()
    const pid = Number(db.prepare(`INSERT INTO score_point(code, name, category, points, enabled, sort_order, created_at, updated_at, legacy, builtin)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run('legacy-archive-test', '旧口径测试点', '旧', 10, 1, 0, ts, ts, 1, 0).lastInsertRowid)
    db.prepare('INSERT INTO score_hit(point_id, target, evidence, recorded_at) VALUES(?,?,?,?)')
      .run(pid, '10.0.0.1', '旧命中', ts)
    const seeded = store.seedScorePoints(eng)
    ok(seeded.archive_failed === true && seeded.purge_deferred === true
      && /EEXIST|ENOTDIR|EISDIR|runs/.test(String(seeded.archive_error || '')),
    'L5：归档写盘失败时返回 archive_failed/purge_deferred 标记（不再空吞）')
    ok(db.prepare('SELECT COUNT(*) AS n FROM score_point WHERE id = ?').get(pid).n === 1
      && db.prepare('SELECT COUNT(*) AS n FROM score_hit WHERE point_id = ?').get(pid).n === 1,
    'L5：归档失败时不删除旧得分点与历史命中')
    rmSync(runs, { force: true })
    mkdirSync(runs, { recursive: true })
    const seeded2 = store.seedScorePoints(eng)
    ok(seeded2.purgedLegacyPoints === 1 && seeded2.purgedLegacyHits === 1, 'L5：归档恢复后旧点与命中正常清理')
    ok(readdirSync(runs).some((f) => /^legacy-score-.*\.json$/.test(f)), 'L5：清理前确实留下 legacy-score 归档文件')
    ok(db.prepare('SELECT COUNT(*) AS n FROM score_hit WHERE point_id = ?').get(pid).n === 0, 'L5：归档成功后历史命中已清理')

    const ro = new DatabaseSync(':memory:')
    ro.exec('CREATE TABLE asset (id INTEGER PRIMARY KEY, ip TEXT)')
    ro.exec('PRAGMA query_only = ON')
    throws(() => migrate(ro), /迁移失败：asset\.test_status/, 'L5：ALTER 失败不再被静默吞掉（migrate 抛明确迁移错误）')
    ro.close()
    const rok = new DatabaseSync(':memory:')
    rok.exec('CREATE TABLE poc (id INTEGER PRIMARY KEY, code TEXT, title TEXT)')
    rok.exec('PRAGMA query_only = ON')
    throws(() => migrateKnowledge(rok), /迁移失败：poc\.category/, 'L5：migrateKnowledge 补列失败显式抛错')
    rok.close()
  }
} finally {
  for (const s of stores) {
    try { s.close() } catch { /* 忽略 */ }
  }
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
}

console.log(`\n通过 ${pass}/${pass + fail}`)
process.exit(fail === 0 ? 0 : 1)
