/**
 * 剩余 Medium/Low 回归（工具层）：M-3 / L-2 / L-3 / L-4 / L-5 / L-6 / I-5 / PR-02 / L-7。
 *
 * 对应 v0.16.4 审计中除 P0 之外的问题：
 *   M-3 webshell_add shell_type 描述/枚举与 store 对齐（other → custom）；
 *   L-2 host/asset/data_proof/cleanup/score_hit 补 agent 归属，显式 created_by 不被覆盖；
 *   L-3 单条 asset_add / vuln_add 也做 scopeCheck（out_of_scope 拒绝，unresolved 放行）；
 *   L-4 score_list achieved 按 counted>0（自建/封顶命中不算已拿下）；
 *   L-5 vuln evidence / credential secret_value / webshell shell_type 必填与校验；
 *   L-6 直接 ok:false 统一 error_kind/hint；HTTP 证据失败返回 warning/http_evidence_error；
 *   I-5 resolveRootSession 优先用 sessions.list() 的 header.parentSession 链（支持多层嵌套），保留 .store 兜底；
 *   PR-02 role_prompt 描述补“内网信息收集”并明确 plan（主会话）不可读；
 *   Lead 补充：redteam_sessions 对 auth_status=missing 的隧道给出明确警告。
 *
 * 跑法：node packages/redteam-tools/test/remaining-tools.test.mjs
 */
import { register } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

register(new URL(
  'data:text/javascript,export function resolve(s,c,n){if(s==="@deepseek-ai/dsh-tools")return{shortCircuit:true,url:"data:text/javascript,export const defineTool=(t)=>t"};return n(s,c)}',
), import.meta.url)

const { apply, PROFILE_EXCLUDES } = await import('../lib/index.js')
const { RedteamStore } = await import('../../redteam-store/lib/core.js')

let pass = 0
let fail = 0
const ok = (cond, msg) => {
  if (cond) { pass += 1; console.log('  ✓ ' + msg) } else { fail += 1; console.log('  ✗ ' + msg) }
}

function makeTools(profile, store, options = {}) {
  const tools = new Map()
  const handlers = new Map()
  const sessions = options.sessions || []
  const children = options.children || []
  const ctx = {
    redteam: store,
    tools: { register: (tool) => tools.set(tool.name, tool) },
    on: (event, listener) => handlers.set(event, listener),
    get: (name) => {
      if (name === 'subagents') {
        return options.subagents || {
          listDescendants: async () => children,
          listChildren: async () => children,
        }
      }
      if (name === 'sessions') {
        if (options.noSessions === true) return undefined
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
  return { tools, handlers, ctx }
}

const execFor = (id, parentSession) => ({
  agent: {
    session: parentSession === undefined
      ? { id, header: { id } }
      : { id, header: { id, parentSession } },
  },
})

async function call(tools, name, args, exec) {
  const tool = tools.get(name)
  if (tool === undefined) throw new Error('tool not registered: ' + name)
  const raw = await tool.execute(args || {}, exec || execFor('rem-main'))
  return typeof raw === 'string' ? JSON.parse(raw) : raw
}

const root = mkdtempSync(join(tmpdir(), 'rt-remaining-tools-'))
try {
  /* ════════════════════════════════════════════════════════════════════
     一、L-2 agent 归属：新增 agent 参数、agentOf 优先显式值、不覆盖 created_by
     ════════════════════════════════════════════════════════════════════ */
  console.log('— L-2 agent 归属：host / asset / data_proof / cleanup / score_hit')
  const attrStore = new RedteamStore(join(root, 'attr'))
  const attrId = attrStore.openEngagement('归属回归', [], { bindCurrent: false }).id
  const attrTools = makeTools('all', attrStore).tools
  const attrExec = execFor('attr-main')

  const attrAssetRes = await call(attrTools, 'redteam_asset_add', {
    engagement: attrId, ip: '10.1.1.1', provenance: 'active', tool: 'manual', state: 'live',
  }, attrExec)
  const attrAssetId = attrAssetRes.asset && attrAssetRes.asset.id
  ok(attrAssetRes.ok === true && attrAssetId !== undefined, '归属场景：准备测试资产')

  const hostUpdate = await call(attrTools, 'redteam_host', {
    engagement: attrId, op: 'update', asset_id: attrAssetId, files: 'partial', agent: 'vuln-scan',
  }, attrExec)
  ok(hostUpdate.ok === true && hostUpdate.coverage.updated_by === 'vuln-scan',
    'host op=update：按 agent 归属（不再落到 plan）')

  const hostFinding = await call(attrTools, 'redteam_host', {
    engagement: attrId, op: 'finding', asset_id: attrAssetId, kind: 'file', title: '发现配置', agent: 'recon',
  }, attrExec)
  const hostFindingRow = hostFinding.coverage && hostFinding.coverage.findings
    ? hostFinding.coverage.findings[0] : undefined
  ok(hostFinding.ok === true && hostFinding.coverage.updated_by === 'recon'
    && hostFindingRow && hostFindingRow.created_by === 'recon',
    'host op=finding：finding.created_by / coverage.updated_by 都按 agent 归属')

  const hostExplicit = await call(attrTools, 'redteam_host', {
    engagement: attrId, op: 'finding', asset_id: attrAssetId, kind: 'web', title: '显式 created_by',
    created_by: 'custom-role',
  }, attrExec)
  ok(hostExplicit.ok === true && hostExplicit.coverage.findings[0].created_by === 'custom-role',
    'host finding：显式 created_by 不被默认 plan 覆盖')

  const assetUpdate = await call(attrTools, 'redteam_asset', {
    engagement: attrId, op: 'update', asset_id: attrAssetId, surface: 'partial', agent: 'assess',
  }, attrExec)
  ok(assetUpdate.ok === true && assetUpdate.coverage.updated_by === 'assess',
    'asset op=update：按 agent 归属')

  const proofAgent = await call(attrTools, 'redteam_data_proof', {
    engagement: attrId, op: 'add', target: '10.1.1.1', fields: ['姓名'], row_count: 10, agent: 'exploit',
  }, attrExec)
  const proofList1 = await call(attrTools, 'redteam_data_proof', { engagement: attrId, op: 'list' }, attrExec)
  ok(proofAgent.ok === true && proofList1.items[0].created_by === 'exploit',
    'data_proof op=add：按 agent 归属')

  const proofExplicit = await call(attrTools, 'redteam_data_proof', {
    engagement: attrId, op: 'add', target: '10.1.1.1', fields: ['手机号'], row_count: 5, created_by: 'recon',
  }, attrExec)
  const proofList2 = await call(attrTools, 'redteam_data_proof', { engagement: attrId, op: 'list' }, attrExec)
  ok(proofExplicit.ok === true && proofList2.items[0].created_by === 'recon',
    'data_proof：显式 created_by 不被覆盖（不再一律变成 plan）')

  const proofBoth = await call(attrTools, 'redteam_data_proof', {
    engagement: attrId, op: 'add', target: '10.1.1.1', fields: ['邮箱'], row_count: 1,
    agent: 'exploit', created_by: 'recon',
  }, attrExec)
  const proofList3 = await call(attrTools, 'redteam_data_proof', { engagement: attrId, op: 'list' }, attrExec)
  ok(proofBoth.ok === true && proofList3.items[0].created_by === 'exploit',
    'agentOf：同时给 agent 与 created_by 时优先 agent')

  const cleanupAgent = await call(attrTools, 'redteam_cleanup', {
    engagement: attrId, op: 'add', kind: 'file', target: '10.1.1.1', location: '/tmp/x', agent: 'internal',
  }, attrExec)
  const cleanupList1 = await call(attrTools, 'redteam_cleanup', { engagement: attrId, op: 'list' }, attrExec)
  ok(cleanupAgent.ok === true && cleanupList1.items[0].created_by === 'internal',
    'cleanup op=add：按 agent 归属')

  const cleanupExplicit = await call(attrTools, 'redteam_cleanup', {
    engagement: attrId, op: 'add', kind: 'account', target: '10.1.1.1', location: 'u1', created_by: 'recon',
  }, attrExec)
  const cleanupList2 = await call(attrTools, 'redteam_cleanup', { engagement: attrId, op: 'list' }, attrExec)
  ok(cleanupExplicit.ok === true && cleanupList2.items[0].created_by === 'recon',
    'cleanup：显式 created_by 不被覆盖')

  const hitAgent = await call(attrTools, 'redteam_score_hit', {
    engagement: attrId, code: 'terminal-access', target: 'pc-attr', evidence: '主机权限归属测试',
    points: 10, agent: 'vuln-scan', command: 'id',
  }, attrExec)
  const attrSteps = attrStore.listChain(attrId)
  const attrStep = attrSteps.find((s) => s.id === hitAgent.step_id)
  ok(hitAgent.ok === true && attrStep !== undefined && attrStep.agent === 'vuln-scan',
    'score_hit：agent 写入自动动作步骤')

  const hitRecorded = await call(attrTools, 'redteam_score_hit', {
    engagement: attrId, code: 'terminal-access', target: 'pc-attr-2', evidence: 'recorded_by 归属测试',
    points: 10, recorded_by: 'assess', command: 'whoami',
  }, attrExec)
  const attrSteps2 = attrStore.listChain(attrId)
  const attrStep2 = attrSteps2.find((s) => s.id === hitRecorded.step_id)
  ok(hitRecorded.ok === true && attrStep2 !== undefined && attrStep2.agent === 'assess',
    'score_hit：未给 agent 时 recorded_by 作为归属回退')

  /* ════════════════════════════════════════════════════════════════════
     二、L-3 单条 asset_add / vuln_add 的 scope 校验（out 拒绝、unresolved 放行）
     ════════════════════════════════════════════════════════════════════ */
  console.log('— L-3 单条写入 scopeCheck：out_of_scope 明确拒绝，unresolved 不拒')
  const scopeStore = new RedteamStore(join(root, 'scope'))
  const scopeId = scopeStore.openEngagement('范围回归', ['10.0.0.0/24'], { bindCurrent: false }).id
  const scopeTools = makeTools('all', scopeStore).tools
  const scopeExec = execFor('scope-main')

  const outAsset = await call(scopeTools, 'redteam_asset_add', {
    engagement: scopeId, ip: '10.9.9.9', provenance: 'active', tool: 'manual',
  }, scopeExec)
  ok(outAsset.ok === false && outAsset.reason === 'out_of_scope'
    && /out_of_scope/.test(outAsset.error || '') && Array.isArray(outAsset.scope)
    && outAsset.scope.includes('10.0.0.0/24'),
  'asset_add：范围外 IP 明确拒绝（与 batch 同口径）')
  ok(scopeStore.listAssets(scopeId, { ip: '10.9.9.9' }).items.length === 0,
    'asset_add：范围外资产没有入库')

  const inAsset = await call(scopeTools, 'redteam_asset_add', {
    engagement: scopeId, ip: '10.0.0.5', provenance: 'active', tool: 'manual',
  }, scopeExec)
  ok(inAsset.ok === true, 'asset_add：范围内 IP 正常写入')

  const outVuln = await call(scopeTools, 'redteam_vuln_add', {
    engagement: scopeId, title: '范围外漏洞', severity: 'high', target: 'http://10.9.9.9', evidence: '回显',
  }, scopeExec)
  ok(outVuln.ok === false && outVuln.reason === 'out_of_scope' && /out_of_scope/.test(outVuln.error || ''),
    'vuln_add：范围外 target 明确拒绝（与 batch 同口径）')
  ok(scopeStore.listVulns(scopeId).items.length === 0, 'vuln_add：范围外漏洞没有入库')

  const unresolvedVuln = await call(scopeTools, 'redteam_vuln_add', {
    engagement: scopeId, title: '域名未解析', severity: 'medium', target: 'http://oa.example.com', evidence: '回显',
  }, scopeExec)
  ok(unresolvedVuln.ok === true, 'vuln_add：无法解析的域名按 unresolved 放行（不误拒）')

  const inVuln = await call(scopeTools, 'redteam_vuln_add', {
    engagement: scopeId, title: '范围内漏洞', severity: 'high', target: 'http://10.0.0.5:8080', evidence: '回显',
  }, scopeExec)
  ok(inVuln.ok === true, 'vuln_add：范围内 target 正常写入')

  /* ════════════════════════════════════════════════════════════════════
     三、L-4 score_list achieved 按 counted>0（自建/未计分命中不算已拿下）
     ════════════════════════════════════════════════════════════════════ */
  console.log('— L-4 score_list achieved：按 counted>0 判定')
  const scoreStore = new RedteamStore(join(root, 'score'))
  const scoreId = scoreStore.openEngagement('得分回归', [], { bindCurrent: false }).id
  const scoreTools = makeTools('all', scoreStore).tools
  const scoreExec = execFor('score-main')

  const selfHit = await call(scoreTools, 'redteam_score_hit', {
    engagement: scoreId, code: 'terminal-access', target: 'pc-self', evidence: '自建账号留痕',
    self_created: true, points: 10,
  }, scoreExec)
  const list1 = await call(scoreTools, 'redteam_score_list', { engagement: scoreId }, scoreExec)
  const terminal1 = list1.items.find((p) => p.code === 'terminal-access')
  ok(selfHit.ok === true && selfHit.counted === false && terminal1 !== undefined
    && terminal1.achieved === false && terminal1.has_hits === true
    && terminal1.hits >= 1 && terminal1.counted === 0,
  'score_list：有命中但未计分时 achieved=false（has_hits 仍为 true）')

  const realHit = await call(scoreTools, 'redteam_score_hit', {
    engagement: scoreId, code: 'terminal-access', target: 'pc-real', evidence: '真实主机权限', points: 10,
  }, scoreExec)
  const list2 = await call(scoreTools, 'redteam_score_list', { engagement: scoreId }, scoreExec)
  const terminal2 = list2.items.find((p) => p.code === 'terminal-access')
  ok(realHit.ok === true && realHit.counted === true && terminal2 !== undefined
    && terminal2.achieved === true && terminal2.counted >= 1,
  'score_list：真正计分后 achieved=true')

  /* ════════════════════════════════════════════════════════════════════
     四、L-5 + M-3 schema / execute 校验（证据、明文凭据、shell_type、得分点 name）
     ════════════════════════════════════════════════════════════════════ */
  console.log('— L-5/M-3 execute 校验与 shell_type other/custom 对齐')
  const valStore = new RedteamStore(join(root, 'validate'))
  const valId = valStore.openEngagement('校验回归', [], { bindCurrent: false }).id
  const valTools = makeTools('all', valStore).tools
  const valExec = execFor('val-main')

  const noEvidence = await call(valTools, 'redteam_vuln_add', {
    engagement: valId, title: '无证据漏洞', severity: 'high', target: '10.0.0.1',
  }, valExec)
  ok(noEvidence.ok === false && noEvidence.error_kind === 'bad_input' && /evidence/.test(noEvidence.error || ''),
    'vuln_add：缺 evidence 被执行层拒绝（bad_input）')
  const blankEvidence = await call(valTools, 'redteam_vuln_add', {
    engagement: valId, title: '空白证据漏洞', severity: 'high', target: '10.0.0.1', evidence: '   ',
  }, valExec)
  ok(blankEvidence.ok === false && blankEvidence.error_kind === 'bad_input',
    'vuln_add：纯空白 evidence 同样拒绝')
  const batchNoEvidence = await call(valTools, 'redteam_batch', {
    engagement: valId, kind: 'vulns', items: [{ title: '批量无证据漏洞', severity: 'high', target: '10.0.0.2' }],
  }, valExec)
  ok(batchNoEvidence.ok === true && batchNoEvidence.inserted === 0
    && batchNoEvidence.rejected.length === 1 && /evidence/.test(batchNoEvidence.rejected[0].reason || ''),
  'batch kind=vulns：缺 evidence 的条目进 rejected（与单条红线一致）')
  ok(valStore.listVulns(valId).items.length === 0, 'vuln_add：被拒的漏洞没有入库')

  const noSecret = await call(valTools, 'redteam_credential_add', {
    engagement: valId, host: '10.0.0.1', username: 'u',
  }, valExec)
  ok(noSecret.ok === false && noSecret.error_kind === 'bad_input' && /secret_value/.test(noSecret.error || ''),
    'credential_add：缺 secret_value 被拒绝（bad_input）')
  const blankSecret = await call(valTools, 'redteam_credential_add', {
    engagement: valId, host: '10.0.0.1', username: 'u2', secret_value: '   ',
  }, valExec)
  ok(blankSecret.ok === false && blankSecret.error_kind === 'bad_input',
    'credential_add：纯空白 secret_value 同样拒绝')
  ok(valStore.listCredentials(valId).length === 0, 'credential_add：被拒凭据没有入库')

  const wsNoType = await call(valTools, 'redteam_webshell_add', {
    engagement: valId, url: 'http://127.0.0.1:9/no-type.jsp',
  }, valExec)
  ok(wsNoType.ok === false && wsNoType.error_kind === 'bad_input' && /shell_type/.test(wsNoType.error || ''),
    'webshell_add：缺 shell_type 被拒绝（bad_input）')
  const wsBadType = await call(valTools, 'redteam_webshell_add', {
    engagement: valId, url: 'http://127.0.0.1:9/bad-type.jsp', shell_type: 'one-line',
  }, valExec)
  ok(wsBadType.ok === false && wsBadType.error_kind === 'bad_input' && /shell_type/.test(wsBadType.error || ''),
    'webshell_add：非法 shell_type 被拒绝（bad_input）')

  const shellCases = [
    ['other', 'http://127.0.0.1:9/other.jsp', 'custom'],
    ['custom', 'http://127.0.0.1:9/custom.jsp', 'custom'],
    ['antSword', 'http://127.0.0.1:9/ant.jsp', 'antSword'],
    ['antsword', 'http://127.0.0.1:9/ant2.jsp', 'antSword'],
    ['godzilla', 'http://127.0.0.1:9/god.jsp', 'godzilla'],
    ['behinder', 'http://127.0.0.1:9/beh.jsp', 'behinder'],
  ]
  for (const [input, url, expected] of shellCases) {
    const r = await call(valTools, 'redteam_webshell_add', {
      engagement: valId, url, shell_type: input, note: input === 'other' ? '只能用自研马' : undefined,
    }, valExec)
    const row = valStore.listWebshells(valId).find((w) => w.url === url)
    ok(r.ok === true && r.shell_type === expected && row !== undefined && row.shell_type === expected,
      'webshell_add：shell_type=' + input + ' 入库为 ' + expected)
  }

  const valPoints = valStore.listScorePoints(valId).items
  const builtinPoint = valPoints.find((p) => p.builtin === true)
  ok(builtinPoint !== undefined, '得分点场景：存在内置得分点')
  const toggleOff = await call(valTools, 'redteam_score_point_save', {
    engagement: valId, id: builtinPoint.id, enabled: false,
  }, valExec)
  ok(toggleOff.ok === true && toggleOff.updated === true && toggleOff.builtin === true,
    'score_point_save：内置点只传 id+enabled 可停用（无需 name）')
  const afterToggle = valStore.listScorePoints(valId).items.find((p) => p.id === builtinPoint.id)
  ok(afterToggle !== undefined && afterToggle.enabled === false, 'score_point_save：内置点启用状态已落库')

  const noNameNew = await call(valTools, 'redteam_score_point_save', {
    engagement: valId, points: 5,
  }, valExec)
  ok(noNameNew.ok === false && noNameNew.error_kind === 'bad_input' && /name required/.test(noNameNew.error || ''),
    'score_point_save：新增自建点缺 name 仍由 store 报错（bad_input）')
  const selfPoint = await call(valTools, 'redteam_score_point_save', {
    engagement: valId, name: '自建测试点', points: 5, category: '其他',
  }, valExec)
  ok(selfPoint.ok === true && selfPoint.updated === false, 'score_point_save：带 name 可新增自建点')
  const selfEditNoName = await call(valTools, 'redteam_score_point_save', {
    engagement: valId, id: selfPoint.id, enabled: false,
  }, valExec)
  ok(selfEditNoName.ok === false && selfEditNoName.error_kind === 'bad_input' && /name required/.test(selfEditNoName.error || ''),
    'score_point_save：修改自建点仍要求 name')

  /* ════════════════════════════════════════════════════════════════════
     五、L-6 直接 ok:false 统一 error_kind/hint；HTTP 证据失败不静默
     ════════════════════════════════════════════════════════════════════ */
  console.log('— L-6 错误返回形状与 HTTP 证据失败 warning')
  const getMissing = await call(valTools, 'redteam_asset_get', { engagement: valId, id: 999999 }, valExec)
  ok(getMissing.ok === false && getMissing.error_kind === 'bad_input'
    && typeof getMissing.hint === 'string' && getMissing.hint.length > 0,
  'asset_get：对象不存在也返回 error_kind/hint')

  const bindEmpty = await call(valTools, 'redteam_session_bind', {}, valExec)
  ok(bindEmpty.ok === false && bindEmpty.error_kind === 'bad_input'
    && typeof bindEmpty.hint === 'string' && Array.isArray(bindEmpty.candidates),
  'session_bind：省略 engagement 失败带 error_kind/hint 与候选')
  const bindMissing = await call(valTools, 'redteam_session_bind', { engagement: '不存在的靶标' }, valExec)
  ok(bindMissing.ok === false && bindMissing.error_kind === 'bad_input'
    && typeof bindMissing.hint === 'string' && Array.isArray(bindMissing.candidates),
  'session_bind：靶标不存在失败带 error_kind/hint')

  const roleBad = await call(valTools, 'redteam_role_prompt', { engagement: valId, role: 'nope' }, valExec)
  ok(roleBad.ok === false && roleBad.error_kind === 'bad_input' && /unknown role/.test(roleBad.error || '')
    && typeof roleBad.hint === 'string',
  'role_prompt：未知角色失败带 error_kind/hint')
  const rolePlan = await call(valTools, 'redteam_role_prompt', { engagement: valId, role: 'plan' }, valExec)
  ok(rolePlan.ok === false && rolePlan.error_kind === 'bad_input'
    && /plan/.test(rolePlan.error || '') && /主会话/.test(rolePlan.error || ''),
  'role_prompt：plan（主会话）被明确拒绝并说明原因')
  const roleInternalRecon = await call(valTools, 'redteam_role_prompt', {
    engagement: valId, role: 'internal-recon',
  }, valExec)
  ok(roleInternalRecon.ok === true && roleInternalRecon.role === 'internal-recon'
    && typeof roleInternalRecon.prompt === 'string' && roleInternalRecon.prompt.length > 0,
  'role_prompt：internal-recon 可读（内网信息收集）')

  const rolesRes = await call(valTools, 'redteam_roles', {}, valExec)
  const internalReconRole = rolesRes.roles.find((r) => r.role === 'internal-recon')
  ok(rolesRes.ok === true && internalReconRole !== undefined
    && internalReconRole.title === '内网信息收集'
    && rolesRes.roles.some((r) => r.role === 'plan')
    && /plan/.test(rolesRes.note || '') && /主会话/.test(rolesRes.note || ''),
  'PR-02：redteam_roles 列出 internal-recon 与 plan，并说明 plan 不可下发')

  const pocMissing = await call(valTools, 'redteam_poc_get', { code: 'no-such-code' })
  ok(pocMissing.ok === false && pocMissing.error_kind === 'bad_input'
    && typeof pocMissing.hint === 'string' && pocMissing.hint.length > 0,
  'poc_get：知识库条目不存在失败带 error_kind/hint')

  const slotTools = makeTools('all', valStore, { sessions: [] }).tools
  const slotNoOwner = await call(slotTools, 'redteam_agent_slot', { action: 'status' }, { agent: {} })
  ok(slotNoOwner.ok === false && slotNoOwner.error_kind === 'failed'
    && typeof slotNoOwner.hint === 'string' && /会话 id/.test(slotNoOwner.error || ''),
  'agent_slot：取不到会话 id 失败带 error_kind/hint')

  const slotExec = execFor('rem-slot-full-main')
  const slotAcquired = []
  for (let i = 1; i <= 3; i += 1) {
    slotAcquired.push(await call(slotTools, 'redteam_agent_slot', { action: 'acquire', label: 'full-' + i }, slotExec))
  }
  const slotFull = await call(slotTools, 'redteam_agent_slot', { action: 'acquire', label: 'full-4' }, slotExec)
  ok(slotAcquired.every((r) => r.ok === true) && slotFull.ok === false
    && slotFull.error_kind === 'failed' && /并发已满/.test(slotFull.error || '')
    && typeof slotFull.hint === 'string',
  'agent_slot：并发已满失败带 error_kind/hint')
  for (const r of slotAcquired) {
    await call(slotTools, 'redteam_agent_slot', { action: 'release', key: r.slot }, slotExec)
  }

  valStore.importBundle(valId, {
    assets: [
      { ip: '10.0.0.1', provenance: 'active', tool: 'manual' },
      { ip: '10.0.0.2', provenance: 'active', tool: 'manual' },
    ],
  })
  const graphTooBig = await call(valTools, 'redteam_asset_graph', { engagement: valId, maxNodes: 1 }, valExec)
  ok(graphTooBig.ok === false && graphTooBig.error_kind === 'bad_input'
    && typeof graphTooBig.hint === 'string' && Array.isArray(graphTooBig.segments),
  'asset_graph：节点过多失败带 error_kind/hint')
  const pathTooBig = await call(valTools, 'redteam_attack_path', { engagement: valId, maxNodes: 1 }, valExec)
  ok(pathTooBig.ok === false && pathTooBig.error_kind === 'bad_input'
    && typeof pathTooBig.hint === 'string',
  'attack_path：节点过多失败带 error_kind/hint')

  const preNoSkills = makeTools('all', valStore, { sessions: [] }).tools
  const preUnavailable = await call(preNoSkills, 'redteam_preflight', {}, execFor('rem-pre-main'))
  ok(preUnavailable.ok === false && preUnavailable.error_kind === 'failed'
    && typeof preUnavailable.hint === 'string' && /技能注册表不可用/.test(preUnavailable.error || ''),
  'preflight：技能注册表不可用失败带 error_kind/hint')

  const preEmpty = makeTools('all', valStore, {
    sessions: [],
    skills: { list: async () => [], get: async () => undefined },
  }).tools
  const preNone = await call(preEmpty, 'redteam_preflight', {}, execFor('rem-pre-empty'))
  ok(preNone.ok === false && preNone.error_kind === 'failed'
    && typeof preNone.hint === 'string',
  'preflight：一项技能都没检查到时 ok=false 也带统一失败形状')
  const preUnknown = await call(preEmpty, 'redteam_preflight', { include: 'nope' }, execFor('rem-pre-unknown'))
  ok(preUnknown.ok === false && preUnknown.error_kind === 'bad_input'
    && typeof preUnknown.hint === 'string' && preUnknown.include
    && preUnknown.include.unknown[0] === 'nope',
  'preflight：include 未知技能时 ok=false 带 bad_input/hint')

  const httpStore = new RedteamStore(join(root, 'http'))
  const httpId = httpStore.openEngagement('HTTP 证据失败回归', [], { bindCurrent: false }).id
  const httpTools = makeTools('all', httpStore).tools
  const httpExec = execFor('http-main')
  const originalAddHttpEvidence = httpStore.addHttpEvidence.bind(httpStore)
  httpStore.addHttpEvidence = () => { throw new Error('disk full: evidence write failed') }
  try {
    const vulnHttpFail = await call(httpTools, 'redteam_vuln_add', {
      engagement: httpId, title: '证据保存失败漏洞', severity: 'high', target: '10.0.0.8',
      evidence: '回显证据', request: 'GET / HTTP/1.1\nHost: 10.0.0.8',
    }, httpExec)
    ok(vulnHttpFail.ok === true && vulnHttpFail.http_evidence_id === null
      && /disk full/.test(vulnHttpFail.http_evidence_error || '')
      && /HTTP 证据保存失败/.test(vulnHttpFail.warning || ''),
    'vuln_add：HTTP 证据保存失败返回 http_evidence_error + warning，漏洞仍落库')

    const batchHttpFail = await call(httpTools, 'redteam_batch', {
      engagement: httpId, kind: 'vulns',
      items: [
        { title: '批量证据失败漏洞', severity: 'high', target: '10.0.0.9', evidence: '回显证据', request: 'GET / HTTP/1.1\nHost: 10.0.0.9' },
        { title: '无请求批量漏洞', severity: 'high', target: '10.0.0.10', evidence: '回显证据' },
      ],
    }, httpExec)
    ok(batchHttpFail.ok === true && batchHttpFail.inserted === 2
      && /disk full/.test(batchHttpFail.results[0].http_evidence_error || '')
      && /HTTP 证据未保存成功/.test(batchHttpFail.warning || '')
      && batchHttpFail.results[1].http_evidence_error === undefined,
    'batch：HTTP 证据保存失败写入 results[].http_evidence_error 与顶层 warning')
  } finally {
    httpStore.addHttpEvidence = originalAddHttpEvidence
  }

  /* ════════════════════════════════════════════════════════════════════
     六、I-5 嵌套会话 resolveRootSession：sessions.list() header 链 + .store 兜底
     ════════════════════════════════════════════════════════════════════ */
  console.log('— I-5 resolveRootSession：优先 sessions.list() 多层嵌套，保留 .store 兜底')
  const nestedStore = new RedteamStore(join(root, 'nested'))
  const nestedSessions = [
    { id: 'nested-root', header: { id: 'nested-root', agentPreset: 'redteam' } },
    { id: 'nested-child', header: { id: 'nested-child', parentSession: 'nested-root', agentPreset: 'redteam-worker' } },
    { id: 'nested-grand', header: { id: 'nested-grand', parentSession: 'nested-child', agentPreset: 'redteam-worker' } },
  ]
  const nestedTools = makeTools('all', nestedStore, { sessions: nestedSessions }).tools
  const nestedRootExec = execFor('nested-root')
  const nestedGrandExec = execFor('nested-grand', 'nested-child')
  const nestedOpened = await call(nestedTools, 'redteam_engagement_open', { target: '嵌套回归' }, nestedRootExec)
  const nestedInfo = await call(nestedTools, 'redteam_session_info', {}, nestedGrandExec)
  ok(nestedInfo.ok === true && nestedInfo.session.root_session === 'nested-root'
    && nestedInfo.session.parent_session === 'nested-child'
    && JSON.stringify(nestedInfo.session.session_chain) === JSON.stringify(['nested-grand', 'nested-child', 'nested-root'])
    && nestedInfo.session.bound_engagement === nestedOpened.engagement.id,
  'I-5：sessions.list() header 链支持 root→child→grand 多层嵌套，并继承根会话绑定')
  const nestedShallowExec = { agent: { session: { id: 'nested-grand', header: { id: 'nested-grand' } } } }
  const nestedShallow = await call(nestedTools, 'redteam_session_info', {}, nestedShallowExec)
  ok(nestedShallow.ok === true && nestedShallow.session.root_session === 'nested-root'
    && JSON.stringify(nestedShallow.session.session_chain) === JSON.stringify(['nested-grand', 'nested-child', 'nested-root']),
  'I-5：exec 会话对象没带 parentSession 时仍以 sessions.list() 的 header 链为准')

  const fallbackStore = new RedteamStore(join(root, 'fallback'))
  const fallbackRegistry = new Map()
  const mkSession = (id, parent) => ({
    id,
    header: parent === undefined ? { id } : { id, parentSession: parent },
    store: { get: (sid) => fallbackRegistry.get(sid) },
  })
  const fbRoot = mkSession('fb-root')
  const fbChild = mkSession('fb-child', 'fb-root')
  const fbGrand = mkSession('fb-grand', 'fb-child')
  for (const s of [fbRoot, fbChild, fbGrand]) fallbackRegistry.set(s.id, s)
  const fallbackTools = makeTools('all', fallbackStore, { sessions: [], noSessions: true }).tools
  const fbOpened = await call(fallbackTools, 'redteam_engagement_open', { target: '兜底回归' }, { agent: { session: fbRoot } })
  const fbInfo = await call(fallbackTools, 'redteam_session_info', {}, { agent: { session: fbGrand } })
  ok(fbInfo.ok === true && fbInfo.session.root_session === 'fb-root'
    && fbInfo.session.session_chain.includes('fb-root')
    && fbInfo.session.bound_engagement === fbOpened.engagement.id,
  'I-5：sessions 注册表不可用时保留 .store 链兜底（多层嵌套仍可上溯）')

  /* ════════════════════════════════════════════════════════════════════
     七、Lead 补充：redteam_sessions 对 auth_status=missing 的隧道给出警告
     ════════════════════════════════════════════════════════════════════ */
  console.log('— redteam_sessions：auth_status=missing 的隧道给明确警告')
  const tunnelStore = new RedteamStore(join(root, 'tunnel'))
  const tunnelId = tunnelStore.openEngagement('隧道认证回归', [], { bindCurrent: false }).id
  const tunnelTools = makeTools('all', tunnelStore).tools
  const tunnelExec = execFor('tunnel-main')

  const loopbackTunnel = await call(tunnelTools, 'redteam_tunnel_add', {
    engagement: tunnelId, kind: 'socks5', listen: '127.0.0.1:1080', entry_kind: 'self-only',
  }, tunnelExec)
  ok(loopbackTunnel.ok === true && loopbackTunnel.auth_status === 'not-needed',
    'sessions 场景：先建回环隧道（auth_status=not-needed）')
  const sessionsBefore = await call(tunnelTools, 'redteam_sessions', { engagement: tunnelId }, tunnelExec)
  ok(/不算突破/.test(sessionsBefore.hint || '') && !/缺认证/.test(sessionsBefore.hint || '')
    && sessionsBefore.warning === undefined,
  'sessions hint：没有缺认证隧道时不误报')

  const movedTunnel = await call(tunnelTools, 'redteam_tunnel_update', {
    engagement: tunnelId, id: loopbackTunnel.id, listen: '0.0.0.0:1080', status: 'down',
  }, tunnelExec)
  ok(movedTunnel.ok === true, 'sessions 场景：把隧道改为非回环（置 down）以制造 auth_status=missing')
  const sessionsAfter = await call(tunnelTools, 'redteam_sessions', { engagement: tunnelId }, tunnelExec)
  const missingRow = (sessionsAfter.tunnels || []).find((t) => t.id === loopbackTunnel.id)
  ok(missingRow !== undefined && missingRow.auth_status === 'missing',
    'sessions：隧道行如实返回 auth_status=missing')
  ok(/缺认证/.test(sessionsAfter.hint || '') && /auth_status=missing/.test(sessionsAfter.hint || '')
    && String(sessionsAfter.hint || '').includes(String(loopbackTunnel.id)),
  'sessions hint：对 auth_status=missing 的隧道给出明确警告（含隧道 id）')
  ok(typeof sessionsAfter.warning === 'string' && /缺认证/.test(sessionsAfter.warning),
    'sessions warning：缺认证隧道同时给出 warning 字段')

  /* ════════════════════════════════════════════════════════════════════
     八、PROFILE_EXCLUDES 导出（Lead 预置，保持导出给测试/工具侧共享）
     ════════════════════════════════════════════════════════════════════ */
  console.log('— PROFILE_EXCLUDES 导出')
  ok(PROFILE_EXCLUDES !== undefined && typeof PROFILE_EXCLUDES === 'object'
    && PROFILE_EXCLUDES.recon instanceof Set && PROFILE_EXCLUDES.exploit instanceof Set,
  'PROFILE_EXCLUDES 保持导出（供测试/工具侧共享裁剪表）')
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n通过 ${pass}/${pass + fail}`)
if (fail > 0) process.exit(1)
