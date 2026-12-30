/**
 * RedTeam 控制台 —— Host 半侧
 *
 * 职责：为浏览器半侧提供一条 Package 私有的 HTTP 桥接 `POST /redteam/api`：
 *   · 资产库相关 op 转交 `ctx.redteam`（dsh-redteam-store 发布的进程级服务）；
 *   · 会话连通性 op（probeSessions）在 host 侧真实发起 TCP/HTTP 探测；
 *   · 技能目录 op（skillCatalog / skillRead）直接读 `ctx.skills`，按红队 preset
 *     的 standing scope 取目录——技能由 DSH 原生 skill 体系管理（$DSH_HOME/skills、
 *     项目 .dsh/skills、.agents/skills），控制台只做浏览。
 *
 * 为什么走 webServer 而不是 typert/@Remote：本包与 store 包都刻意保持零外部依赖
 * （profile 下解析不到 node_modules），具名路由是最小且稳定的接缝。
 * 跨源请求由 Origin/Host 校验挡住（同源 POST 才放行）。
 */
import { fileURLToPath } from 'node:url'
import { resolve, join } from 'node:path'
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dispatch, dispatchAsync } from '../../redteam-store/lib/core.js'
/* 技能可用性判定与 redteam_preflight 共用同一份实现（环境变量 / 本机路径 / 占位符） */
import { checkSkill, summarizeSkills } from '../../redteam-store/lib/skill-availability.js'
import { maxAgentsOf, maxAgentsSourceOf, saveMaxAgents, DEFAULT_MAX_AGENTS, MAX_AGENTS_LIMIT } from '../../redteam-store/lib/settings.js'

/** 本包自带技能目录（随包分发；dev 安装的 UI 包没有 skills/，此时恒为 false）。 */
const PLUGIN_SKILLS_DIR = (() => {
  try { return resolve(fileURLToPath(new URL('../skills/', import.meta.url))) } catch { return null }
})()
/** 目录比较要规范化：注册表给的是 `/a/b/skills`，URL 拼出来可能带结尾斜杠。 */
const sameDir = (a, b) => {
  if (a === null || b === null) return false
  try { return resolve(a) === resolve(b) } catch { return false }
}

/**
 * 读取某根会话的直接子会话。
 *
 * DSH 0.4 的 `ctx.subagents` 已移除 `listChildren`，改用 `listDescendants(rootSessionId)`：
 * 返回整棵子树并带 `parentId`/`depth`，这里按 `parentId === rootId` 取直接子级；
 * 旧版 DSH 没有 `listDescendants` 时回退 `listChildren`。
 *
 * @param subagents - subagents 服务。
 * @param rootId - 根会话 id。
 * @returns 直接子会话条目数组。
 */
async function directChildEntries(subagents, rootId) {
  if (subagents !== undefined && subagents !== null && typeof subagents.listDescendants === 'function') {
    const entries = await subagents.listDescendants(rootId)
    const rows = Array.isArray(entries) ? entries : []
    return rows.filter((e) => e && e.kind === 'child'
      && (e.parentId === undefined || e.parentId === null || String(e.parentId) === String(rootId)))
  }
  if (subagents !== undefined && subagents !== null && typeof subagents.listChildren === 'function') {
    const entries = await subagents.listChildren(rootId)
    return Array.isArray(entries) ? entries : []
  }
  throw new Error('subagents 注册表没有可用的子会话列表 API')
}

/** 技能分类放在 description 的 `【分类】` 前缀里。
 *  原因：DSH 模型侧技能目录只渲染 name + description，frontmatter 的 category 不会进清单；
 *  把分类写进描述，模型检索和面板分组才能同时看到。 */
const skillCategoryOf = (description) => {
  const m = /^【([^】]{1,12})】/.exec(String(description || ''))
  return m === null ? '未分类' : m[1]
}

/** Cordis 插件名。 */
export const name = 'redteam-ui'

/** 硬依赖：资产库服务 + 浏览器 HTTP 载体 + 技能注册表 + preset 名册（技能目录按红队 scope 读）。 */
export const inject = ['redteam', 'webServer', 'skills', 'agentPresets']

/** 请求体上限（资产导入可能较大）。 */
const MAX_BODY_BYTES = 8 * 1024 * 1024

/* ------------------------------------------------------------------ 版本与更新 */

/** 运行 shell 命令，带超时；返回 `{ code, stdout, stderr, timedOut }`。 */
function run(command, args, options = {}) {
  return new Promise((resolvePromise) => {
    let child
    try {
      /* ⚠️ 两个参数必须显式给对：
         · env 必须传 process.env —— spawn 默认给的是空环境，空 PATH 下
           npm/pnpm 会直接 `spawn npm ENOENT`（版本检查永远失败）；
         · cwd 必须是**真实存在**的目录 —— 传一个不存在的路径同样是 ENOENT
           （报错长得像"命令找不到"，很容易误判）。 */
      const cwd = typeof options.cwd === 'string' && options.cwd !== '' && existsSync(options.cwd) ? options.cwd : undefined
      child = spawn(command, args, {
        cwd,
        env: options.env || process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolvePromise({ code: -1, stdout: '', stderr: error && error.message ? error.message : String(error) })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const done = (value) => { if (!settled) { settled = true; resolvePromise(value) } }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* 忽略 */ }
      done({ code: -1, stdout: stdout, stderr: stderr, timedOut: true })
    }, Math.max(Number(options.timeoutMs) || 30000, 1000))
    child.stdout.on('data', (c) => { stdout += c.toString('utf8') })
    child.stderr.on('data', (c) => { stderr += c.toString('utf8') })
    child.on('error', (error) => { clearTimeout(timer); done({ code: -1, stdout: stdout, stderr: String((error && error.message) || error) }) })
    child.on('close', (code) => { clearTimeout(timer); done({ code: code === null ? -1 : code, stdout: stdout, stderr: stderr }) })
  })
}

/** 本插件包身份（由 store 壳读取 package.json 后挂上；读不到则报"未知版本"）。 */
function pluginIdentity(ctx) {
  const store = ctx.redteam
  const info = store && store.plugin ? store.plugin : null
  return {
    name: (info && info.name) || 'dsh-redteam-mode',
    version: (info && info.version) || null,
    description: (info && info.description) || '',
    homepage: (info && info.homepage) || null,
  }
}

/** profile 目录：DSH 的 `ctx.baseUrl` 就是它（loader.internal.import(name, profileDir) 的 base）。
    注意它在不同 DSH 版本里可能是**文件路径**，也可能是 `file://` URL —— 后者直接当路径用会
    读不到 package.json 与 node_modules，把正常的包安装误判成"开发态（源码软链）"，
    于是更新按钮永远点不动。 */
function profileDirOf(ctx) {
  try {
    const base = ctx.baseUrl
    if (typeof base === 'string' && base.length > 0) {
      return base.startsWith('file:') ? fileURLToPath(base) : base
    }
  } catch { /* 忽略 */ }
  const home = process.env.DSH_HOME || join(process.env.HOME || '', '.dsh')
  return join(home, 'profiles', 'web')
}

/** 读 profile 的 package.json（依赖声明 + dsh.profile.bundles）。 */
function readProfilePackage(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  } catch { return null }
}

/** 包管理器：profile 里有 pnpm-lock / pnpm-workspace 就用 pnpm，否则 npm。 */
function packageManagerOf(dir) {
  if (existsSync(join(dir, 'pnpm-lock.yaml')) || existsSync(join(dir, 'pnpm-workspace.yaml'))) return 'pnpm'
  return 'npm'
}

/**
 * 更新前置检查：装的是不是发布版（profile 里能不能解析到这个包名）、
 * 有没有智能体正在跑（更新要重启 dsh web，会把它们打断）。
 */
async function updatePreflight(ctx) {
  const dir = profileDirOf(ctx)
  const pkg = pluginIdentity(ctx)
  const profilePkg = readProfilePackage(dir)
  const deps = (profilePkg && profilePkg.dependencies) || {}
  const declared = typeof deps[pkg.name] === 'string' ? deps[pkg.name] : null
  const installedDir = join(dir, 'node_modules', pkg.name)
  const blockers = []
  const notes = []

  /* ① 装法：profile 依赖里没有这个包名，且 node_modules 里也没有它 —— 是本地源码软链/
     手动挂载的开发态。**不再拦住更新**：包管理器照常能把发布版装进 profile（等于把开发态
     换成正式安装），只是要明确提醒"本地源码改动不再生效"。 */
  const installedInNodeModules = existsSync(join(installedDir, 'package.json'))
  const sourceInstall = declared === null && !installedInNodeModules
  if (sourceInstall) {
    notes.push('当前是**本地源码安装**（profile 依赖里没有 ' + pkg.name + '）：点击更新会把发布版'
      + '装进 profile 的 node_modules，本地源码改动不再生效；装完这次以后就能正常用一键更新。')
  }

  /* ② 有智能体在跑：重启会打断它们 */
  let running = []
  try {
    const subagents = ctx.get('subagents')
    const sessions = ctx.get('sessions')
    if (subagents !== undefined && subagents !== null && sessions !== undefined && sessions !== null && typeof sessions.list === 'function') {
      const roots = sessions.list().filter((s) => {
        const header = s && s.header
        return header && (header.parentSession === undefined || header.parentSession === null)
      })
      for (const root of roots) {
        try {
          const kids = await directChildEntries(subagents, root.id)
          for (const k of Array.isArray(kids) ? kids : []) {
            if (k && k.kind === 'child' && k.activity === 'running') running.push({ session: String(root.id), label: k.label || String(k.id) })
          }
        } catch { /* 单个会话读不到不影响其它 */ }
      }
    }
  } catch { /* 注册表不可用就不挡（只是少了一层保护） */ }
  if (running.length > 0) {
    blockers.push('有 ' + running.length + ' 个智能体正在跑（' + running.map((r) => r.label).join('、') + '）：更新要重启 dsh web，会打断它们。请等它们结束。')
  }
  return { dir, declared, packageManager: packageManagerOf(dir), sourceInstall, running, blockers, notes }
}

/** 更新源：GitHub Release（不再依赖 npm registry / npm 账号）。 */
const UPDATE_REPO = 'Jueze-2019/dsh-redteam-mode'
const UPDATE_CACHE_MS = 60 * 1000
let updateReleaseCache = null

function githubReleaseVersion(release) {
  return String((release && release.tag_name) || '').replace(/^v/, '')
}

/** 只接受 GitHub Release 资产的下载地址；防止 API 返回/被篡改成任意 URL。 */
export function githubAssetUrl(asset) {
  const raw = String((asset && asset.browser_download_url) || '')
  let url
  try { url = new URL(raw) } catch { return null }
  if (url.protocol !== 'https:') return null
  const host = url.hostname.toLowerCase()
  if (host !== 'github.com' && host !== 'objects.githubusercontent.com' && !host.endsWith('.githubusercontent.com')) return null
  return raw
}

/** 从 Release JSON 里选 .tgz 资产（优先与版本同名的包）。 */
export function releaseAssetOf(release, version) {
  const assets = Array.isArray(release && release.assets) ? release.assets : []
  const tgz = assets.filter((a) => String(a && a.name || '').endsWith('.tgz'))
  if (tgz.length === 0) return null
  const preferred = tgz.find((a) => String(a.name).includes('dsh-redteam-mode-' + version))
    || tgz.find((a) => String(a.name).includes('dsh-redteam-mode'))
    || tgz[0]
  const url = githubAssetUrl(preferred)
  if (url === null) return null
  return { name: String(preferred.name), url, size: Number(preferred.size) || 0 }
}

export async function fetchGithubRelease(version) {
  const tag = version ? 'v' + String(version).replace(/^v/, '') : null
  const url = tag
    ? 'https://api.github.com/repos/' + UPDATE_REPO + '/releases/tags/' + encodeURIComponent(tag)
    : 'https://api.github.com/repos/' + UPDATE_REPO + '/releases/latest'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)
  let res
  try {
    res = await fetch(url, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-redteam-mode-update-check' },
      signal: controller.signal,
    })
  } catch (error) {
    clearTimeout(timer)
    return { ok: false, error: '连接 GitHub Release 失败：' + String((error && error.message) || error).slice(0, 200) }
  }
  clearTimeout(timer)
  if (!res.ok) {
    return {
      ok: false,
      error: '查询 GitHub Release 失败（HTTP ' + res.status + '）'
        + (res.status === 403 ? '：可能是 GitHub API 限流，稍后再试。' : ''),
    }
  }
  let release
  try { release = await res.json() } catch { return { ok: false, error: 'GitHub Release 返回不是 JSON。' } }
  const latest = githubReleaseVersion(release)
  if (!/^\d+\.\d+\.\d+/.test(latest)) return { ok: false, error: 'GitHub Release tag 不是版本号：' + String(release.tag_name || '') }
  const asset = releaseAssetOf(release, latest)
  if (asset === null) return { ok: false, error: 'GitHub Release ' + release.tag_name + ' 没有可用的 .tgz 附件。' }
  return {
    ok: true, latest, source: 'github', tag: release.tag_name,
    release_url: release.html_url || ('https://github.com/' + UPDATE_REPO + '/releases/tag/' + release.tag_name),
    asset,
  }
}

/** 查最新 GitHub Release；短缓存避免 UI 一次刷新打两次 API。 */
export async function checkLatest() {
  if (updateReleaseCache !== null && Date.now() - updateReleaseCache.at < UPDATE_CACHE_MS) {
    return updateReleaseCache.value
  }
  const value = await fetchGithubRelease(null)
  if (value.ok === true) updateReleaseCache = { at: Date.now(), value }
  return value
}

/** 按版本查 Release；用于“更新到指定版本”。 */
async function checkRelease(version) {
  const wanted = String(version || '').replace(/^v/, '')
  if (!/^\d+\.\d+\.\d+/.test(wanted)) return { ok: false, error: '版本号不合法：' + String(version) }
  return fetchGithubRelease(wanted)
}

/** `a < b`（只比较数字段，够用；预发布后缀按"更旧"处理）。 */
function versionLess(a, b) {
  const parse = (v) => String(v || '').split('-')[0].split('.').map((x) => Number(x) || 0)
  const [x, y] = [parse(a), parse(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    if ((x[i] || 0) < (y[i] || 0)) return true
    if ((x[i] || 0) > (y[i] || 0)) return false
  }
  return false
}

/**
 * 重启脚本：等旧进程退出 + 端口释放，再按同样的参数把 dsh web 拉起来。
 *
 * 生成的是一个**自包含的 node 脚本**（不是 shell 脚本），它做三件事：
 *   ① 等旧 pid 退出（最多 60 秒）；
 *   ② 等端口不再被监听（最多 30 秒，用 net 探测，不依赖 ss/lsof）；
 *   ③ spawn(command, ARGS_ARRAY) 以 argv 数组拉起新进程。
 *
 * 为什么不用 shell：原实现把命令与参数拼成 shell 串，需要一套手写引号转义
 * （单引号里套单引号、双引号再转义），任何一处漏掉就是命令注入 ——
 * 而这段脚本正是"由程序生成、以用户身份执行"的，最不该有注入面。
 * argv 数组交给 spawn 之后 shell 完全不参与，转义问题从根上消失。
 *
 * @param pid - 当前进程 pid（等它退出）。
 * @param port - dsh web 端口（等它释放）。
 * @param command - 可执行文件（通常是 process.argv[0]）。
 * @param args - 参数数组（process.argv.slice(1)）。
 * @param logPath - 日志文件路径（追加写）。
 * @param cwd - 新进程的工作目录。
 * @param execArgv - 启动当前进程的 node 参数（如 `--max-old-space-size`）；随 argv 一起传给新进程。
 * @returns 脚本正文。
 */
export function restartScript(pid, port, command, args, logPath, cwd, execArgv) {
  const payload = {
    oldPid: Number(pid),
    port: Number(port) || 0,
    command: String(command),
    args: (Array.isArray(args) ? args : []).map((a) => String(a)),
    execArgv: (Array.isArray(execArgv) ? execArgv : []).map((a) => String(a)),
    log: String(logPath),
    cwd: String(cwd),
    /* 新进程拉起后观察多久再判定"启动成功"：足够抓到版本损坏/端口冲突/加载失败这类立即退出。 */
    observeMs: 2000,
  }
  return [
    '#!/usr/bin/env node',
    '/* 由 RedTeam 控制台的「自动更新」生成：等旧 dsh web 退出后，按原 argv 把它重新拉起。',
    '   参数以数组形式传给 spawn —— shell 不参与，因此不存在引号转义与命令注入问题。 */',
    "'use strict'",
    'const { spawn } = require("node:child_process")',
    'const { appendFileSync, mkdirSync, openSync, closeSync } = require("node:fs")',
    'const { connect } = require("node:net")',
    'const { dirname } = require("node:path")',
    'const CFG = ' + JSON.stringify(payload, null, 2),
    '',
    'const log = (msg) => {',
    '  const line = "[" + new Date().toISOString() + "] " + msg + "\\n"',
    '  try { mkdirSync(dirname(CFG.log), { recursive: true }); appendFileSync(CFG.log, line) } catch (e) { /* 日志写不进去不该影响重启 */ }',
    '}',
    '',
    'const sleep = (ms) => new Promise((r) => setTimeout(r, ms))',
    '',
    '/** 旧进程还在吗（kill -0 的等价物）。 */',
    'const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return false } }',
    '',
    '/** 端口还有人在听吗（不依赖 ss/lsof）。 */',
    'const portBusy = (port) => new Promise((resolve) => {',
    '  if (!port) { resolve(false); return }',
    '  const sock = connect({ host: "127.0.0.1", port: port })',
    '  let done = false',
    '  const finish = (busy) => { if (!done) { done = true; try { sock.destroy() } catch (e) {} resolve(busy) } }',
    '  sock.setTimeout(800)',
    '  sock.on("connect", () => finish(true))',
    '  sock.on("timeout", () => finish(false))',
    '  sock.on("error", () => finish(false))',
    '})',
    '',
    'async function main() {',
    '  log("等待旧进程 pid=" + CFG.oldPid + " 退出…")',
    '  let oldAlive = true',
    '  for (let i = 0; i < 60; i += 1) {',
    '    if (!alive(CFG.oldPid)) { oldAlive = false; break }',
    '    await sleep(1000)',
    '  }',
    '  if (oldAlive) log("警告：旧进程 pid=" + CFG.oldPid + " 60 秒内仍未退出，继续尝试启动新进程（可能出现端口冲突）")',
    '  let portStillBusy = false',
    '  for (let i = 0; i < 30; i += 1) {',
    '    if (!(await portBusy(CFG.port))) { portStillBusy = false; break }',
    '    portStillBusy = true',
    '    await sleep(1000)',
    '  }',
    '  if (portStillBusy) log("警告：端口 " + CFG.port + " 30 秒后仍被占用，新进程可能因端口冲突启动失败")',
    '  const spawnArgs = (CFG.execArgv || []).concat(CFG.args || [])',
    '  log("启动：" + CFG.command + " " + spawnArgs.join(" "))',
    '  /* 新进程的 stdout/stderr 追加进同一份 update.log：启动失败时才有诊断可看。 */',
    '  let outFd = null',
    '  try { mkdirSync(dirname(CFG.log), { recursive: true }); outFd = openSync(CFG.log, "a") } catch (e) { outFd = null }',
    '  const stdio = outFd === null ? ["ignore", "ignore", "ignore"] : ["ignore", outFd, outFd]',
    '  let child = null',
    '  try {',
    '    child = spawn(CFG.command, spawnArgs, { cwd: CFG.cwd, detached: true, stdio: stdio, env: process.env })',
    '  } catch (error) {',
    '    if (outFd !== null) { try { closeSync(outFd) } catch (e) {} }',
    '    log("拉起新进程失败：" + (error && error.message ? error.message : String(error)))',
    '    process.exitCode = 1',
    '    return',
    '  }',
    '  if (outFd !== null) { try { closeSync(outFd) } catch (e) {} }',
    '  if (!child) { log("拉起新进程失败：spawn 没有返回进程对象"); process.exitCode = 1; return }',
    '  let outcome = null',
    '  child.on("error", (error) => {',
    '    if (outcome !== null) return',
    '    outcome = { type: "error" }',
    '    log("拉起新进程失败：" + (error && error.message ? error.message : String(error)))',
    '    process.exitCode = 1',
    '  })',
    '  child.on("exit", (code, signal) => {',
    '    if (outcome !== null) return',
    '    outcome = { type: "exit", code: code, signal: signal }',
    '    if (code === 0) { log("新进程已退出（code=0）"); return }',
    '    log("新进程启动后立即退出：code=" + code + (signal ? " signal=" + signal : "") + "；请查看本日志上方的新进程输出定位原因；旧进程已退出，可手动重新启动 dsh web。")',
    '    process.exitCode = 1',
    '  })',
    '  const observeMs = Number(CFG.observeMs) || 2000',
    '  if (child.pid === undefined) log("已请求拉起新进程，等待启动结果…")',
    '  else log("已拉起新进程 pid=" + child.pid + "，观察 " + Math.round(observeMs / 1000) + " 秒启动结果…")',
    '  await sleep(observeMs)',
    '  if (outcome === null) {',
    '    if (child.pid === undefined) { log("拉起新进程失败：未拿到 pid（命令无法执行）"); process.exitCode = 1; return }',
    '    log("新进程运行 " + Math.round(observeMs / 1000) + " 秒后仍在运行，视为启动成功")',
    '    try { child.unref() } catch (e) {}',
    '  }',
    '}',
    '',
    'main().catch((error) => { log("重启失败：" + (error && error.message ? error.message : String(error))); process.exitCode = 1 })',
    '',
  ].join('\n')
}

/** 重启脚本文件名：必须是 `.cjs` —— 内容是 Node CommonJS，落盘成 `.sh` 在带 `"type":"module"`
    的目录附近会被 Node 当成未知扩展名直接拒绝执行（实测 `ERR_UNKNOWN_FILE_EXTENSION`）。 */
export const RESTART_SCRIPT_NAME = 'restart-dsh-web.cjs'

/** 应用更新：装新版本 + 生成重启脚本 + 让当前进程退出。 */
async function applyUpdate(ctx, dir, name, targetVersion) {
  const release = targetVersion ? await checkRelease(targetVersion) : await checkLatest()
  if (release.ok !== true) return { ok: false, error: release.error || '找不到可安装的 GitHub Release。' }
  const primary = packageManagerOf(dir)
  const spec = release.asset.url
  const attempt = async (pm) => {
    const args = pm === 'pnpm' ? ['add', spec] : ['install', spec, '--save']
    const r = await run(pm, args, { cwd: dir, timeoutMs: 300000 })
    return { pm, args, r }
  }
  let { pm, args, r } = await attempt(primary)
  if (r.code !== 0) {
    /* 首选包管理器失败就换另一个再试一次：profile 由 pnpm 管理但机器上没装 pnpm、
       或 npm 因 workspace 布局拒绝写入，都属于"换一个就能装"的情况。
       两个都失败才报错，并把两次输出都带上，别让用户猜。 */
    const first = pm + ' ' + args.join(' ') + '：' + String(r.stderr || r.stdout || '').trim().slice(0, 600)
    const retry = await attempt(primary === 'pnpm' ? 'npm' : 'pnpm')
    if (retry.r.code !== 0) {
      return {
        ok: false,
        error: '安装失败。第一次：' + first + ' ｜ 第二次：' + retry.pm + ' ' + retry.args.join(' ')
          + '：' + String(retry.r.stderr || retry.r.stdout || '').trim().slice(0, 600),
      }
    }
    pm = retry.pm
    args = retry.args
    r = retry.r
  }
  /* 装完把这个包登记进 profile 的 `dsh.profile.bundles`：手动挂载过的机器可能只装了依赖
     而没登记，重启后插件不会加载。 */
  const bundleState = ensureProfileBundle(dir, name)
  /* 重启：拿当前进程的启动命令原样再来一遍 */
  const argv = process.argv.slice()
  const command = argv[0]
  const rest = argv.slice(1)
  /* node 参数（--max-old-space-size 等）不在 argv 里而在 execArgv：不带上就会丢。 */
  const execArgv = Array.isArray(process.execArgv) ? process.execArgv.filter((x) => typeof x === 'string') : []
  const port = (() => {
    try { return String(ctx.webServer.port) } catch { return '3080' }
  })()
  const root = (() => {
    try { return ctx.redteam.root } catch { return join(process.env.DSH_HOME || '.', 'redteam') }
  })()
  mkdirSync(root, { recursive: true })
  const logPath = join(root, 'update.log')
  const scriptPath = join(root, RESTART_SCRIPT_NAME)
  const logUpdate = (msg) => {
    try { appendFileSync(logPath, '[' + new Date().toISOString() + '] ' + msg + '\n') } catch { /* 日志写不进去不影响安装结果 */ }
  }
  writeFileSync(scriptPath, restartScript(process.pid, port, command, rest, logPath, process.cwd(), execArgv), { encoding: 'utf8', mode: 0o755 })
  /* 启动重启脚本本身也必须可观测：没有 error/exit 监听时，spawn 失败只会在事件循环里
     变成未处理的 'error' 事件，旧进程却已经退出 —— 服务停摆且日志里没有任何线索。 */
  let restartChild = null
  let scriptFailed = false
  try {
    restartChild = spawn(process.execPath, [scriptPath], { detached: true, stdio: 'ignore', env: process.env })
  } catch (error) {
    scriptFailed = true
    logUpdate('启动重启脚本失败：' + (error && error.message ? error.message : String(error)))
  }
  if (restartChild !== null) {
    restartChild.on('error', (error) => {
      scriptFailed = true
      logUpdate('无法启动重启脚本：' + (error && error.message ? error.message : String(error)))
    })
    restartChild.on('exit', (code, signal) => {
      if (code !== 0 && code !== null) {
        scriptFailed = true
        logUpdate('重启脚本异常退出：code=' + code + (signal ? ' signal=' + signal : '') + '，请查看日志上方内容')
      }
    })
    restartChild.unref()
  }
  if (scriptFailed) {
    return {
      ok: false,
      installed: release.latest,
      source: 'github', asset: spec, release_url: release.release_url, packageManager: pm, bundleRegistered: bundleState,
      error: '新版本已安装，但重启脚本未能启动（详见 ' + logPath + '）：请手动重启 dsh web 后刷新页面。',
    }
  }
  /* 给浏览器留出收到响应的窗口，然后退出 —— 新进程由脚本按原命令行拉起 */
  setTimeout(() => { if (!scriptFailed) process.exit(0) }, 1200).unref()
  return {
    ok: true, installed: release.latest, source: 'github', asset: spec, release_url: release.release_url,
    packageManager: pm, bundleRegistered: bundleState,
    restart: { script: scriptPath, log: logPath, port, command: [command].concat(rest).join(' '), pid: process.pid },
  }
}

/**
 * 把包名登记进 profile 的 `dsh.profile.bundles`（缺了重启后插件不会被加载）。
 * @returns `'present'`（本来就在）/ `'added'`（已补上）/ `'failed'`（读不到或写不了，不影响安装本身）。
 */
function ensureProfileBundle(dir, name) {
  try {
    const path = join(dir, 'package.json')
    const pkg = JSON.parse(readFileSync(path, 'utf8'))
    const profile = pkg && pkg.dsh && pkg.dsh.profile ? pkg.dsh.profile : null
    if (profile === null || typeof profile !== 'object') return 'failed'
    const bundles = Array.isArray(profile.bundles) ? profile.bundles : []
    if (bundles.includes(name)) return 'present'
    profile.bundles = bundles.concat([name])
    writeFileSync(path, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
    return 'added'
  } catch { return 'failed' }
}

/**
 * 把 `ensureProfileBundle` 的结果翻成用户能看懂的一句话。
 * `'failed'` 不能只在响应里带一个字段了事：重启后插件可能根本不加载，必须在 note 与界面里明示。
 * @param state - `'present' | 'added' | 'failed'`。
 * @param name - 包名。
 * @returns 说明文本（`'present'` 时为空串）。
 */
export function bundleRegistrationNote(state, name) {
  const pkgName = String(name || 'dsh-redteam-mode')
  if (state === 'failed') {
    return '⚠️ 未能把 ' + pkgName + ' 登记进 profile 的 dsh.profile.bundles（profile/package.json 读不到或写不了）：'
      + '重启后插件可能不会自动加载，请手动检查 profile 配置。'
  }
  if (state === 'added') return '已把 ' + pkgName + ' 登记进 profile 的 dsh.profile.bundles（重启后会自动加载）。'
  return ''
}


/** 读取完整请求体；超过上限即中断。 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** 统一的 JSON 响应。 */
function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** 技能可用性缓存：`{ at, scope, byName: Map }`；30 秒内复用。 */
let skillAvailabilityCache = null
const SKILL_AVAILABILITY_TTL_MS = 30000

/**
 * 技能可用性判定用的环境：进程环境 + $DSH_HOME/.env 兜底。
 * 与 redteam_preflight 的口径一致；否则用户把 key 写进 .env 后，面板仍会误报缺 key。
 */
function envForSkillCheck() {
  const env = { ...process.env }
  const file = join(process.env.DSH_HOME || join(process.env.HOME || '', '.dsh'), '.env')
  try {
    if (existsSync(file)) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
        if (m === null) continue
        const value = m[2].trim().replace(/^["']|["']$/g, '')
        if (value === '') continue
        if (env[m[1]] === undefined || env[m[1]] === '') env[m[1]] = value
      }
    }
  } catch { /* .env 读不到不影响判定 */ }
  return env
}

/**
 * 逐个技能的可用性（读正文 → 共享判定模块）。
 * @param ctx - 插件上下文。
 * @param list - `ctx.skills.list()` 的返回（SkillSummary[]）。
 * @param scope - 当前作用域。
 * @param force - true 时跳过快取缓存。
 */
async function skillAvailabilityOf(ctx, list, scope, force) {
  const now = Date.now()
  if (!force && skillAvailabilityCache !== null
    && now - skillAvailabilityCache.at < SKILL_AVAILABILITY_TTL_MS
    && skillAvailabilityCache.size === list.length) {
    return { at: skillAvailabilityCache.at, cached: true, byName: skillAvailabilityCache.byName }
  }
  /* 同名技能可能存在于多个技能根：注册表按根顺序择优，排在后面的会被盖住。
     判定时把"其它也注册了同名技能的根"一起带上，才能识别
     "你配置好的那份被随包占位符版本盖住"这种误报。 */
  const rootsWith = new Map()
  for (const x of list) {
    const dir = x.resourceBase && x.resourceBase.kind === 'directory' ? x.resourceBase.path : null
    if (dir === null) continue
    if (!rootsWith.has(x.name)) rootsWith.set(x.name, [])
    if (!rootsWith.get(x.name).includes(dir)) rootsWith.get(x.name).push(dir)
  }
  const byName = new Map()
  for (const summary of list) {
    let def
    try { def = await ctx.skills.get(summary.name, { scope }) } catch { def = undefined }
    const path = def && typeof def.path === 'string'
      ? def.path
      : (summary.resourceBase && summary.resourceBase.kind === 'directory' ? summary.resourceBase.path : null)
    const root = summary.resourceBase && summary.resourceBase.kind === 'directory' ? summary.resourceBase.path : null
    const verdict = checkSkill({ name: summary.name, content: def && def.content, path, root },
      { env: envForSkillCheck(), sameNameIn: rootsWith.get(summary.name) || [] })
    byName.set(summary.name, verdict)
  }
  skillAvailabilityCache = { at: now, size: list.length, byName }
  return { at: now, cached: false, byName }
}

/** 红队 preset 的 id —— 与 cordis.patch.yml 里那条声明行的 `config.id` 必须一致。 */
const REDTEAM_PRESET_ID = 'redteam'

/**
 * 取红队 preset 的作用域键：技能库按它读"红队会话实际能用到的技能"。
 *
 * DSH 的 preset 注册表在两个世代里 API 不同，这里都兼容：
 *   · ≥ 0.1.7（`dsh-agent-preset-registry`）：`acquireScope(id)` 返回**租约**
 *     `{ key, [Symbol.asyncDispose] }`，官方注释写明"读完就释放"——
 *     不释放会让已退役的 revision 一直被留住；
 *   · ≤ 0.1.6（`dsh-agent-presets`）：`standingKeyFor(id)` 直接给一个常驻作用域键，无需释放。
 *
 * @param ctx - 插件上下文。
 * @returns `{ key, release }`；`release` 为 null 表示无需释放。
 * @throws 两个 API 都没有时抛出（错误里带上实际可用的方法名，便于下次改名时定位）。
 */
async function resolveRedteamScope(ctx) {
  const presets = ctx.agentPresets
  if (typeof presets?.acquireScope === 'function') {
    const lease = await presets.acquireScope(REDTEAM_PRESET_ID)
    const release = typeof lease?.[Symbol.asyncDispose] === 'function'
      ? () => lease[Symbol.asyncDispose]()
      : (typeof lease?.dispose === 'function' ? () => lease.dispose() : null)
    return { key: lease.key, release }
  }
  if (typeof presets?.standingKeyFor === 'function') {
    return { key: await presets.standingKeyFor(REDTEAM_PRESET_ID), release: null }
  }
  let seen = '（没有 agentPresets 服务）'
  if (presets) {
    const proto = Object.getPrototypeOf(presets)
    seen = Object.getOwnPropertyNames(proto)
      .filter((name) => typeof presets[name] === 'function')
      .slice(0, 16)
      .join(', ') || '（看不到任何方法）'
  }
  throw new Error('当前 DSH 的 agentPresets 缺少 acquireScope / standingKeyFor；实际可用：' + seen)
}

/**
 * 技能目录：按红队 preset 的作用域读取原生 skill 注册表。
 * 技能由 DSH 管理（$DSH_HOME/skills、项目 .dsh/skills、.agents/skills、内置根），
 * 控制台只列出「红队会话实际能用到的技能」。
 * @param ctx - 插件上下文。
 * @param request - `{ op: 'skillCatalog' | 'skillRead', name? }`。
 * @returns JSON 结果，或 undefined 表示不是技能类 op。
 */
async function handleSkillOp(ctx, request) {
  if (request.op !== 'skillCatalog' && request.op !== 'skillRead') return undefined
  let lease
  try {
    lease = await resolveRedteamScope(ctx)
  } catch (error) {
    const reason = error && error.message ? error.message : String(error)
    /* 作用域坏了不应该让只读技能页整页不可用：退回无 scope 读法，
       并把原因作为 note 交给面板显示（不影响智能体侧预设）。 */
    try {
      const fallback = await readSkillOp(ctx, request, undefined)
      if (fallback && fallback.ok !== false) {
        fallback.scope_fallback = { reason }
        fallback.note = (fallback.note ? fallback.note + '\n' : '')
          + '注意：红队 preset 作用域解析失败，已退回无 scope 技能目录：' + reason
        return fallback
      }
    } catch { /* 回退也失败，走下面的明确错误 */ }
    return { ok: false, error: '无法解析红队 preset 作用域：' + reason }
  }
  /* 作用域是"租约"：无论读取成功还是抛错，读完都要还回去。 */
  try {
    return await readSkillOp(ctx, request, lease.key)
  } finally {
    if (typeof lease.release === 'function') {
      try { await lease.release() } catch { /* 释放失败不该盖住读取结果 */ }
    }
  }
}

/**
 * 技能类 op 的实现；`scope` 由调用方申请并负责释放。
 * @param ctx - 插件上下文。
 * @param request - `{ op: 'skillCatalog' | 'skillRead', name? }`。
 * @param scope - 红队 preset 的作用域键。
 * @returns JSON 结果。
 */
async function readSkillOp(ctx, request, scope) {
  if (request.op === 'skillCatalog') {
    const list = await ctx.skills.list({ scope })
    /* 可用性检查要读每个技能的正文（可能几百个），做 30 秒缓存：
       面板反复打开、切页签都不会重复打注册表；技能是磁盘文件，半分钟粒度足够。
       `refresh: true` 跳过缓存（面板上的「重新检查可用性」按钮用）。 */
    const availability = await skillAvailabilityOf(ctx, list, scope, request.refresh === true)
    /* 技能目录来自 DSH 原生注册表：自带根 + $DSH_HOME/skills + 项目根 + **每个插件注册的根**
       （本插件只是其中之一）。所以这里把"每个技能来自哪个目录/哪个来源"如实给出来，
       否则用户看到几百个技能会以为是我们塞进去的。 */
    const bySource = new Map()
    const byDir = new Map()
    const items = list.map((s) => {
      const dir = s.resourceBase && s.resourceBase.kind === 'directory' ? s.resourceBase.path : null
      const name = dir === null ? '(非文件系统来源)' : dir
      byDir.set(name, (byDir.get(name) || 0) + 1)
      bySource.set(s.source, (bySource.get(s.source) || 0) + 1)
      const avail = availability.byName.get(s.name)
      return {
        name: s.name,
        description: s.description,
        category: skillCategoryOf(s.description),
        whenToUse: s.whenToUse || '',
        provider: s.provider,
        source: s.source,
        dir: dir,
        modelInvocable: s.invocation ? s.invocation.modelInvocable !== false : true,
        userInvocable: s.invocation ? s.invocation.userInvocable !== false : true,
        fromPlugin: sameDir(dir, PLUGIN_SKILLS_DIR),
        /* 可用性：available 能直接跑 / broken 有明确缺口 / unknown 正文读不到判不了 */
        availability: avail ? avail.status : 'unknown',
        problems: avail ? avail.problems : ['未检查'],
        needs_user: avail ? avail.needs_user : [],
        /* 逐技能的不可用原因 + 修复方法：详情页直接展示 issues[].detail / fix。
           以前只在 availability.broken[] 里给，点开某个技能时拿不到 fix。 */
        issues: avail && Array.isArray(avail.issues) ? avail.issues : [],
      }
    })
    const availSummary = summarizeSkills(Array.from(availability.byName.values()))
    return {
      ok: true,
      total: items.length,
      fromPlugin: items.filter((x) => x.fromPlugin).length,
      availability: {
        summary: availSummary,
        checked_at: availability.at,
        cached: availability.cached,
        broken: Array.from(availability.byName.values()).filter((x) => x.status === 'broken')
          .map((x) => ({ name: x.name, issues: x.issues, problems: x.problems, needs_user: x.needs_user })),
        note: '可用性 = 技能文件存在 + 正文能加载 + 必需环境变量已设置 + 正文引用的本机路径存在 + 没有未填的基础设施占位符；'
          + '判定用的是运行 dsh 的这个进程的环境变量（不是 shell 里 export 的）。未列出的技能正文读不到，状态为未知。',
      },
      bySource: Array.from(bySource, ([k, n]) => ({ key: k, n })).sort((a, b) => b.n - a.n),
      byDir: Array.from(byDir, ([k, n]) => ({ key: k, n })).sort((a, b) => b.n - a.n),
      note: '技能由 DSH 原生注册表管理：DSH 自带根 + $DSH_HOME/skills + 项目根 .dsh/skills、.agents/skills + 各插件注册的根。本插件只自带 ' +
        '了 ' + items.filter((x) => x.fromPlugin).length + ' 个（随包分发），其余来自其它来源。',
      items,
    }
  }
  if (typeof request.name !== 'string' || request.name.length === 0) {
    return { ok: false, error: 'name required' }
  }
  const skill = await ctx.skills.get(request.name, { scope })
  if (skill === undefined) return { ok: false, error: 'skill not found: ' + request.name }
  return {
    ok: true,
    name: skill.name,
    description: skill.description,
    category: skillCategoryOf(skill.description),
    whenToUse: skill.whenToUse || '',
    provider: skill.provider,
    source: skill.source,
    path: skill.path || null,
    content: skill.content || '',
  }
}

/**
 * 智能体并发状态（「智能体」页签用）：直接读 subagents 注册表里"真正在跑"的子会话。
 * 与工具层的 `redteam_agent_slot` 同一套口径，但这里只读不占位。
 *
 * 口径（F7/I-6）：`redteam_agent_slot` 的闸门按**根会话**限额；这里如果对所有根会话求和，
 * 多会话并行时面板的"在跑/剩余"会与闸门漂移。所以请求带 `session` 时只统计该会话解析到的
 * 根会话，同时仍在 `global` 字段里给出全局数字（不带 session 的旧调用保持全局口径不变）。
 * @param ctx - 插件上下文。
 * @param request - `{ op: 'agentsStatus', session? }`。
 * @returns JSON 结果，或 undefined 表示不是这个 op。
 */
async function handleAgentsOp(ctx, request) {
  if (request.op !== 'agentsStatus' && request.op !== 'setAgentsMax') return undefined
  /* 并发上限与工具侧的闸门读同一份设置（settings.json → REDTEAM_MAX_AGENTS → 默认 3），
     改完立即生效、不需要重启 —— 派活时 redteam_agent_slot 每次现读。 */
  const dataRoot = (() => { try { return ctx.redteam.root } catch { return undefined } })()
  if (request.op === 'setAgentsMax') {
    const next = saveMaxAgents(dataRoot, request.max)
    return {
      ok: true, max: next, source: 'settings', limit: MAX_AGENTS_LIMIT,
      note: '已保存为 ' + next + ' 个并发执行智能体，**立即生效**（派活时按新值放行，不用重启 dsh web）。',
    }
  }
  const max = maxAgentsOf(dataRoot, process.env)
  const subagents = ctx.get('subagents')
  const sessions = ctx.get('sessions')
  if (subagents === undefined || subagents === null || sessions === undefined || sessions === null || typeof sessions.list !== 'function') {
    return { ok: false, error: 'subagents / sessions 注册表不可用：读不到并发占用。', max }
  }
  if (request.session !== undefined && request.session !== null && typeof request.session !== 'string') {
    return { ok: false, error: 'session 必须是字符串', max }
  }
  const requestSession = typeof request.session === 'string' && request.session !== '' ? request.session : null
  const scopeRoot = requestSession === null ? null : String(resolveRootSessionId(ctx, requestSession))
  let roots = []
  try {
    roots = sessions.list().filter((s) => {
      const header = s && s.header
      return header && (header.parentSession === undefined || header.parentSession === null)
    })
  } catch (error) {
    return { ok: false, error: '列子会话失败：' + (error && error.message ? error.message : String(error)), max }
  }
  const rootIds = new Set(roots.map((r) => String(r.id)))
  const allChildren = []
  const scopedChildren = []
  for (const rootRow of roots) {
    try {
      const kids = await directChildEntries(subagents, rootRow.id)
      for (const k of Array.isArray(kids) ? kids : []) {
        if (!(k && k.kind === 'child')) continue
        const row = { parent: String(rootRow.id), label: k.label || String(k.id), activity: k.activity, mode: k.mode }
        allChildren.push(row)
        if (scopeRoot !== null && String(rootRow.id) === scopeRoot) scopedChildren.push(row)
      }
    } catch { /* 单个会话读不到就跳过 */ }
  }
  /* 会话解析到的根不在根名册里（冷会话/已回收）：仍尝试按该 id 读一次直接子级，读不到按 0 个算。 */
  if (scopeRoot !== null && !rootIds.has(scopeRoot)) {
    try {
      const kids = await directChildEntries(subagents, scopeRoot)
      for (const k of Array.isArray(kids) ? kids : []) {
        if (k && k.kind === 'child') scopedChildren.push({ parent: scopeRoot, label: k.label || String(k.id), activity: k.activity, mode: k.mode })
      }
    } catch { /* 读不到就按 0 个在跑 */ }
  }
  const runningAll = allChildren.filter((c) => c.activity === 'running')
  const runningScoped = scopeRoot === null ? runningAll : scopedChildren.filter((c) => c.activity === 'running')
  const used = runningScoped.length
  const totalChildren = scopeRoot === null ? allChildren.length : scopedChildren.length
  const base = {
    ok: true, max, used, free: Math.max(max - used, 0),
    running: runningScoped.slice(0, 20), total_children: totalChildren,
    source: maxAgentsSourceOf(dataRoot, process.env),
    limit: MAX_AGENTS_LIMIT,
    default_max: DEFAULT_MAX_AGENTS,
    scope: scopeRoot === null ? 'global' : 'session',
    session: requestSession,
    root_session: scopeRoot,
    global: { used: runningAll.length, total_children: allChildren.length, running: runningAll.slice(0, 20) },
  }
  if (scopeRoot !== null) {
    const otherRunning = Math.max(runningAll.length - used, 0)
    base.note = '当前会话（靶标）同时最多 ' + max + ' 个执行智能体；默认顺序派活。'
      + (otherRunning > 0 ? '全局另有 ' + otherRunning + ' 个执行智能体在其它会话中（不计入本会话名额）。' : '')
      + (rootIds.has(scopeRoot) ? '' : '（当前会话不在 sessions 注册表中，按 0 个在跑统计。）')
  } else {
    base.note = '全进程所有会话同时最多 ' + max + ' 个执行智能体（未带 session，按全局统计）；默认顺序派活。'
  }
  return base
}

/**
 * 版本与更新类 op（面板右上角的「版本 + 自动更新」用）。
 * 不碰资产库；更新源是 GitHub Release，安装交给 profile 的 npm/pnpm；全部在 host 侧执行。
 * @param ctx - 插件上下文。
 * @param request - `{ op: 'version' | 'updateCheck' | 'updateApply', target? }`。
 * @returns JSON 结果，或 undefined 表示不是更新类 op。
 */
async function handleUpdateOp(ctx, request) {
  if (!['version', 'updateCheck', 'updateApply'].includes(request.op)) return undefined
  const pkg = pluginIdentity(ctx)
  const pre = await updatePreflight(ctx)
  if (request.op === 'version') {
    const check = await checkLatest()
    return {
      ok: true,
      plugin: pkg,
      install: {
        mode: pre.sourceInstall ? 'source' : 'package',
        dir: pre.dir,
        declared: pre.declared,
        packageManager: pre.packageManager,
      },
      latest: check && check.ok ? check.latest : null,
      updateAvailable: check && check.ok && pkg.version ? versionLess(pkg.version, check.latest) : false,
      /* 本地版本比 GitHub Release 还新：本机跑的是尚未发布的开发版本。
         不区分这一种，"检查更新"会一直显示"已是最新"，把"这个版本根本没发出去"藏起来。 */
      localAhead: check && check.ok && pkg.version ? versionLess(check.latest, pkg.version) : false,
      check_error: check && check.ok === false ? check.error : undefined,
      blockers: pre.blockers,
      notes: pre.notes,
      running_agents: pre.running,
    }
  }
  if (request.op === 'updateCheck') {
    const check = await checkLatest()
    if (check.ok !== true) return { ok: false, error: check.error, current: pkg.version, install: { mode: pre.sourceInstall ? 'source' : 'package' } }
    const localAhead = pkg.version ? versionLess(check.latest, pkg.version) : false
    return {
      ok: true, current: pkg.version, latest: check.latest,
      updateAvailable: pkg.version ? versionLess(pkg.version, check.latest) : true,
      localAhead,
      install: { mode: pre.sourceInstall ? 'source' : 'package', dir: pre.dir, packageManager: pre.packageManager, sourceInstall: pre.sourceInstall },
      blockers: pre.blockers,
      notes: pre.notes.concat(localAhead
        ? ['本机版本（' + pkg.version + '）比 GitHub Release 最新版（' + check.latest + '）还新：'
           + '当前跑的是尚未发布的开发版本；要回退版本请显式指定 GitHub Release 版本。']
        : []),
      running_agents: pre.running,
    }
  }
  /* updateApply */
  if (pre.blockers.length > 0) {
    return { ok: false, error: '现在不能更新：' + pre.blockers.join(' '), blockers: pre.blockers, notes: pre.notes }
  }
  /* target 会用于选择 GitHub Release tag：只接受纯 semver（可带 v 前缀），
     其余一律拒绝，避免把"装任意 URL/包并重启进程"暴露给浏览器侧输入。 */
  const rawTarget = typeof request.target === 'string' ? request.target.trim() : ''
  if (rawTarget !== '' && !/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(rawTarget)) {
    return {
      ok: false,
      current: pkg.version,
      error: 'updateApply 的 target 必须是纯版本号（如 0.11.0），收到 ' + JSON.stringify(rawTarget)
        + '。不接受包名、路径、URL 或包管理器参数。',
    }
  }
  const result = await applyUpdate(ctx, pre.dir, pkg.name, rawTarget || null)
  if (result.ok !== true) return Object.assign({ current: pkg.version }, result)
  const bundleNote = bundleRegistrationNote(result.bundleRegistered, pkg.name)
  return Object.assign({ current: pkg.version, latest: request.target || result.installed || null }, result, {
    note: '已安装，正在重启 dsh web（页面会自动等待重连，通常 5–15 秒；也可手动刷新页面）。重启日志：' + result.restart.log
      + (bundleNote ? ' ' + bundleNote : ''),
  })
}

/**
 * 沿 `parentSession` 走到根会话 id（最多 64 层，防环）。
 *
 * 面板「跟随会话」需要它：host 侧绑定表只记**根会话**键，但用户在界面里点开的
 * 可能是子智能体的会话（比如派出去的「内网渗透」子智能体）—— 不解析到根，
 * 就会误判成"这个会话没绑靶标"，面板回落到"最后绑定的靶标"，切回主会话才对上。
 *
 * @param ctx - 插件上下文（读 sessions 注册表；不可用时返回原 id）。
 * @param sessionId - 任意会话 id。
 * @returns 根会话 id（解析不了就原样返回）。
 */
export function resolveRootSessionId(ctx, sessionId) {
  const id = String(sessionId || '')
  if (!id) return id
  let sessions = null
  try { sessions = ctx.get('sessions') } catch { sessions = null }
  if (sessions === undefined || sessions === null || typeof sessions.list !== 'function') return id
  let list = []
  try { list = sessions.list() } catch { return id }
  const byId = new Map()
  for (const s of Array.isArray(list) ? list : []) {
    const sid = s && s.id !== undefined ? String(s.id) : ''
    if (sid) byId.set(sid, s)
  }
  let cur = id
  let lastKnown = id
  for (let guard = 0; guard < 64; guard += 1) {
    const node = byId.get(cur)
    if (node === undefined) {
      /* 走到注册表里不存在的会话（父会话被回收 / 冷的嵌套会话）就停在**最后一个认得的**上，
         别把父 id 当根返回 —— 那个 id 多半没被任何会话绑过，面板会白白丢掉绑定。 */
      return byId.has(id) ? lastKnown : cur
    }
    lastKnown = cur
    const header = node.header
    const parent = header && header.parentSession !== undefined && header.parentSession !== null
      ? String(header.parentSession)
      : ''
    if (!parent) return cur
    if (parent === cur) return cur
    cur = parent
  }
  return cur
}

/**
 * 这些 op 的 `engagement` 不是「要操作哪个靶标」，而是可选过滤条件 / 与靶标无关：
 *   · bootstrap：只是可选地指定优先返回的当前指针；
 *   · openEngagement：按 name 新建，不走已有靶标；
 *   · poc* / template*：知识库全局共享（跨靶标），engagement 只作来源过滤（可填显示名），
 *     dispatch 在这些 op 里根本不会拿 engagement 去拼路径；
 *   · agentsStatus / version / update* / skill*：host 侧自处理，不碰靶标目录。
 * 其余 op 的 `engagement` 一律必须是 `store.listEngagements()` 里的已有靶标 id。
 */
const ENGAGEMENT_FILTER_OPS = new Set([
  'bootstrap', 'openEngagement',
  'pocSearch', 'pocList', 'pocGet', 'pocSave', 'pocUpdate', 'pocDelete', 'pocUse', 'pocStats',
  'templateSearch', 'templateStats',
  'agentsStatus', 'setAgentsMax', 'version', 'updateCheck', 'updateApply', 'skillCatalog', 'skillRead',
])

/* 合法靶标 id 的短缓存：`listEngagements()` 会为每个靶标跑一次 stats，
   面板一次刷新会发十来个 op，逐个全量枚举太重；缓存 5 秒，未命中时强制刷新一次
   （刚 openEngagement 新建的靶标立刻可用，不会被旧缓存挡掉）。 */
const engagementIdCache = new WeakMap()
const ENGAGEMENT_ID_CACHE_MS = 5000
function knownEngagementIds(store, force) {
  const now = Date.now()
  const hit = engagementIdCache.get(store)
  if (!force && hit !== undefined && now - hit.at < ENGAGEMENT_ID_CACHE_MS) return hit.ids
  const ids = store.listEngagements().map((x) => String(x && x.id)).filter((x) => x !== '')
  engagementIdCache.set(store, { at: now, ids })
  return ids
}

/**
 * `/redteam/api` 入口的 engagement 校验（F3）。
 *
 * 业务 op 的 engagement 会被 store 直接拼进路径（`engagements/<id>`）；若不校验，
 * 借 `savePrompt`/`resetPrompts`/`prompts` 等 op 传 `../outside` 就能逃出数据根写文件。
 * 这里以 `store.listEngagements()` 的真实目录名白名单为准（store 侧 dirOf/prompts 另有加固），
 * 同时拒绝任何含路径分隔符 / `..` 的 id。
 * @param store - RedteamStore 实例。
 * @param request - 已解析的请求体。
 * @returns 错误文案；`null` 表示通过。
 */
export function validateEngagement(store, request) {
  if (request === null || request === undefined || typeof request !== 'object') return null
  const raw = request.engagement
  if (raw === undefined || raw === null || raw === '') return null
  if (ENGAGEMENT_FILTER_OPS.has(request.op)) return null
  if (typeof raw !== 'string') return 'engagement 必须是字符串'
  if (raw.length > 200 || raw.includes('..') || /[\\/\u0000]/.test(raw) || raw === '.') {
    return 'engagement 非法：' + JSON.stringify(raw.slice(0, 80))
  }
  let known
  try {
    known = knownEngagementIds(store, false)
    if (!known.includes(raw)) known = knownEngagementIds(store, true)
  } catch (error) {
    return '无法校验 engagement（读取靶标名册失败）：' + (error && error.message ? error.message : String(error))
  }
  if (!known.includes(raw)) return 'engagement 不存在或非法：' + JSON.stringify(raw.slice(0, 120)) + '（只接受已有靶标 id）'
  return null
}

/**
 * @param ctx - 插件上下文（已保证 redteam / webServer / skills / agentPresets 可用）。
 */
export function apply(ctx) {
  const store = ctx.redteam

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/redteam/api',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'POST only' })
        return
      }
      /* 来源校验：**默认拒绝**。
         只在 origin 与 host 都是字符串时才比对是不够的：缺任意一个头就整段跳过，
         "校验被跳过"等同于"没有校验"，一个不发送 Origin 的请求就能打到所有 op
         （包括读明文凭据与 updateApply 这条会装包并重启进程的路径）。
         现在：有 Origin → 必须与 Host 同源；没有 Origin → 只允许来自回环地址的请求。 */
      const origin = req.headers.origin
      const host = req.headers.host
      if (typeof origin === 'string' && origin !== '') {
        let originHost = null
        try { originHost = new URL(origin).host } catch { originHost = null }
        if (originHost === null || originHost !== host) {
          sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' })
          return
        }
      } else {
        const remote = req.socket && req.socket.remoteAddress ? String(req.socket.remoteAddress) : ''
        const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
        if (!loopback) {
          sendJson(res, 403, { ok: false, error: 'request without Origin is only accepted from loopback' })
          return
        }
      }
      try {
        const raw = await readBody(req)
        const request = raw.trim() ? JSON.parse(raw) : {}
        /* 入口校验 engagement：只允许已有靶标 id（详见 validateEngagement）。 */
        const engagementError = validateEngagement(store, request)
        if (engagementError !== null) {
          sendJson(res, 400, { ok: false, error: engagementError })
          return
        }
        const agentsResult = await handleAgentsOp(ctx, request)
        if (agentsResult !== undefined) {
          sendJson(res, 200, agentsResult)
          return
        }
        const updateResult = await handleUpdateOp(ctx, request)
        if (updateResult !== undefined) {
          sendJson(res, 200, updateResult)
          return
        }
        const skillResult = await handleSkillOp(ctx, request)
        /* 会话类 op 需要"沿 parentSession 走到根会话"：绑定表只记根会话键，
           而界面里点开的可能是子智能体的会话（见 resolveRootSessionId）。
           其他 op 不受影响 —— 只是多带一个函数，dispatch 只在 sessionBinding* 用它。 */
        const withRoot = typeof request.session === 'string' && request.session
          ? Object.assign({}, request, { resolveRoot: (sid) => resolveRootSessionId(ctx, sid) })
          : request
        /* dispatchAsync 只多处理 probeSessions（连通性探测需要真实发起连接） */
        sendJson(res, 200, skillResult === undefined ? await dispatchAsync(store, withRoot) : skillResult)
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error && error.message ? error.message : String(error) })
      }
    },
  }))
}
