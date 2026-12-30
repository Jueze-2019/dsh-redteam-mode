/**
 * updateWebshell / updateTunnel 回归测试
 *
 * 背景：v0.16.2 的「对外隧道必须认证」校验块被误插进 `updateWebshell`，
 * 其中引用了只属于 `updateTunnel` 的 `tId`：
 *   · 任何带字段的 `redteam_webshell_update` 都会抛 `ReferenceError: tId is not defined`；
 *   · `probeSessions` 里回写 WebShell 状态的调用又包在 try/catch 中，异常被静默吞掉；
 *   · 与此同时 `updateTunnel` 反而没有认证校验，active 隧道可被改成无认证。
 *
 * 跑法：node packages/redteam-store/test/update-regression.test.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { RedteamStore } from '../lib/core.js'

let pass = 0
let fail = 0
const ok = (cond, msg) => {
  if (cond) { pass += 1; console.log(`  ✓ ${msg}`) } else { fail += 1; console.log(`  ✗ ${msg}`) }
}

const root = mkdtempSync(join(tmpdir(), 'rt-update-'))
try {
  const store = new RedteamStore(root)
  const { id } = store.openEngagement('update 回归测试')

  console.log('— updateWebshell：不再误触隧道认证校验')
  const ws = store.addWebshell(id, { url: 'http://127.0.0.1:9/a.jsp', shell_type: 'behinder', pass_key: 'k1' })
  let wsError = null
  try {
    store.updateWebshell(id, ws.id, {
      status: 'offline', check_note: 'manual', privilege: 'www-data', note: 'note-1',
      secret_ref: 'runs/ws-1.txt', shell_type: 'godzilla', latency_ms: 12, last_check: '2026-12-30T00:00:00.000Z',
    })
  } catch (error) { wsError = error }
  ok(wsError === null, 'updateWebshell 带字段更新不抛 ReferenceError（无需任何隧道）')
  const wsRow = store.listWebshells(id).find((x) => x.id === ws.id)
  ok(wsRow !== undefined
    && wsRow.status === 'offline'
    && wsRow.check_note === 'manual'
    && wsRow.privilege === 'www-data'
    && wsRow.note === 'note-1'
    && wsRow.secret_ref === 'runs/ws-1.txt'
    && wsRow.shell_type === 'godzilla'
    && wsRow.latency_ms === 12
    && wsRow.last_check === '2026-12-30T00:00:00.000Z',
  'updateWebshell 的状态/说明/权限/凭据引用/类型/探测字段全部落库')

  let noFieldError = null
  try { store.updateWebshell(id, ws.id, { unknown_field: 'x' }) } catch (error) { noFieldError = error }
  ok(noFieldError !== null && /nothing to update/.test(noFieldError.message), 'updateWebshell 无有效字段仍报 nothing to update')
  let noWsError = null
  try { store.updateWebshell(id, 999999, { status: 'offline' }) } catch (error) { noWsError = error }
  ok(noWsError !== null && /webshell not found/.test(noWsError.message), 'updateWebshell 对不存在的 id 报 webshell not found')

  console.log('— probeSessions：WebShell 状态回写不再被静默吞掉')
  const server = createServer((_req, res) => { res.statusCode = 200; res.end('ok') })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const onlineWs = store.addWebshell(id, {
      url: `http://127.0.0.1:${port}/probe.jsp`, shell_type: 'behinder', pass_key: 'k2', status: 'offline',
    })
    const probed = await store.probeSessions(id, { timeoutMs: 2000 })
    const gotOnline = probed.webshells.find((x) => x.id === onlineWs.id)
    const gotOffline = probed.webshells.find((x) => x.id === ws.id)
    ok(gotOnline !== undefined && gotOnline.status === 'online', 'probeSessions 对可访问 WebShell 返回 online')
    ok(gotOffline !== undefined && gotOffline.status === 'offline', 'probeSessions 对不可访问 WebShell 返回 offline')
    const onlineRow = store.listWebshells(id).find((x) => x.id === onlineWs.id)
    const offlineRow = store.listWebshells(id).find((x) => x.id === ws.id)
    ok(onlineRow !== undefined && onlineRow.status === 'online' && typeof onlineRow.last_check === 'string' && onlineRow.last_check !== '',
      'probeSessions 把 online 状态与 last_check 写回数据库')
    ok(offlineRow !== undefined && offlineRow.status === 'offline', 'probeSessions 把 offline 状态写回数据库')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }

  console.log('— updateTunnel：active 隧道必须保持要求的认证')
  const frpCred = store.addCredential(id, { host: '127.0.0.1', username: 'frp-u', secret_type: 'token', secret_value: 'TestOnlyToken' })
  const frp = store.addTunnel(id, {
    kind: 'frp', listen: '0.0.0.0:7000', entry: '目标 → 我的 VPS:7000',
    entry_kind: 'target-outbound', auth_mode: 'token', auth_ref: String(frpCred.id),
  })
  let downgradeError = null
  try {
    store.updateTunnel(id, frp.id, { auth_mode: 'none', auth_ref: '', status: 'active' })
  } catch (error) { downgradeError = error }
  ok(downgradeError !== null && /必须配置认证/.test(downgradeError.message),
    'updateTunnel 拒绝把 active 的 frp 隧道降级为无认证')
  let frpRow = store.listTunnels(id).find((x) => x.id === frp.id)
  ok(frpRow.auth_mode === 'token' && frpRow.auth_ref === String(frpCred.id) && frpRow.auth_status === 'ok',
    '被拒绝的降级不落库（认证字段与 auth_status 保持原样）')

  let badModeError = null
  try { store.updateTunnel(id, frp.id, { auth_mode: 'bogus', status: 'active' }) } catch (error) { badModeError = error }
  ok(badModeError !== null && /auth_mode 非法/.test(badModeError.message), 'updateTunnel 拒绝非法 auth_mode')
  let badRefError = null
  try { store.updateTunnel(id, frp.id, { auth_mode: 'basic', auth_ref: 'not-an-id', status: 'active' }) } catch (error) { badRefError = error }
  ok(badRefError !== null && /auth_ref 必须是凭据 ID/.test(badRefError.message),
    'updateTunnel 要求 basic/token 的 auth_ref 是凭据 ID')
  let missingCredError = null
  try { store.updateTunnel(id, frp.id, { auth_mode: 'token', auth_ref: '999999', status: 'active' }) } catch (error) { missingCredError = error }
  ok(missingCredError !== null && /凭据不存在/.test(missingCredError.message), 'updateTunnel 校验 auth_ref 指向的凭据存在')

  const normalized = store.updateTunnel(id, frp.id, { auth_mode: 'TOKEN', auth_ref: String(frpCred.id), status: 'active', check_note: 'ok' })
  frpRow = store.listTunnels(id).find((x) => x.id === frp.id)
  ok(normalized.updated === true && frpRow.auth_mode === 'token' && frpRow.status === 'active' && frpRow.check_note === 'ok',
    'updateTunnel 接受合法认证更新并规范化 auth_mode')
  const down = store.updateTunnel(id, frp.id, { status: 'down', check_note: 'closed' })
  frpRow = store.listTunnels(id).find((x) => x.id === frp.id)
  ok(down.updated === true && frpRow.status === 'down', 'updateTunnel 允许把隧道标记为 down')

  const loop = store.addTunnel(id, { kind: 'socks5', listen: '127.0.0.1:1080', entry: '本地代理', entry_kind: 'target-http' })
  const loopUp = store.updateTunnel(id, loop.id, { status: 'active' })
  ok(loopUp.updated === true, '仅本机回环监听的隧道可无认证保持 active')

  const cred2 = store.addCredential(id, { host: '127.0.0.1', username: 's5-u', secret_type: 'password', secret_value: 'ExamplePass123' })
  const suo = store.addTunnel(id, {
    kind: 'suo5', listen: '0.0.0.0:1081', entry: '公网 suo5', entry_kind: 'target-http',
    auth_mode: 'basic', auth_ref: 'credential:' + cred2.id,
  })
  let wrongModeError = null
  try {
    store.updateTunnel(id, suo.id, { auth_mode: 'token', auth_ref: String(cred2.id), status: 'active' })
  } catch (error) { wrongModeError = error }
  ok(wrongModeError !== null && /必须配置认证/.test(wrongModeError.message),
    'updateTunnel 拒绝把公网 suo5 的认证方式改成与要求不符的 token')

  let noTunnelError = null
  try { store.updateTunnel(id, 999999, { note: 'x' }) } catch (error) { noTunnelError = error }
  ok(noTunnelError !== null && /tunnel not found/.test(noTunnelError.message), 'updateTunnel 对不存在的 id 报 tunnel not found')
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n通过 ${pass}/${pass + fail}`)
if (fail > 0) process.exit(1)
