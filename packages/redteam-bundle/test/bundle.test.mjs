/**
 * 市场包 `dsh-redteam-mode` 的打包自检（零依赖）
 *
 * 跑法：node packages/redteam-bundle/test/bundle.test.mjs
 *
 * 这个包是**要发布到 npm、被陌生人装进自己 harness** 的，所以除了功能，
 * 还要盯住三类最容易翻车的地方：
 *   ① 生成物漂移：lib/ 是从三个源码包生成的，忘了重新生成就会发旧代码；
 *   ② 打包契约：dsh.bundle.patch / dsh.client / exports 子路径必须齐，
 *      否则装完不挂载、浏览器半侧不加载；
 *   ③ 泄密：技能与预设里不能有本机路径、VPS 地址、API key（要公开的包）。
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

let pass = 0
let fail = 0
const ok = (cond, msg) => { if (cond) { pass += 1; console.log(`  ✓ ${msg}`) } else { fail += 1; console.log(`  ✗ ${msg}`) } }
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

console.log('— 打包契约')
ok(manifest.name === 'dsh-redteam-mode', `包名是 ${manifest.name}`)
ok(manifest.dsh?.bundle?.patch === './cordis.patch.yml',
  'dsh.bundle.patch 是**单文件**（写成数组会让 DSH ≤0.1.6 拿数组去 path.join 直接抛错、整个 harness 起不来）')
ok(!Array.isArray(manifest.dsh?.bundle?.patch), '补丁声明不是数组（只有 DSH ≥0.1.7 才支持数组形式）')
ok(existsSync(join(root, manifest.dsh.bundle.patch)), `补丁文件真的在包里：${manifest.dsh.bundle.patch}`)
ok(manifest.dsh?.client?.platform === 'web', '声明了 dsh.client.platform=web（浏览器半侧才会被加载）')
for (const sub of ['.', './store', './ui', './tools', './client']) {
  ok(typeof manifest.exports?.[sub] === 'string', `exports["${sub}"] 存在`)
}
ok(manifest.dependencies === undefined || Object.keys(manifest.dependencies).length === 0, '零运行时依赖（自包含）')
const pkgSkillFiles = readdirSync(join(root, 'skills')).filter((f) => f.endsWith('.md')).sort()
const npmSkillFiles = (manifest.files ?? []).filter((f) => f.startsWith('skills/')).map((f) => f.slice('skills/'.length)).sort()
const riskySkillFiles = ['ad-attack.md', 'ai-agent-attack.md', 'api-data-exfil.md', 'c2-infra.md', 'cloud-k8s.md', 'mobile-code-recon.md', 'network-device.md', 'oob-verify.md', 'opsec-hygiene.md', 'supply-chain.md', 'chisel-tunnel.md', 'credential-attack.md', 'frp-tunnel.md', 'lateral-movement.md', 'shell-handler.md', 'suo5-tunnel.md', 'unauth-exploit.md', 'vps-reverse-shell.md', 'webshell-toolkit.md']
ok((manifest.files ?? []).includes('cordis.patch.yml') && (manifest.files ?? []).includes('presets'), 'files 覆盖补丁/预设')
ok(!(manifest.files ?? []).includes('skills') && npmSkillFiles.length === 41, 'npm 包显式列出全部 41 个技能（不用 skills 通配，排除本地自有技能）')
ok(npmSkillFiles.every((f) => pkgSkillFiles.includes(f)), 'npm 技能清单里的文件都在包内')
ok(!npmSkillFiles.includes('egress-ip-rotate.md'), '本地自有技能 egress-ip-rotate 不随包')
ok(!npmSkillFiles.includes('rea-reverse-engineering.md'), '本地 REA 技能不随包（由 $DSH_HOME/skills 提供）')
ok(riskySkillFiles.every((f) => npmSkillFiles.includes(f)), '专项/操作类技能全部随 npm 包分发')

console.log('— 补丁层')
const patchFileText = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
/* cordis.patch.yml 分两段：标记之前是**手写**的迁移补丁与三个挂载行，标记之后是
   build.mjs 从 preset/ 生成的 `preset-redteam` 声明行。两组断言必须分开：
   挂载行只允许引用本包子路径，而声明行内部本来就有一堆基座包名与嵌套 id。 */
const DECL_START = '# >>> preset-redteam declaration'
const declAt = patchFileText.indexOf(DECL_START)
ok(declAt > 0, 'cordis.patch.yml 里有生成区起始标记（build.mjs 靠它整段替换生成区）')
const patch = patchFileText.slice(0, declAt)
const decl = patchFileText.slice(declAt)
ok(patch.includes('dsh-redteam-mode/store') && patch.includes('dsh-redteam-mode/ui'), '只挂本包的子路径行（不引用传递依赖）')
ok(patch.includes("dshHomePath('redteam')"), '资产库根目录用 dshHomePath 解析')
/* 挂载行只引用本包子路径（裸兄弟包名在 pnpm 隔离布局下解析不到）；
   只有迁移补丁会提到旧包名，那是用来精确匹配旧行的，不是挂载。 */
const mountNames = [...patch.matchAll(/^\s{4,}-?\s*name:\s*(\S+)\s*$/gm)].map((m) => m[1])
ok(mountNames.length > 0 && mountNames.every((n) => n.startsWith('dsh-redteam-mode')),
  `insert 的挂载行只用本包子路径：${mountNames.join(', ')}`)

/* ── 行 id 撞车回归（v0.7.0 真实事故）──────────────────────────────────────
   loader 的 `- insert:` 是**追加**语义：不按 id 去重。预发布期用开发版装过的
   机器，profile 补丁里已经有 id=redteam-store / redteam-ui 的行，再 insert 同名
   行 → boot 直接失败 "duplicate loader entry id"。所以：
     · insert 的 id 必须带前缀，与旧行不可能撞车；
     · 两条 (id + name) 补丁负责把旧行 disabled 掉（匹配不到只 warn，无副作用）。 */
const insertedIds = []
{
  let inInsert = false
  for (const line of patch.split('\n')) {
    if (/^\s*-?\s*insert:\s*$/.test(line)) { inInsert = true; continue }
    if (/^\s*-\s/.test(line) && !/^\s{4,}/.test(line)) {
      if (/^\s*-\s+id:/.test(line)) inInsert = false
    }
    const m = /^\s{4,}-\s+id:\s*(\S+)\s*$/.exec(line)
    if (inInsert && m) insertedIds.push(m[1])
  }
}
ok(insertedIds.length >= 3, `解析出 ${insertedIds.length} 个 insert 行 id：${insertedIds.join(', ')}`)
const LEGACY_IDS = ['redteam-store', 'redteam-ui']
ok(insertedIds.every((id) => !LEGACY_IDS.includes(id)),
  'insert 的行 id 不与预发布期旧 id 撞车（否则老机器 boot 失败）')
ok(insertedIds.every((id) => id.startsWith('redteam-mode')), 'insert 的行 id 统一带 redteam-mode 前缀')
for (const legacy of LEGACY_IDS) {
  const re = new RegExp(`^- id: ${legacy}\\n  name: dsh-${legacy}\\n  disabled: true`, 'm')
  ok(re.test(patch), `带 (id+name) 的迁移补丁会关掉旧行 ${legacy}（匹配不到只 warn）`)
}
/* 迁移补丁必须同时给出 name：loader 只在 id 与 name 都匹配时才应用，否则会误改同 id 的别的行 */
ok(/^- id: redteam-store\n  name: dsh-redteam-store/m.test(patch) && /^- id: redteam-ui\n  name: dsh-redteam-ui/m.test(patch),
  '两条迁移补丁都带 name（精确匹配，不会误伤同 id 的其它行）')

/* ── 模式列表入口：DSH 0.1.7-alpha.1 起 agent preset 只认声明行 ──────────────
   旧版会扫 `$DSH_HOME/.agent-presets/<id>/`（那个包叫 dsh-agent-presets，止于
   0.1.6-alpha.2）；新版注册表（dsh-agent-preset-registry，0.1.7-alpha.1 起）既不扫
   目录、也不接受预设路径（随包技能 editing-cordis-compositions 的「Migrate a legacy
   preset」一节写明 "Nothing reads that directory any more"）。2026-09-29 实测：
   DSH 升到 0.1.7-rc.2 后「红队模式」从新会话模式列表消失，插件其余部分都正常。
   声明行由 build.mjs 从 preset/ 生成到 cordis.patch.yml 的生成区。 */
console.log('— 预设声明行（新会话模式列表的唯一入口）')
ok(/^\s*- id: preset-redteam$/m.test(decl), '声明行 loader id = preset-redteam')
ok(/^\s*name: '@deepseek-ai\/dsh-agent-preset'$/m.test(decl), '挂的是 @deepseek-ai/dsh-agent-preset')
ok(/^\s*id: redteam$/m.test(decl), '预设 id = redteam（会话日志与恢复按它查）')
ok(/^\s*name: "红队模式"$/m.test(decl), '显示名 = 红队模式（与 preset/preset.yml 同源）')
ok(/^\s*order: \d+$/m.test(decl), '给了 order（模式列表里的位置）')
ok(/^\s*- id: preset-redteam-worker$/m.test(decl), '执行角色声明行 loader id = preset-redteam-worker')
ok(/^\s*id: redteam-worker$/m.test(decl), '执行角色预设 id = redteam-worker')
ok(/^\s*name: "红队执行角色"$/m.test(decl), '执行角色显示名（与 preset/worker.preset.yml 同源）')
ok(/^\s*order: 90$/m.test(decl), '执行角色排在模式列表末尾')
ok(!decl.includes('{{REDTEAM_SKILLS_DIR}}'), '声明行里没有未替换的占位符（留着会让整个预设激活失败）')
ok(!decl.includes('{{cwd}}'), '声明行里没有当前 DSH 不支持的 {{cwd}} 变量（会把红队模式直接卡成“处理失败”）')
ok((decl.match(/sampleOverCapGlobResults: false/g) || []).length >= 8,
  '主预设 + 执行角色 + 6 个角色变体都带 tool-fs-search 的必填 sampleOverCapGlobResults（缺了会 mount 失败）')
ok(/redteamMode/.test(decl) && /skills/.test(decl), '技能目录运行时解析（redteamMode 服务，包搬到哪都对）')
ok(/dshHomePath\('skills'\)/.test(decl), '技能根顺序：$DSH_HOME/skills 排在包内目录前面')
ok(!/@deepseek-ai\/dsh-(workflow-ptc|workflow-worker-thread|tool-workflow|tool-ralph)\b/.test(decl)
  && !/workflowEngine/.test(decl),
  '不再声明 DSH 0.4 已移除的 workflow/ralph 包与 workflowEngine 隔离')
ok(!/modelSelectionSettings:|backgroundMode:/.test(decl),
  '不再使用 DSH 0.4 已忽略的 modelSelectionSettings / backgroundMode 配置键')
ok(/modelSelection: true/.test(decl) && /modelDiscovery: true/.test(decl),
  '主预设恢复子智能体模型选择/发现能力（DSH 0.4 配置键）')
ok(/interrupt: false/.test(decl), '主预设关闭 interrupt_agent（与 DSH 0.4 官方预设一致）')
const declRows = [...decl.matchAll(/^ {10}- id: (\S+)$/gm)].map((m) => m[1])
ok(declRows.length >= 25, `带上了两份预设的完整插件列表（${declRows.length} 个顶层预设行）`)
for (const wanted of ['persona', 'redteam-tools', 'skill-filesystem', 'delegation', 'tool-web', 'present']) {
  ok(declRows.includes(wanted), `关键顶层行在：${wanted}`)
}
/* 委派行嵌在 `delegation` 组里（缩进更深），单独确认没有被平铺/丢掉 */
ok(/^\s+- id: tool-subagent$/m.test(decl) && /maxDepth: 1/.test(decl),
  '组内的 tool-subagent 行与其 maxDepth=1 硬约束随声明行一起带过来')
ok(/agentPreset: redteam-worker/.test(decl), 'tool-subagent 用 agentPreset 指向执行角色预设')
/* 只看**主预设声明**自己的 allowedAgentPresets 块。此前在整段生成区里搜
   `redteam-worker-internal-recon`，命中的是后面角色预设的声明行，漏掉了主预设
   白名单少了 internal-recon（模型因此选不到这个角色预设）。 */
const mainDecl = (() => {
  const at = decl.indexOf('- id: preset-redteam\n')
  const next = decl.indexOf('- id: preset-redteam-worker\n')
  return at >= 0 && next > at ? decl.slice(at, next) : ''
})()
const allowedBlock = /allowedAgentPresets:\s*\n([\s\S]*?)\n\s*maxDepth:/.exec(mainDecl)
const allowedIds = allowedBlock === null ? [] : [...allowedBlock[1].matchAll(/-\s+(\S+)/g)].map((m) => m[1])
const expectedAllowed = [
  'redteam-worker',
  'redteam-worker-recon',
  'redteam-worker-assess',
  'redteam-worker-vuln-scan',
  'redteam-worker-exploit',
  'redteam-worker-internal-recon',
  'redteam-worker-internal',
]
ok(allowedBlock !== null && expectedAllowed.every((id) => allowedIds.includes(id)),
  '主预设的 allowedAgentPresets 明确包含通用 worker + 6 个角色预设（含 internal-recon）')
ok(mainDecl.includes('`internal-recon`→`redteam-worker-internal-recon`'),
  '主预设的角色映射写明了 internal-recon 对应的专属执行预设')
for (const r of ['recon','assess','vuln-scan','exploit','internal-recon','internal']) {
  ok(decl.includes('- id: preset-redteam-worker-' + r) && new RegExp('profile: ' + r).test(decl),
    '角色预设声明存在并带 profile=' + r)
  ok(existsSync(join(root, 'presets/redteam/worker-' + r + '.cordis.yml')),
    '角色预设文件随包：worker-' + r + '.cordis.yml')
}

/* 执行角色预设（redteam-worker）必须真的没有委派工具：它是子智能体"连看都看不到"的
   唯一保证。DSH 0.2.1 删除了 toolFilter，这一条取代了旧的 toolFilter.deny 断言。 */
const workerDeclAt = decl.indexOf('- id: preset-redteam-worker')
ok(workerDeclAt > 0, '找得到 preset-redteam-worker 声明行')
const workerDecl = workerDeclAt > 0 ? decl.slice(workerDeclAt) : ''
ok(workerDeclAt > 0 && !/name: '@deepseek-ai\/dsh-tool-subagent'/.test(workerDecl),
  '执行角色预设不挂任何 dsh-tool-subagent 行（subagent / fork / codex / claude-code 都没有）')
ok(workerDeclAt > 0 && !/name: '@deepseek-ai\/dsh-tool-workflow'/.test(workerDecl)
  && !/name: '@deepseek-ai\/dsh-tool-ralph'/.test(workerDecl),
  '执行角色预设不挂 workflow / ralph')
ok(workerDeclAt > 0 && /includeDefaultRoots: false/.test(workerDecl) && /dshHomePath\('skills'\)/.test(workerDecl),
  '执行角色预设的技能根与主预设同源（$DSH_HOME/skills + 包内 skills）')
ok(!/^\s+toolFilter:/m.test(decl), '声明行里没有 toolFilter 配置键（0.2.1 的 apply() 会直接抛错）')

console.log('— 预设')
const preset = readFileSync(join(root, 'presets/redteam/agent.cordis.yml'), 'utf8')
ok(preset.includes('name: dsh-redteam-mode/tools'), '工具行指向本包子路径')
ok(preset.includes('{{REDTEAM_SKILLS_DIR}}'), '技能目录是待替换占位符')
ok(/includeDefaultRoots: false/.test(preset), '关掉默认技能根（否则会把 .agents/skills 等几百个技能一起吞进来）')
ok(/dshHomePath\('skills'\)/.test(preset), '额外只放行 $DSH_HOME/skills')
ok(/红队（RedTeam）作战\*\*指挥\*\*智能体/.test(preset), '人设正文在')
/* v0.9.0 人设重写：必须把"主会话只指挥不动手 + 预检 + 并发上限 + 会话隔离"写进预设 */
ok(/redteam_preflight/.test(preset), '人设要求开工前跑 redteam_preflight（技能与资源预检）')
ok(/redteam_agent_slot/.test(preset), '人设写明并发闸门 redteam_agent_slot（数量由用户配置）')
ok(/数量由用户配置|当前\*\*名额/.test(preset) && /默认 3/.test(preset), '人设写明并发数量可配置、默认 3')
ok(/会话隔离/.test(preset), '人设写明会话隔离（多会话不串写靶标）')
ok(/不动手/.test(preset) && /不扫描、不爆破、不利用/.test(preset), '人设写明主会话只计划/汇总、不参与动手')
ok(/assess/.test(preset) && /资产梳理/.test(preset), '人设写明七个角色（含资产梳理与内网信息收集）')
ok(/gogo-intranet/.test(preset) && /fscan-intranet/.test(preset),
  '人设写明内网信息收集要用 gogo/fscan 技能（不要把 nmap 那套带进内网）')
ok(!preset.includes('/home/'), '预设里没有本机绝对路径')
ok(!/^\s+toolFilter:/m.test(preset), '主预设不再写 toolFilter（0.2.1 的 apply() 会直接抛错）')
ok(/agentPreset: redteam-worker/.test(preset), '主预设用 agentPreset 把子会话交给 redteam-worker')

/* 执行角色的源码预设：只挂执行侧工具，委派工具一个都没有。 */
const workerSource = readFileSync(join(root, '..', '..', 'preset', 'worker.cordis.yml'), 'utf8')
ok(/红队（RedTeam）作战的\*\*执行角色\*\*智能体/.test(workerSource), '执行角色人设在')
ok(/角色系统提示词/.test(workerSource) && /严格按那段角色职责执行/.test(workerSource), '执行角色人设要求按 redteam_role_prompt 的职责执行')
ok(/叶子节点/.test(workerSource), '执行角色人设写明自己是叶子节点')
ok(/技能路由/.test(workerSource) && /外部工具\/技能/.test(workerSource), '执行角色人设有技能路由与外部能力入口')
ok(/curl \| bash/.test(workerSource), '执行角色人设禁止无法审阅的 curl|bash 安装')
ok(/作战优先级/.test(workerSource) && /P0/.test(workerSource) && /三要素/.test(workerSource), '执行角色人设写入 P0 进内网 / P1 三要素优先级')
ok(/资产准入/.test(workerSource) && /T0/.test(workerSource) && /T2/.test(workerSource) && /穷尽/.test(workerSource), '执行角色人设写入资产准入与防打偏')
for (const wanted of ['persona', 'redteam-tools', 'skill-filesystem', 'tool-skill', 'tool-bash', 'tool-fs', 'tool-web']) {
  ok(new RegExp('^- id: ' + wanted + '$', 'm').test(workerSource), `执行角色预设包含：${wanted}`)
}
ok(!/^- id: delegation$/m.test(workerSource), '执行角色预设没有 delegation 组')
ok(!/^- id: tool-subagent$/m.test(workerSource), '执行角色预设没有 subagent 工具行')
ok(!/name: '@deepseek-ai\/dsh-tool-subagent'/.test(workerSource), '执行角色预设不引用 dsh-tool-subagent')
ok(!/name: '@deepseek-ai\/dsh-tool-workflow'/.test(workerSource) && !/name: '@deepseek-ai\/dsh-tool-ralph'/.test(workerSource),
  '执行角色预设不引用 workflow / ralph')
ok(!workerSource.includes('{{REDTEAM_SKILLS_DIR}}'), '执行角色源预设不含落地占位符（由 build 注入）')
ok(!/^\s+customSkillDirs:/m.test(workerSource), '执行角色源预设不含技能目录配置（由 build 注入）')
ok(!workerSource.includes('/home/'), '执行角色预设里没有本机绝对路径')

console.log('— 子智能体委派的硬约束（agentPreset / maxDepth）')
{
  /* DSH 0.2.1 起 tool-subagent 移除了 persona / toolFilter（写在配置里 apply() 直接抛错）。
     现在子会话的人设与工具集由独立的 redteam-worker 预设提供；maxDepth: 1 仍作二道保险。 */
  const subagentRow = /- id: tool-subagent\n([\s\S]*?)(?=\n    - id: )/.exec(preset)
  ok(subagentRow !== null, '找得到 tool-subagent 行')
  if (subagentRow !== null) {
    const row = subagentRow[1]
    const depth = /maxDepth: (\d+)/.exec(row)
    ok(depth !== null && Number(depth[1]) === 1, 'maxDepth = 1（子智能体不得再往下派发）')
    ok(/agentPreset: redteam-worker/.test(row), '子会话选用 redteam-worker 预设（人设 + 执行侧工具集）')
    ok(!/^\s+toolFilter:/m.test(row), '不再写 toolFilter（0.2.1 会直接抛错）')
    ok(!/^\s+persona:/m.test(row), '不再写 persona（0.2.1 会直接抛错）')
  }
}


console.log('— 浏览器半侧的注册 id')
{
  /* 前端加载器按**包名**认领模块：bundle URL 是 dsh-redteam-mode/client.js，
     它就找 __ModuleLoader__.load({ id: 'dsh-redteam-mode' })。
     生成时若原样拷 UI 包那份（id: 'dsh-redteam-ui'），浏览器会报
     "loaded without registering ... via __ModuleLoader__.load"。 */
  const client = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
  const m = /__ModuleLoader__\.load\(\{\s*id:\s*'([^']+)'/.exec(client)
  ok(m !== null, 'client.js 里有 __ModuleLoader__.load({ id })')
  ok(m !== null && m[1] === manifest.name, `注册 id 等于包名（${m ? m[1] : '?'} vs ${manifest.name}）`)
  /* v0.9.0 面板新增能力：版本/自动更新、资产发现时间、知识库归类、报告链路、智能体页签。
     这些是"用户看得见"的交付面，缺一个都算发版漏了。 */
  ok(/updateCheck/.test(client) && /updateApply/.test(client), 'client.js 带版本检查与一键更新')
  ok(/VersionBar/.test(client) && /有新版本/.test(client), 'client.js 有版本显示与"有新版本"按钮')
  ok(/'agents', '智能体'/.test(client), 'client.js 有「智能体」页签')
  ok(/agentsStatus/.test(client), 'client.js 读并发占用（agentsStatus）')
  ok(/发现时间/.test(client) && /discoveryTimeline/.test(client), 'client.js 有资产「发现时间」视图')
  ok(/POC_CAT_NAME/.test(client) && /按归类分组/.test(client), 'client.js 知识库按归类分组')
  ok(/复现步骤/.test(client) && /复现材料/.test(client), 'client.js 报告展示「复现步骤」与「复现材料」')
  /* 证据截图：面板展开得分点要看图、报告里也要贴图 —— 两处都必须接上，缺一个都算半成品 */
  ok(/ShotStrip/.test(client) && /ShotImage/.test(client), 'client.js 有证据截图组件（得分点 + 报告共用）')
  ok(/'shotData'/.test(client) && /rt-shot-zoom/.test(client), 'client.js 走 shotData 取图并支持点击放大')
  ok(/\.rt-shot-row/.test(client) && /\.rt-shot-zoom\{/.test(client), '样式已内联进 client.js（缩略图条 + 全屏放大）')
  ok(!/没有关联的攻击步骤|说不清这一步/.test(client), 'client.js 不出现致歉式/内部口径文案')
}

/* 仓库源预设里**不允许**出现占位符：占位符是给"打包后落地"用的，
   混进源码会让 build.mjs 的"找不到 skill-filesystem 行"检查直接失败。
   （打包后的预设必须有占位符，这条在下面的"预设置换"检查里。） */
{
  const srcPreset = readFileSync(join(root, '..', '..', 'preset', 'agent.cordis.yml'), 'utf8')
  ok(!srcPreset.includes('{{REDTEAM_SKILLS_DIR}}'), '仓库源预设不含落地占位符（占位符只属于打包产物）')
  ok(!/customSkillDirs/.test(srcPreset), '仓库源预设不含 skill-filesystem 的技能目录配置（由 build 注入）')
}

console.log('— 技能随包分发（发行契约：只带侦察/检测向技能）')
const skills = readdirSync(join(root, 'skills')).filter((f) => f.endsWith('.md'))
const repoSkills = readdirSync(join(root, '..', '..', 'skills')).filter((f) => f.endsWith('.md'))
const { OMITTED_SKILLS: omitted } = await import('../tools/distribution.mjs')
/* 本机可能额外放了私有技能（由 OMITTED_SKILLS 排除）；公开仓库只跟踪随包技能，
   所以只统计仓库里确实存在的排除项，干净克隆上也能通过。 */
const presentOmitted = omitted.filter((f) => repoSkills.includes(f))
const shippedCount = repoSkills.length - presentOmitted.length
ok(skills.length === shippedCount, `打包技能 ${skills.length} 个（仓库 ${repoSkills.length} 个，本机排除 ${presentOmitted.length} 个）`)
for (const f of omitted) {
  ok(!skills.includes(f), `不随包分发的本机自有技能：${f}`)
}
const badSkill = skills.find((f) => {
  const text = readFileSync(join(root, 'skills', f), 'utf8')
  return !/^---\n[\s\S]*?name:\s*\S+/m.test(text) || !/description:/.test(text)
})
ok(badSkill === undefined, '每个技能都有 front-matter（name + description）')
const uncategorized = skills.filter((f) => {
  const text = readFileSync(join(root, 'skills', f), 'utf8')
  const fm = /^---\n([\s\S]*?)\n---/.exec(text)
  if (fm === null) return true
  const cat = /^category: (.+)$/m.exec(fm[1])
  const tags = /^tags: \[(.+)\]$/m.exec(fm[1])
  const desc = /^description: (.+)$/m.exec(fm[1])
  return cat === null || tags === null || desc === null || !desc[1].startsWith('【' + cat[1].trim() + '】')
})
ok(uncategorized.length === 0, '每个随包技能都有 category/tags/【分类】描述前缀：' + (uncategorized.join(', ') || '全部通过'))

console.log('— 公开包不能夹带敏感信息')
/* 检查"打出来的包有没有夹带本机敏感值"。检查对象是包内文件（lib/ presets/ skills/
   cordis.patch.yml）；test/ 自己不在 npm 包里（见 package.json 的 files）。

   ⚠️ **真实值绝不能写进这个文件**（仓库是公开的），"拆成几段再拼"也不算安全 ——
   片段在同一个文件里，拼起来就是完整值。敏感值一律从环境变量读，没配就跳过并说明；
   本机路径由 homedir() 推导，不必写死用户名。

   想在本机跑全量检查：
     REDTEAM_TEST_FOFA_KEY=… REDTEAM_TEST_VPS_IP=… REDTEAM_TEST_HOSTNAME=… node test/bundle.test.mjs */
const SENSITIVE = [
  ['FOFA key', 'REDTEAM_TEST_FOFA_KEY', process.env.REDTEAM_TEST_FOFA_KEY],
  ['VPS IP', 'REDTEAM_TEST_VPS_IP', process.env.REDTEAM_TEST_VPS_IP],
  ['主机名', 'REDTEAM_TEST_HOSTNAME', process.env.REDTEAM_TEST_HOSTNAME],
  ['本机用户名路径', '(homedir())', join(homedir(), '')],
]
for (const [label, source, needle] of SENSITIVE) {
  if (typeof needle !== 'string' || needle.length < 5) {
    console.log(`  · ${label}：跳过（未提供 ${source}；仓库里不留真实值）`)
    continue
  }
  const hits = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) { if (entry.name !== 'node_modules' && entry.name !== 'test') walk(full); continue }
      if (!/\.(md|yml|yaml|js|json)$/.test(entry.name)) continue
      if (readFileSync(full, 'utf8').includes(needle)) hits.push(full.slice(root.length + 1))
    }
  }
  walk(root)
  ok(hits.length === 0, `${label} 0 命中${hits.length ? '：' + hits.join(', ') : ''}`)
}

console.log('— 生成物与源码同步')
try {
  execFileSync(process.execPath, [join(root, 'tools', 'build.mjs'), '--check'], { stdio: 'pipe' })
  ok(true, 'lib/ 与三个源码包一致（跑 build.mjs 生成）')
} catch (error) {
  ok(false, 'lib/ 已漂移，需要重新运行 node packages/redteam-bundle/tools/build.mjs\n' + String(error.stdout || ''))
}

console.log('— 首次启动自举（预设落地 + 占位符替换 + 幂等）')
const home = mkdtempSync(join(tmpdir(), 'rt-bundle-'))
const prevHome = process.env.DSH_HOME
try {
  process.env.DSH_HOME = home
  const { installPreset, packagePaths } = await import('../lib/index.js')
  const first = installPreset({ log: () => {} })
  ok(first.action === 'installed', '首次启动安装预设')
  const installed = join(home, '.agent-presets', 'redteam', 'agent.cordis.yml')
  ok(existsSync(installed), '预设落到 $DSH_HOME/.agent-presets/redteam/')
  const text = readFileSync(installed, 'utf8')
  ok(!text.includes('{{REDTEAM_SKILLS_DIR}}'), '占位符已被替换成真实路径')
  ok(text.includes(packagePaths().skills), '替换成的是包内 skills/ 绝对路径')
  /* 用户改过就不该被覆盖 */
  writeFileSync(installed, '# 用户自己改过的预设\n', 'utf8')
  const second = installPreset({ log: () => {} })
  ok(second.action === 'kept' && readFileSync(installed, 'utf8').includes('用户自己改过'), '已存在时不覆盖用户预设')
  const forced = installPreset({ force: true, log: () => {} })
  ok(forced.action === 'installed' && !readFileSync(installed, 'utf8').includes('用户自己改过'), 'REDTEAM_PRESET_REFRESH=1 时强制覆盖')

  /* ── 发行契约：npm 包不含环境安装脚本，也不提供安装链接/教程 ───────────── */
  const { isScriptShipped } = await import('../tools/distribution.mjs')
  ok(!existsSync(join(root, 'scripts', 'redteam-setup.sh')), 'npm 包内不含 redteam-setup.sh（发行契约）')
  ok(isScriptShipped('redteam-setup.sh') === false, '发行契约把 redteam-setup.sh 标为"不随包"')

  /* ── 坏预设自愈（v0.9.0 真实事故回归）────────────────────────────────────
     事故：部署时把**打包模板**直接 cp 进用户预设目录，占位符没被替换 → YAML 把它解析成
     对象 → skill-filesystem 配置校验失败 → 整个预设挂载失败 → 建不了会话、发不出消息
     （界面能进，但一发消息就报 agent-preset/invalid，客户端不断重试把 CPU 打满）。
     现在 installPreset 会在已存在时自愈，所以误拷模板的机器下次启动就能恢复。 */
  writeFileSync(installed, "- id: skill-filesystem\n  config:\n    customSkillDirs:\n      - {{REDTEAM_SKILLS_DIR}}\n      - !!js dshHomePath('skills')\n", 'utf8')
  const healed = installPreset({ log: () => {} })
  const healedText = readFileSync(installed, 'utf8')
  ok(healed.action === 'repaired' && healed.repaired === 'placeholder', '占位符残留的预设被判为需要自愈（不再"保留不动"）')
  ok(!healedText.includes('{{REDTEAM_SKILLS_DIR}}') && healedText.includes(packagePaths().skills), '自愈后占位符替换成包内真实路径')
  ok(healedText.includes("!!js dshHomePath('skills')"), '自愈只改技能目录那一行，其它内容保留')
  /* 包换过位置：旧的绝对路径指向不存在的目录 → 技能静默消失，同样要自愈 */
  writeFileSync(installed, "- id: skill-filesystem\n  config:\n    customSkillDirs:\n      - /old/npx/hash/node_modules/dsh-redteam-mode/skills\n      - !!js dshHomePath('skills')\n", 'utf8')
  const healed2 = installPreset({ log: () => {} })
  ok(healed2.action === 'repaired' && healed2.repaired === 'stale-path', '失效的旧包路径被判为需要自愈')
  ok(readFileSync(installed, 'utf8').includes('- ' + packagePaths().skills), '失效路径被换成当前包内路径')
  /* 正常的用户预设（含自写内容）不许被动 */
  writeFileSync(installed, "- id: persona\n  config:\n    prefix: |\n      用户自己写的人设\n- id: skill-filesystem\n  config:\n    customSkillDirs:\n      - " + packagePaths().skills + "\n", 'utf8')
  const kept = installPreset({ log: () => {} })
  ok(kept.action === 'kept' && readFileSync(installed, 'utf8').includes('用户自己写的人设'), '正常的用户预设仍然原样保留（不越权改动）')
} catch (error) {
  ok(false, '自举流程抛错：' + (error && error.message))
} finally {
  if (prevHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevHome
  rmSync(home, { recursive: true, force: true })
}

console.log('— 迁移脚本（预发布期遗留行）')
{
  const home = mkdtempSync(join(tmpdir(), 'rt-migrate-'))
  const prev = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = home
    mkdirSync(join(home, 'profiles', 'web'), { recursive: true })
    const patchFile = join(home, 'profiles', 'web', 'cordis.patch.yml')
    const legacy = [
      '# 用户自己的补丁',
      '- insert:',
      '    - id: redteam-store',
      '      name: dsh-redteam-store',
      '      config:',
      "        root: /tmp/x",
      '    - id: redteam-ui',
      '      name: dsh-redteam-ui',
      '',
      '- id: other-plugin',
      '  disabled: true',
      '',
    ].join('\n')
    writeFileSync(patchFile, legacy, 'utf8')
    const out = execFileSync(process.execPath, [join(root, 'lib', 'migrate-legacy-rows.mjs')], { encoding: 'utf8' })
    const text = readFileSync(patchFile, 'utf8')
    ok(!/redteam-store|redteam-ui/.test(text), '遗留的 redteam-store / redteam-ui 行被删除')
    ok(/other-plugin/.test(text) && /用户自己的补丁/.test(text), '其它行与注释原样保留')
    ok(/备份/.test(out), '写回前做了备份')
    /* 只剩遗留行时，必须写回 `[]`，否则 boot 报 "must be a top-level YAML array" */
    writeFileSync(patchFile, '- insert:\n    - id: redteam-store\n      name: dsh-redteam-store\n', 'utf8')
    execFileSync(process.execPath, [join(root, 'lib', 'migrate-legacy-rows.mjs')], { encoding: 'utf8' })
    ok(readFileSync(patchFile, 'utf8').trim() === '[]', '整份被删空时写回 []（合法空补丁）')
    const again = execFileSync(process.execPath, [join(root, 'lib', 'migrate-legacy-rows.mjs')], { encoding: 'utf8' })
    ok(/没有预发布期的遗留行/.test(again), '重复执行是幂等的')

    /* 块里带注释的遗留补丁：删掉 id 行后 `- insert:` 不能留成悬空块
       （只剩注释，YAML 会解析成 {insert: null}，boot 照样出错） */
    const withComments = [
      '# 用户自己的补丁',
      '- insert:',
      '    # 老版本的资产库行',
      '    - id: redteam-store',
      '      name: dsh-redteam-store',
      '    # 老版本的控制台行',
      '    - id: redteam-ui',
      '      name: dsh-redteam-ui',
      '',
      '- id: other-plugin',
      '  disabled: true',
      '',
    ].join('\n')
    writeFileSync(patchFile, withComments, 'utf8')
    execFileSync(process.execPath, [join(root, 'lib', 'migrate-legacy-rows.mjs')], { encoding: 'utf8' })
    const cleaned = readFileSync(patchFile, 'utf8')
    ok(!/insert:/.test(cleaned) && !/redteam-store|redteam-ui/.test(cleaned),
      '块内带注释时不留悬空的 `- insert:`')
    ok(/other-plugin/.test(cleaned), '悬空块清理后其它行仍在')
    /* 旧版脚本留下的悬空块（没有遗留行可删）也要能被自愈 */
    writeFileSync(patchFile, '# 只有注释\n- insert:\n    # 只剩注释了\n\n', 'utf8')
    execFileSync(process.execPath, [join(root, 'lib', 'migrate-legacy-rows.mjs')], { encoding: 'utf8' })
    ok(readFileSync(patchFile, 'utf8').trim() === '[]', '已是悬空块时自愈为 []（无需遗留行）')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(home, { recursive: true, force: true })
  }
}

console.log(`\n通过 ${pass}/${pass + fail}`)
process.exit(fail === 0 ? 0 : 1)
