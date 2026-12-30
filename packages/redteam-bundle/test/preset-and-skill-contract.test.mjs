/**
 * 预设 / 随包文案 / 技能 的契约回归（零依赖，只读仓库源码，不依赖构建产物）
 *
 * 跑法：node packages/redteam-bundle/test/preset-and-skill-contract.test.mjs
 *
 * 锁住本轮审计里几处“文案与实现/工具裁剪不一致”：
 *   ① 主流程必须有 `internal-recon` 步骤（PR-02）；
 *   ② 派执行角色必须明确禁止 `subagent_fork`（PR-09）；
 *   ③ 两个不随包技能只做条件引用（PR-10）；
 *   ④ worker 共享人设不能引用任一 profile 裁掉的工具（M-6 的 preset 侧）；
 *   ⑤ supply-chain 不再引用已删除的 `redteam_chain_add`（PR-04）；
 *   ⑥ 包 README 的 profile 工具数、报告口径与实现一致（PR-05）。
 */
import { register } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

register(new URL(
  'data:text/javascript,export function resolve(s,c,n){if(s==="@deepseek-ai/dsh-tools")return{shortCircuit:true,url:"data:text/javascript,export const defineTool=(t)=>t"};return n(s,c)}',
), import.meta.url)

const { apply } = await import('../../redteam-tools/lib/index.js')

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..')
const read = (rel) => readFileSync(join(repo, rel), 'utf8')

let pass = 0
let fail = 0
const ok = (cond, msg) => { if (cond) { pass += 1; console.log(`  ✓ ${msg}`) } else { fail += 1; console.log(`  ✗ ${msg}`) } }

const agent = read('preset/agent.cordis.yml')
const worker = read('preset/worker.cordis.yml')
const supplyChain = read('skills/supply-chain.md')
const opsec = read('skills/opsec-hygiene.md')
const fscanIntranet = read('skills/fscan-intranet.md')
const gogoIntranet = read('skills/gogo-intranet.md')
const lateralMovement = read('skills/lateral-movement.md')
const oobVerify = read('skills/oob-verify.md')
const readme = read('packages/redteam-bundle/README.md')

console.log('— 主会话流程包含 internal-recon（PR-02）')
ok(agent.includes('⑤ 内网信息收集（`internal-recon`'), '主流程第 ⑤ 步是 internal-recon 内网信息收集')
ok(agent.includes('⑥ 内网渗透（`internal`'), '主流程第 ⑥ 步是 internal 内网渗透（消费 internal-recon 地图）')
ok(agent.includes('`internal-recon`→`redteam-worker-internal-recon`'), '派活映射里包含 internal-recon 的专属预设')

console.log('— 派执行角色禁止 subagent_fork（PR-09）')
ok(agent.includes('派执行角色只用 `subagent` + `agent_preset`，不要用 `subagent_fork`'),
  '主提示词明确禁止用 subagent_fork 派执行角色')
ok(agent.includes('fork 不选择预设、会继承主预设') && agent.includes('角色裁剪与叶子约束都不生效'),
  '主提示词解释了原因：fork 会继承主预设、绕过角色裁剪')
ok(/tool-subagent-fork/.test(agent) && /不选择 agentPreset/.test(agent),
  '保留 fork 行但注释写明它不选预设（若停用应同步移除本测试）')

console.log('— 不随包技能只做条件引用（PR-10）')
ok(agent.includes('rea-reverse-engineering') && agent.includes('不随 npm 包分发') && agent.includes('<available_skills>` 里有 `rea-reverse-engineering` 就加载'),
  '主预设对 rea-reverse-engineering 是条件引用')
ok(worker.includes('rea-reverse-engineering') && worker.includes('可选技能，不随 npm 包分发'),
  'worker 预设对 rea-reverse-engineering 是条件引用')
ok(opsec.includes('cn-proxy-pool') && opsec.includes('已安装可选的 `egress-ip-rotate`'),
  'opsec-hygiene 对 egress-ip-rotate 是条件引用（默认 cn-proxy-pool）')

console.log('— worker 共享人设不引用任何 profile 裁掉的工具（M-6）')
{
  const profiles = ['recon', 'assess', 'vuln-scan', 'exploit', 'internal-recon', 'internal']
  const visible = profiles.map((profile) => {
    const set = new Set()
    apply({ redteam: {}, tools: { register: (t) => set.add(t.name) } }, { profile })
    return set
  })
  const shared = new Set([...visible[0]].filter((name) => visible.every((set) => set.has(name))))
  const named = [...new Set((worker.match(/redteam_[a-z0-9_]+/g) || []).filter((n) => !n.endsWith('_')))]
  const bad = named.filter((n) => !shared.has(n)).sort()
  ok(bad.length === 0,
    'worker 人设引用的工具都在六个 profile 共同可见集合内' + (bad.length > 0 ? '（越界：' + bad.join(', ') + '）' : '（' + named.length + ' 个）'))
  ok(named.length > 0 && named.includes('redteam_batch') && named.includes('redteam_cleanup'),
    'worker 人设仍保留批量落库/清理等共享工具说明')
}

console.log('— supply-chain 不再引用 redteam_chain_add（PR-04）')
ok(!supplyChain.includes('redteam_chain_add'), 'skills/supply-chain.md 不含已删除的 redteam_chain_add')
ok(supplyChain.includes('redteam_score_hit') && supplyChain.includes('`command`/`result`'),
  '动作记录改为写进 redteam_score_hit 的 command/result')

console.log('— 技能示例与工具必填字段对齐（L-5）')
ok(fscanIntranet.includes('secret_value') && fscanIntranet.includes('evidence:'),
  'fscan-intranet 的凭据/漏洞示例都带必填 secret_value / evidence')
ok(gogoIntranet.includes('title, severity, evidence') && !gogoIntranet.includes('name, severity, evidence_ref'),
  'gogo-intranet 的漏洞示例改用 title + evidence（不再用 name/evidence_ref）')
ok(lateralMovement.includes('secret_value') && !lateralMovement.includes('只把**路径**写进'),
  'lateral-movement 的哈希/私钥落库说明包含必填 secret_value（不再只写 secret_ref）')
ok(oobVerify.includes('`evidence` 必填') && !oobVerify.includes('OOB 记录作为 `evidence_ref`'),
  'oob-verify 把 OOB 记录并入 evidence（redteam_vuln_add 没有 evidence_ref 字段）')

console.log('— README 计数与报告口径（PR-05）')
ok(readme.includes('recon 38 / assess 40 / vuln-scan 49 / exploit 55 / internal-recon 40 / internal 56'),
  'README 的 profile 工具数是 38/40/49/55/40/56')
ok(!/vuln-scan 47|exploit 53|internal-recon 38|internal 54/.test(readme), 'README 不再残留旧 profile 计数')
ok(readme.includes('三段式红队得分报告') && !readme.includes('四段式红队得分报告'),
  'README 使用「三段式红队得分报告」')
ok(readme.includes('已知限制') && readme.includes('agentPresets/read') && readme.includes('pluginInventory/list'),
  'README 写明隐藏 worker 的已知限制（read/pluginInventory 仍可达）')

console.log(`\n通过 ${pass}/${pass + fail}`)
process.exit(fail === 0 ? 0 : 1)
