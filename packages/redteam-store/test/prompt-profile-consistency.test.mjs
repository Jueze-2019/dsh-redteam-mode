/**
 * 提示词与 profile 工具裁剪一致性回归测试（零依赖）
 *
 * 跑法：node packages/redteam-store/test/prompt-profile-consistency.test.mjs
 *
 * 为什么要有这个测试：执行角色的提示词由公共段落 + 角色正文拼成，而角色预设
 * 会按 profile 裁掉越界写工具（PROFILE_EXCLUDES）。两边各自维护时，公共段落
 * 很容易出现"要求调用本角色根本没有的工具"（例如 recon/assess/internal-recon
 * 被要求 redteam_score_hit、vuln-scan 被要求 redteam_access_add）。模型会因此
 * 猜工具名、空转，或放弃落库。这里锁住：
 *   ① 七个角色各对应一个 profile（plan → all，其余同名）；
 *   ② DEFAULT_PROMPTS[role] 不出现 PROFILE_EXCLUDES[role] 里的任何工具名；
 *   ③ 提示词里出现的 redteam_* 工具名都在该角色可见的工具目录里；
 *   ④ gen-prompts.mjs 可重复运行（临时副本连续两次无 diff，且只留一行哨兵）。
 *
 * ⚠️ ②③ 依赖 core.js 已由 gen-prompts.mjs 从 prompts.src.js / prompts.roles.md
 * 重新生成；只改源文件不生成时本测试会红（这正是本次审计要防的漂移）。
 */
import { register } from 'node:module'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/* tools/index.js 顶层 import @deepseek-ai/dsh-tools；与 tool-schema.test.mjs 同样打桩 */
register(new URL(
  'data:text/javascript,export function resolve(s,c,n){if(s==="@deepseek-ai/dsh-tools")return{shortCircuit:true,url:"data:text/javascript,export const defineTool=(t)=>t"};return n(s,c)}',
), import.meta.url)

const { PROFILE_EXCLUDES, apply } = await import('../../redteam-tools/lib/index.js')
const { DEFAULT_PROMPTS } = await import('../lib/core.js')

let pass = 0
let fail = 0
const ok = (cond, msg) => { if (cond) { pass += 1; console.log(`  ✓ ${msg}`) } else { fail += 1; console.log(`  ✗ ${msg}`) } }

const ROLES = ['plan', 'recon', 'assess', 'vuln-scan', 'exploit', 'internal-recon', 'internal']
const TOOL_RE = /redteam_[a-z0-9_]+/g
const toolsIn = (text) => new Set(String(text).match(TOOL_RE) || [])

console.log('— 角色与 profile 映射')
ok(Object.keys(DEFAULT_PROMPTS).length === 7 && ROLES.every((r) => typeof DEFAULT_PROMPTS[r] === 'string' && DEFAULT_PROMPTS[r].trim() !== ''),
  'DEFAULT_PROMPTS 是七个角色（含 plan / internal-recon），没有空提示词')
ok(ROLES.filter((r) => r !== 'plan').every((r) => PROFILE_EXCLUDES[r] instanceof Set),
  '六个执行角色都有同名 profile 裁剪表：' + ROLES.filter((r) => r !== 'plan').join('/'))
ok(PROFILE_EXCLUDES.plan === undefined, 'plan 不裁剪（profile=all），与主预设未配置 profile 一致')
ok([...Object.keys(PROFILE_EXCLUDES)].every((p) => ROLES.includes(p)),
  'PROFILE_EXCLUDES 的键都是已知角色名（不会因拼写错产生永远不生效的裁剪表）')

console.log('— 提示词不出现本角色 profile 被裁掉的工具名')
for (const role of ROLES) {
  const excluded = role === 'plan' ? new Set() : PROFILE_EXCLUDES[role]
  const bad = [...toolsIn(DEFAULT_PROMPTS[role])].filter((n) => excluded.has(n))
  ok(bad.length === 0,
    `${role} 提示词不引用被本 profile 裁掉的工具${bad.length > 0 ? '：' + bad.join(', ') : ''}`)
}

console.log('— 提示词引用的工具都在本角色可见工具目录里')
for (const role of ROLES) {
  const visible = new Set()
  apply({ redteam: {}, tools: { register: (t) => visible.add(t.name) } }, { profile: role === 'plan' ? 'all' : role })
  const missing = [...toolsIn(DEFAULT_PROMPTS[role])].filter((n) => !visible.has(n))
  ok(missing.length === 0,
    `${role} 提示词里提到的 redteam_* 工具都存在${missing.length > 0 ? '（缺：' + missing.join(', ') + '）' : ''}`)
  ok(visible.size > 0, `${role} 的 profile 实际注册了工具（${visible.size} 个）`)
}

console.log('— gen-prompts.mjs 幂等（临时副本，不碰仓库 core.js）')
const here = dirname(fileURLToPath(import.meta.url))
const storeRoot = join(here, '..')
const temp = mkdtempSync(join(tmpdir(), 'rt-gen-prompts-'))
try {
  cpSync(join(storeRoot, 'lib'), join(temp, 'lib'), { recursive: true })
  cpSync(join(storeRoot, 'tools'), join(temp, 'tools'), { recursive: true })
  const gen = join(temp, 'tools', 'gen-prompts.mjs')
  const core = join(temp, 'lib', 'core.js')
  const first = spawnSync(process.execPath, [gen], { encoding: 'utf8' })
  ok(first.status === 0, '临时副本首次生成成功' + (first.status === 0 ? '' : '：' + String(first.stderr || first.stdout).trim().split('\n').slice(-1)[0]))
  const run1 = readFileSync(core, 'utf8')
  const second = spawnSync(process.execPath, [gen], { encoding: 'utf8' })
  ok(second.status === 0 && readFileSync(core, 'utf8') === run1,
    '连续生成两次无 diff（哨兵不再累积，正文也不漂移）')
  ok((run1.match(/\/\/ __REDTEAM_PROMPTS_BLOCK__/g) || []).length === 1,
    '生成物里只保留 1 行哨兵（历史 core.js 曾累积 67 行）')
  const checkOk = spawnSync(process.execPath, [gen, '--check'], { encoding: 'utf8' })
  ok(checkOk.status === 0, '--check 在已同步的 core.js 上通过且不写盘')
  writeFileSync(core, run1.replace('export const DEFAULT_PROMPTS = {', 'export const DEFAULT_PROMPTS = { // drift'), 'utf8')
  const checkDrift = spawnSync(process.execPath, [gen, '--check'], { encoding: 'utf8' })
  ok(checkDrift.status === 1 && readFileSync(core, 'utf8').includes('// drift'),
    '--check 能发现漂移并以非零退出，且不修改 core.js')
} finally {
  rmSync(temp, { recursive: true, force: true })
}

console.log(`\n通过 ${pass}/${pass + fail}`)
process.exit(fail === 0 ? 0 : 1)
