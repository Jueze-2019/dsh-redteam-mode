/**
 * 写库前的校验与规范化（零依赖）。
 *
 * 从 core.js 抽出来的模块：这些函数决定"什么值允许进库"，
 * 是安全边界所在（路径穿越、非法枚举），值得单独一处、单独读、单独测。
 */

import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'

export const WEBSHELL_TYPES = ['behinder', 'godzilla', 'antSword', 'antsword', 'custom']
export const WEBSHELL_STATUSES = ['online', 'offline', 'dead', 'unknown']

/**
 * 规范化马类型：大小写不敏感、允许中文别名（冰蝎/哥斯拉/蚁剑）。
 * 认不出就抛错而不是静默存原文 —— 面板的"用户连不上"红标、会话页的连接口令复制
 * 都按这个字段判断，存进去一个拼错的值不会报错，只会让这两处判定静默失效。
 * @param value - 原始值（可为空）。
 * @returns 规范化后的值或 null（空值合法 = 未声明）。
 */
export function normalizeShellType(value) {
  const raw = value === undefined || value === null ? '' : String(value).trim()
  if (raw === '') return null
  const lower = raw.toLowerCase()
  if (/behinder|冰蝎/.test(lower)) return 'behinder'
  if (/godzilla|哥斯拉/.test(lower)) return 'godzilla'
  if (/antsword|蚁剑/.test(lower)) return 'antSword'
  /* `other` 是工具描述里给模型的合法写法（"确实只能用其它形式时填 other"），
     入库统一归到 custom：面板按这一个值判断"用户能不能直接用客户端连上"，
     存一个 other 会让红标与口令复制都静默失效。 */
  if (lower === 'custom' || lower === 'custom-shell' || lower === 'other'
    || /自定义|自研|其它|其他/.test(raw)) return 'custom'
  throw new Error("webshell shell_type 非法：" + JSON.stringify(value)
    + '。交付要求是**冰蝎马（behinder）/ 哥斯拉马（godzilla）**（用户要能自己连上）；'
    + '其它类型请填 custom 或 other（只作临时中转，面板会标"用户连不上"）。')
}

/**
 * 规范化马状态（界面按 online/offline/unknown 三态显示）。
 * 空值 = **未探测**，落 `unknown`；只有显式声明或探测结果才能写成 online。
 * 早先空值默认 online 会让"只是登记了一条记录"看起来像"已经实测连通"。
 */
export function normalizeShellStatus(value) {
  const raw = String(value === undefined || value === null ? '' : value).trim().toLowerCase()
  const aliases = { up: 'online', alive: 'online', down: 'offline', failed: 'offline', removed: 'dead' }
  const normalized = aliases[raw] || raw
  if (normalized === '') return 'unknown'
  if (!WEBSHELL_STATUSES.includes(normalized)) {
    throw new Error("webshell status 非法：" + JSON.stringify(value) + "。合法值只有 " + WEBSHELL_STATUSES.join(" / ") + "。")
  }
  return normalized
}


/**
 * 路径必须在允许的根目录内（防目录穿越）。
 *
 * 为什么需要：`readAttackFile` / `pocGet` 读的是**数据库里的 path 列**，
 * 而那个列是智能体自己经 `addAttackFile` / `savePoc` 写进去的 —— 也就是不可信输入。
 * 一旦填成 `/etc/passwd` 或 `~/.ssh/id_rsa`，面板点一下就把文件读到浏览器里了。
 * `deletePoc` 早有 startsWith 防护，读路径与写路径却漏了，这里补成一处共用实现。
 * @param target - 待校验的路径。
 * @param allowedRoots - 允许的根目录（数组）。
 * @returns 规范化后的绝对路径。
 * @throws 越界时抛错（调用方按"查不到"处理，不要静默返回内容）。
 */
export function assertPathWithin(target, allowedRoots) {
  const abs = resolve(String(target || ""))
  const roots = (allowedRoots || []).filter((r) => typeof r === "string" && r !== "").map((r) => resolve(r))
  const okFlag = roots.some((root) => abs === root || abs.startsWith(root + sep))
  if (!okFlag) {
    throw new Error("path outside allowed roots: " + abs
      + "（允许的根：" + roots.join(", ") + "）。这条记录的文件路径不在本靶标目录内，已拒绝读取。")
  }
  return abs
}

/**
 * 源文件路径校验（读/复制入口用）：解析符号链接后再判断是否仍在允许的根目录内。
 *
 * `assertPathWithin` 只做词法 resolve；如果允许根里有指向外部的软链接，词法检查
 * 会被绕过。读文件前用真实路径再校验一次，并返回真实路径供 readFile/copyFile 使用。
 * @param target - 源文件路径（绝对路径或相对 base 的候选）。
 * @param allowedRoots - 允许的根目录。
 * @returns 真实绝对路径。
 * @throws 源文件不存在或越界时抛错。
 */
export function assertSourceWithin(target, allowedRoots) {
  const abs = resolve(String(target || ''))
  let real
  try { real = realpathSync(abs) } catch { throw new Error('source not found: ' + target) }
  const roots = (allowedRoots || []).filter((r) => typeof r === 'string' && r !== '')
    .map((r) => { try { return realpathSync(r) } catch { return resolve(r) } })
  return assertPathWithin(real, roots)
}

/**
 * 把用户/模型传来的源文件路径解析成实际存在的安全路径。
 *
 * 相对路径先尝试相对 `baseDir`（保持既有语义：截图/攻击文件相对靶标目录、POC 相对 pocs/），
 * 找不到再尝试相对各额外允许根（例如当前会话工作目录）；绝对路径只接受允许根内的文件。
 * @param givenPath - 原始路径。
 * @param baseDir - 默认相对根。
 * @param extraRoots - 额外允许的根（会话工作目录等）。
 * @returns 真实绝对路径。
 */
export function resolveExistingSource(givenPath, baseDir, extraRoots = []) {
  const raw = String(givenPath || '').trim()
  if (raw === '') throw new Error('source path required')
  const roots = [baseDir, ...(Array.isArray(extraRoots) ? extraRoots : [])]
    .filter((r) => typeof r === 'string' && r !== '')
  const dirs = []
  const seenDirs = new Set()
  for (const r of roots) {
    const abs = resolve(r)
    if (seenDirs.has(abs)) continue
    seenDirs.add(abs)
    dirs.push(abs)
  }
  const candidates = isAbsolute(raw) ? [raw] : dirs.map((d) => join(d, raw))
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    return assertSourceWithin(candidate, dirs)
  }
  throw new Error('source not found: ' + raw
    + '（只允许靶标目录、pocs/ 或当前会话工作目录内的文件；可改用 data_base64/content）')
}
