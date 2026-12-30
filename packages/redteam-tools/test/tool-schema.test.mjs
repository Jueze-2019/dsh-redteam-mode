/**
 * 工具 schema 结构自检（零依赖）
 *
 * 跑法：node packages/redteam-tools/test/tool-schema.test.mjs
 *
 * 为什么要有这个测试：DSH 在**挂载预设**时校验每个工具的参数 schema，
 * 一旦有不合法的地方（例如 object 没有显式 additionalProperties），
 * 整个预设 mount 失败 → 该会话任何 resume 都失败 → 客户端命令菜单不停重试
 * → 每次重试都要整份解码会话日志，把 dsh 进程 CPU 打满、界面卡死（v0.6.1 真实事故）。
 *
 * 所以这里把"schema 合法性"做成回归测试：新增工具时只要犯同类错误，测试立刻红。
 */
import { register } from 'node:module'

register(new URL(
  'data:text/javascript,export function resolve(s,c,n){if(s==="@deepseek-ai/dsh-tools")return{shortCircuit:true,url:"data:text/javascript,export const defineTool=(t)=>t"};return n(s,c)}',
), import.meta.url)

const { apply } = await import('../lib/index.js')
const { ROLE_ORDER } = await import('../../redteam-store/lib/core.js')
const { existsSync, readdirSync } = await import('node:fs')
const { join } = await import('node:path')
const { pathToFileURL } = await import('node:url')

/**
 * 找 DSH 自己的 schema 校验器（有就用它做权威校验，没有就只跑上面的结构自检）。
 * 为什么值得：挂载预设时用的就是它，能 100% 复现"预设 mount 失败"的条件。
 */
async function loadOfficialValidator() {
  const candidates = []
  if (process.env.DSH_TOOLS_PATH) candidates.push(process.env.DSH_TOOLS_PATH)
  const npxRoot = join(process.env.HOME || '', '.npm', '_npx')
  if (existsSync(npxRoot)) {
    for (const dir of readdirSync(npxRoot)) {
      candidates.push(join(npxRoot, dir, 'node_modules/@deepseek-ai/dsh-tools/lib/index.js'))
    }
  }
  candidates.push(join(process.cwd(), 'node_modules/@deepseek-ai/dsh-tools/lib/index.js'))
  for (const c of candidates) {
    if (existsSync(c)) {
      try {
        const mod = await import(pathToFileURL(c).href)
        if (typeof mod.assertSupportedJsonSchema === 'function') return mod
      } catch { /* 换下一个候选 */ }
    }
  }
  return undefined
}

let pass = 0
let fail = 0
const ok = (cond, msg) => { if (cond) { pass += 1; console.log(`  ✓ ${msg}`) } else { fail += 1; console.log(`  ✗ ${msg}`) } }

const tools = new Map()
apply({ redteam: {}, tools: { register: (t) => tools.set(t.name, t) } })

const problems = []
const seenObjects = { count: 0 }

/** 递归检查一个 schema 节点。path 用于报错定位。 */
function checkSchema(node, path) {
  if (node === null || typeof node !== 'object') return
  if (Array.isArray(node)) { node.forEach((x, i) => checkSchema(x, `${path}[${i}]`)); return }

  if (node.type === 'object') {
    seenObjects.count += 1
    if (node.additionalProperties !== true && node.additionalProperties !== false) {
      problems.push(`${path}: type=object 必须显式 additionalProperties: true|false（缺失会导致预设挂载失败）`)
    }
    if (node.properties !== undefined) {
      if (typeof node.properties !== 'object' || Array.isArray(node.properties)) problems.push(`${path}.properties 必须是对象`)
      else for (const [k, v] of Object.entries(node.properties)) checkSchema(v, `${path}.properties.${k}`)
    }
  }
  if (node.type === 'array') {
    if (node.items === undefined) problems.push(`${path}: type=array 必须给 items`)
    else checkSchema(node.items, `${path}.items`)
  }
  if (node.type !== undefined && !['object', 'array', 'string', 'number', 'boolean', 'integer', 'null'].includes(node.type)) {
    problems.push(`${path}: 不支持的 type=${JSON.stringify(node.type)}`)
  }
  if (node.enum !== undefined) {
    if (!Array.isArray(node.enum) || node.enum.length === 0) problems.push(`${path}.enum 必须是非空数组`)
    else if (node.enum.some((v) => typeof v !== 'string')) problems.push(`${path}.enum 只允许字符串枚举`)
  }
  /* 递归 items/properties 之外的常见包裹 */
  for (const key of ['items', 'additionalProperties']) {
    if (key === 'items' && node.type === 'array') continue
    if (node[key] !== undefined && typeof node[key] === 'object') checkSchema(node[key], `${path}.${key}`)
  }
}

for (const [name, tool] of tools) {
  if (!tool.name || !tool.description || typeof tool.execute !== 'function') {
    problems.push(`${name}: 缺少 name/description/execute`)
    continue
  }
  if (tool.parameters === undefined) continue
  for (const [pname, schema] of Object.entries(tool.parameters)) {
    checkSchema(schema, `${name}.parameters.${pname}`)
  }
}

ok(tools.size > 0, `工具集可加载（${tools.size} 个）`)
ok(seenObjects.count > 0, `检查到 ${seenObjects.count} 个 object 类型 schema 节点`)
ok(problems.length === 0, problems.length === 0 ? '所有工具 schema 合法（object 均显式声明 additionalProperties、array 均有 items）' : `发现 ${problems.length} 处 schema 问题`)
for (const p of problems.slice(0, 20)) console.log('      · ' + p)

/* 权威校验：用 DSH 挂载预设时用的同一套校验器跑一遍（找得到才跑） */
const official = await loadOfficialValidator()
if (official === undefined) {
  console.log('  · 未找到 DSH 的 schema 校验器（跳过权威校验，只跑了结构自检）')
} else {
  const bad = []
  for (const [name, tool] of tools) {
    const spec = Object.assign({}, tool.parameters || {})
    try {
      const js = typeof official.parameterSchemaSpecToJsonSchema === 'function'
        ? official.parameterSchemaSpecToJsonSchema(spec)
        : spec
      official.assertSupportedJsonSchema(js)
    } catch (error) {
      bad.push(`${name}: ${error && error.message ? error.message : String(error)}`)
    }
  }
  ok(bad.length === 0, bad.length === 0
    ? `全部 ${tools.size} 个工具通过 DSH 官方 schema 校验器（预设挂载不会再失败）`
    : `${bad.length} 个工具未通过官方校验`)
  for (const b of bad.slice(0, 10)) console.log('      · ' + b)
}

/* 关键工具的 schema 必须真的带上规则说明（避免以后被静默改掉） */
const byName = tools
ok(!/patch: \{ type: 'object' \}/.test(String(byName.get('redteam_poc_update'))), 'redteam_poc_update.patch 不再缺少 additionalProperties')
const scoreHit = byName.get('redteam_score_hit')
ok(String(scoreHit.description).includes('自己注册的账号不算得分权限'), 'redteam_score_hit 仍带"自建账号不计分"红线')
ok(scoreHit.parameters.self_created !== undefined, 'redteam_score_hit 提供 self_created 参数')
ok(/同一系统只算最高权限一次|整个目标只算一次|上限/.test(String(scoreHit.description)),
  'redteam_score_hit 说明计分口径（取高/上限）红线')
ok(scoreHit.parameters.points !== undefined, 'redteam_score_hit 提供 points（多档条目按档位记分）')
ok(scoreHit.parameters.port !== undefined, 'redteam_score_hit 提供 port 参数（服务封顶的判定粒度）')
const tunnelAdd = byName.get('redteam_tunnel_add')
ok(tunnelAdd.parameters.entry_kind !== undefined, 'redteam_tunnel_add 提供 entry_kind 参数')
ok(tunnelAdd.parameters.auth_mode !== undefined && tunnelAdd.parameters.auth_ref !== undefined, 'redteam_tunnel_add 提供认证方式与凭据引用参数')
ok(String(tunnelAdd.description).includes('不算隧道'), 'redteam_tunnel_add 仍带"自己的服务器不算隧道"红线')
/* ── 角色白名单必须覆盖 ROLE_ORDER（让"写死 enum 漏掉 assess"不再复发）────────
   预设明确要求主会话用 redteam_role_prompt 取**资产梳理**角色的提示词写进子任务描述，
   而 enum 写死 4 个值时会直接拒绝 assess —— 子智能体拿不到角色约束，
   表面只是"取不到提示词"，实际是整条资产梳理流水线失去角色约束。 */
const rolePrompt = byName.get('redteam_role_prompt')
const roleReset = byName.get('redteam_role_prompt_reset')
ok(Array.isArray(rolePrompt.parameters.role.enum), 'redteam_role_prompt.role 是白名单 enum')
ok(ROLE_ORDER.every((r) => rolePrompt.parameters.role.enum.includes(r)),
  'redteam_role_prompt 的 enum 覆盖全部作战角色（' + ROLE_ORDER.join('/') + '）')
ok(rolePrompt.parameters.role.enum.includes('assess'),
  'enum 里含 assess（曾经漏掉它，导致资产梳理提示词永远取不到）')
ok(Array.isArray(roleReset.parameters.role.enum) && ROLE_ORDER.every((r) => roleReset.parameters.role.enum.includes(r)),
  'redteam_role_prompt_reset 的 enum 同样覆盖全部作战角色')

/* ── 描述里必须写明合法值（自由 string 写错一个空格就变 legit=null，界面无从分辨）── */
const wsAdd = byName.get('redteam_webshell_add')
ok(wsAdd.parameters.shell_type !== undefined, 'redteam_webshell_add 提供 shell_type')
ok(/behinder|godzilla|冰蝎|哥斯拉/.test(String(wsAdd.parameters.shell_type.description)),
  'shell_type 描述里写明合法值（behinder / godzilla）')
ok(wsAdd.parameters.shell_type.required === true, 'shell_type 必填（execute 也会兜底校验）')
ok(Array.isArray(wsAdd.parameters.shell_type.enum)
  && ['godzilla', 'behinder', 'antSword', 'antsword', 'custom', 'other'].every((v) => wsAdd.parameters.shell_type.enum.includes(v)),
  'shell_type enum 与 store 对齐（godzilla / behinder / antSword / antsword / custom / other）')
ok(/等价/.test(String(wsAdd.parameters.shell_type.description)) && /custom/.test(String(wsAdd.parameters.shell_type.description)),
  'shell_type 描述说明 other 与 custom 等价（不再只说"只能填 other"）')
ok(/self-only|target-outbound|target-http|target-agent/.test(String(tunnelAdd.parameters.entry_kind.description)),
  'entry_kind 描述里写明四种合法值')

/* ── L-5 / L-2 / PR-02：schema 与 store/描述对齐 ───────────────────────── */
const va = byName.get('redteam_vuln_add')
ok(va.parameters.evidence.required === true, 'redteam_vuln_add.evidence 必填（空证据漏洞不入库）')
const ca = byName.get('redteam_credential_add')
ok(ca.parameters.secret_value.required === true, 'redteam_credential_add.secret_value 必填（明文落库）')
const sp = byName.get('redteam_score_point_save')
ok(sp.parameters.name.required !== true, 'redteam_score_point_save.name 非必填（内置点只传 id+enabled 即可）')
const aa = byName.get('redteam_asset_add')
ok(Array.isArray(aa.parameters.state.enum) && ['live', 'dead', 'unknown'].every((v) => aa.parameters.state.enum.includes(v)),
  'redteam_asset_add.state 带 live/dead/unknown 枚举')
for (const name of ['redteam_host', 'redteam_asset', 'redteam_data_proof', 'redteam_cleanup', 'redteam_score_hit']) {
  ok(byName.get(name).parameters.agent !== undefined, name + ' 提供 agent 归属参数（不再只能落到 plan）')
}
ok(String(rolePrompt.description).includes('内网信息收集'), 'redteam_role_prompt 描述补上“内网信息收集”')
ok(/plan/.test(String(rolePrompt.description)) && /主会话/.test(String(rolePrompt.description)),
  'redteam_role_prompt 描述明确 plan（主会话）不在可读范围')
ok(!rolePrompt.parameters.role.enum.includes('plan'), 'redteam_role_prompt.role enum 不含 plan（与 ROLE_ORDER 一致）')



console.log('— 审计修复：评估翻页 / G5-G6 / 边界证据参数')
const aq = byName.get('redteam_asset_query')
ok(aq.parameters.offset !== undefined, 'redteam_asset_query 提供 offset 分页')
ok(aq.parameters.assessed !== undefined && aq.parameters.assessed.enum.includes('no'), 'redteam_asset_query 提供 assessed=no 过滤')
ok(aq.parameters.sort.enum.includes('unassessed'), 'redteam_asset_query 支持 sort=unassessed')
const sh = byName.get('redteam_score_hit')
ok(sh.parameters.data_scale !== undefined && sh.parameters.data_scale.enum.includes('large'), 'redteam_score_hit 提供 G5 data_scale')
ok(sh.parameters.ip_version !== undefined && sh.parameters.ip_version.enum.includes('6'), 'redteam_score_hit 提供 G6 ip_version')
ok(sh.parameters.boundary_evidence !== undefined, 'redteam_score_hit 提供 boundary_evidence')
ok(!byName.has('redteam_chain_add') && !byName.has('redteam_chain'), '已移除 chain_add / chain 工具，动作记录由 score_hit 自动生成')
ok(sh.parameters.command !== undefined && sh.parameters.result !== undefined, 'redteam_score_hit 支持 command/result 自动生成动作记录')
ok(byName.get('redteam_vuln_add').parameters.request !== undefined && byName.get('redteam_vuln_add').parameters.response !== undefined, 'redteam_vuln_add 支持 request/response 自动存 HTTP 证据')


console.log('— 角色工具裁剪（profile）')
const collect = (profile) => {
  const map = new Map()
  apply({ redteam: {}, tools: { register: (t) => map.set(t.name, t) } }, { profile })
  return map
}
const allTools = collect('all')
const reconTools = collect('recon')
const assessTools = collect('assess')
const vulnTools = collect('vuln-scan')
const exploitTools = collect('exploit')
const internalReconTools = collect('internal-recon')
ok(allTools.size === 63, 'profile=all 不裁剪（63 个工具）')
ok(reconTools.size < allTools.size && !reconTools.has('redteam_score_hit') && !reconTools.has('redteam_tunnel_add') && reconTools.has('redteam_asset_add'),
  'recon profile 裁掉记分/隧道等越界写操作，保留资产入库（' + reconTools.size + ' 个）')
ok(assessTools.has('redteam_asset_assess') && !assessTools.has('redteam_vuln_add') && !assessTools.has('redteam_webshell_add'),
  'assess profile 保留评估工具、裁掉漏洞/入口写操作（' + assessTools.size + ' 个）')
ok(vulnTools.has('redteam_vuln_add') && vulnTools.has('redteam_score_hit') && !vulnTools.has('redteam_tunnel_add'),
  'vuln-scan profile 保留漏洞发现/记分/单资产覆盖（' + vulnTools.size + ' 个）')
ok(exploitTools.size === 55 && exploitTools.has('redteam_vuln_add') && exploitTools.has('redteam_webshell_add')
  && exploitTools.has('redteam_score_hit') && !exploitTools.has('redteam_asset_assess'),
  'exploit profile 保留漏洞利用/记分、裁掉评估（55 个）')
ok(internalReconTools.size === 40 && internalReconTools.has('redteam_asset_add') && !internalReconTools.has('redteam_score_hit'),
  'internal-recon profile 保留资产入库/query/主机覆盖，裁掉记分/利用（' + internalReconTools.size + ' 个）')
const internalTools = collect('internal')
ok(internalTools.size === 56 && internalTools.has('redteam_host') && internalTools.has('redteam_next_action'),
  'internal profile 保留主机覆盖/下一动作（' + internalTools.size + ' 个）')

console.log(`\n通过 ${pass}/${pass + fail}`)
process.exit(fail === 0 ? 0 : 1)
