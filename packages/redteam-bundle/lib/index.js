/**
 * dsh-redteam-mode —— 插件自举（host 半侧）
 *
 * 这个包是**自包含**的：资产库、工具、控制台、预设、技能全在包内，
 * 装一个包就齐活。本文件负责四件事：
 *
 *   0. **新会话里的「红队模式」入口不在这里**：DSH 0.1.7-rc.2 起 agent preset
 *      只认 `@deepseek-ai/dsh-agent-preset` 声明行，由随包补丁
 *      `cordis.patch.yml` 生成区（build.mjs 生成）注册；注册表既不扫目录、
 *      也不接受预设路径。本文件下面那套"落地到用户预设目录"的机制只对
 *      **DSH < 0.1.7** 生效，留着给老版本机器。
 *   1. 首次启动时把包内自带的 `redteam` 预设装到用户的 preset 根
 *      （`$DSH_HOME/.agent-presets/redteam/`），并把预设里的
 *      `{{REDTEAM_SKILLS_DIR}}` 占位符替换成包内 skills/ 的**真实绝对路径**。
 *      老版本的目录扫描按这个路径读；新版本读不到它，改用声明行 +
 *      `redteamMode` 服务（见下）在运行时解析技能目录。
 *   2. 已经存在同名预设时**不动它**（用户自己的改动优先），只提示。
 *   3. 把包内路径挂到 ctx 上，方便排障与其它行复用 —— 声明行里的
 *      `skill-filesystem.customSkillDirs` 就是靠 `ctx.get('redteamMode').paths.skills`
 *      拿到随包技能目录的（`import.meta.url` 解析，包搬到哪都对）。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Cordis 插件名。 */
export const name = 'redteam-mode'

/** 无硬依赖：即使 skills 服务缺失也不该阻断挂载。 */
export const inject = []

/** 本包根目录（从模块位置解析，装到哪个 profile / 哪个路径都对）。 */
export function packagePaths() {
  const root = fileURLToPath(new URL('..', import.meta.url))
  return {
    root,
    presets: join(root, 'presets'),
    presetDir: join(root, 'presets', 'redteam'),
    skills: join(root, 'skills'),
  }
}

/** 环境数据目录（与 store/tools 用的同一份约定）。 */
export function redteamDataDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'redteam')
}

/**
 * 用户 preset 根（老版本 DSH 的 `dsh-agent-presets` 用的 USER_PRESET_DIR）。
 * DSH >= 0.1.7 不再读这个目录，仅作老版本兼容路径保留。
 */
export function userPresetRoot() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, '.agent-presets')
}

/**
 * 预设模板里技能目录的占位符（build.mjs 写进打包预设，落地时才替换）。
 * 扩展名等都不允许写成别的形式，否则替换会漏。
 */
const SKILLS_PLACEHOLDER = '{{REDTEAM_SKILLS_DIR}}'

/** customSkillDirs 里"像本包 skills/ 目录"的那一行（老的绝对路径 / 占位符都算）。 */
function isSkillsDirLine(line) {
  const text = line.trim().replace(/^-\s*/, '')
  if (text === SKILLS_PLACEHOLDER) return true
  /* 历史安装留下的绝对路径：<...>/dsh-redteam-mode/skills 或 <...>/redteam-bundle/skills */
  return /[/\\](dsh-redteam-mode|redteam-bundle)[/\\]skills\/?$/.test(text)
}

/**
 * 把预设正文里的技能目录占位符 / 失效的绝对路径渲染成**当前**包内 skills/ 路径。
 *
 * 为什么不能只替换占位符：
 *   · 占位符没被替换时，YAML 会把它解析成对象 → `skill-filesystem` 配置校验失败
 *     → **整个预设挂载失败** → 该会话建不了、发不出消息（打包模板不能直接 cp 进用户预设目录）；
 *   · 包换过位置（npx 缓存换了 hash、profile 重装、从源码包切到市场包）时，上次写下的
 *     绝对路径会指向不存在的目录 —— 技能"静默变少"，比直接报错更难发现。
 * 两种都在这里就地修正；只有真的改动了才写盘。
 */
function renderSkillsDir(text, skillsDir) {
  if (text.includes(SKILLS_PLACEHOLDER)) {
    return { text: text.split(SKILLS_PLACEHOLDER).join(skillsDir), changed: true, reason: 'placeholder' }
  }
  let changed = false
  const out = text.split('\n').map((line) => {
    if (!isSkillsDirLine(line)) return line
    const indent = /^(\s*)/.exec(line)[1]
    const wanted = indent + '- ' + skillsDir
    if (line === wanted) return line
    changed = true
    return wanted
  }).join('\n')
  return { text: out, changed, reason: changed ? 'stale-path' : 'none' }
}

/**
 * 把包内预设落地到用户 preset 根。
 *
 * 语义（v0.9.0 起）：
 *   · 目标不存在 → 完整安装（占位符替换成真实路径）；
 *   · 目标已存在 → **默认不覆盖用户内容，但会自愈**：只要里面还留着
 *     `{{REDTEAM_SKILLS_DIR}}` 或指向不存在的旧包路径，就就地修正（这是唯一必需字段，
 *     不改就会整个预设挂载失败）。其余内容一律保留 —— 用户可以就地改预设。
 *   · `force: true` 才用包内模板整体覆盖。
 *
 * @param options - `{ force?: boolean, log?: (msg: string) => void }`
 * @returns `{ action: 'installed'|'kept'|'repaired', dir, skillsDir, skills, repaired? }`
 */
export function installPreset(options = {}) {
  const paths = packagePaths()
  const target = join(userPresetRoot(), 'redteam')
  const log = options.log ?? (() => {})
  const skillCount = existsSync(paths.skills)
    ? readdirSync(paths.skills).filter((f) => f.endsWith('.md')).length
    : 0
  const presetFile = join(target, 'agent.cordis.yml')

  if (existsSync(presetFile) && options.force !== true) {
    /* 自愈：占位符没替换 / 技能目录指向已失效的旧包路径 → 就地修好 */
    let text
    try {
      text = readFileSync(presetFile, 'utf8')
    } catch (error) {
      log(`读取 ${presetFile} 失败：${error && error.message ? error.message : String(error)}`)
      return { action: 'kept', dir: target, skillsDir: paths.skills, skills: skillCount }
    }
    const rendered = renderSkillsDir(text, paths.skills)
    if (rendered.changed) {
      writeFileSync(presetFile, rendered.text, 'utf8')
      log(
        (rendered.reason === 'placeholder'
          ? '预设里还留着 ' + SKILLS_PLACEHOLDER + '（会导致整个预设挂载失败）'
          : '预设里的技能目录指向已失效的旧包路径')
        + `，已就地修正为 ${paths.skills}`,
      )
      return {
        action: 'repaired', dir: target, skillsDir: paths.skills, skills: skillCount,
        repaired: rendered.reason,
      }
    }
    log(`已存在用户自己的预设 ${target}，保留不动（要覆盖：REDTEAM_PRESET_REFRESH=1 启动一次）`)
    return { action: 'kept', dir: target, skillsDir: paths.skills, skills: skillCount }
  }

  mkdirSync(target, { recursive: true })
  for (const file of readdirSync(paths.presetDir)) {
    const text = readFileSync(join(paths.presetDir, file), 'utf8')
    writeFileSync(join(target, file), renderSkillsDir(text, paths.skills).text, 'utf8')
  }
  log(`预设已安装到 ${target}（打包技能 ${skillCount} 个：${paths.skills}）`)
  return { action: 'installed', dir: target, skillsDir: paths.skills, skills: skillCount }
}

/**
 * 随包注册的 7 个内部执行角色预设 id（通用 redteam-worker + 6 个角色变体）。
 * 隐藏时按这份精确集合匹配，不再用 `startsWith('redteam-worker')` 前缀 ——
 * 避免误伤用户自建的、恰好以 redteam-worker 开头的预设。
 */
export const INTERNAL_WORKER_PRESET_IDS = Object.freeze([
  'redteam-worker',
  'redteam-worker-recon',
  'redteam-worker-assess',
  'redteam-worker-vuln-scan',
  'redteam-worker-exploit',
  'redteam-worker-internal-recon',
  'redteam-worker-internal',
])
const INTERNAL_WORKER_ID_SET = new Set(INTERNAL_WORKER_PRESET_IDS)

/** proto → { original, wrapper, refs }：多个 scope 重叠 apply 时共享同一份过滤包装。 */
const hiddenWorkerStates = new WeakMap()

/**
 * 把内部执行角色预设从 `agentPresets/list` 远程名册里隐藏，但保留它们的注册。
 *
 * 红队主会话的 `tool-subagent` 仍按 id 选择 `redteam-worker*`；
 * 浏览器里的模式选择器与「设置 → Agent 预设」只读取 `agentPresets/list`，
 * 所以过滤远程导出即可做到“模式列表只留红队模式”，不需要也不应该删除
 * worker 预设本身。DSH 0.4 没有原生的隐藏标记，这里包装一次
 * `remoteExportList`：只过滤已知 7 个 worker id，其它内置/用户预设原样保留。
 *
 * 已知限制（插件层无法解决，详见 README「已知限制」）：
 *   · 只影响 `agentPresets/list`；`agentPresets/read`、`pluginInventory/list`、
 *     `agentPresets/select` 仍可按 id 访问 worker 预设（UI 约定不是权限边界）；
 *   · 被隐藏行的 `broken` / `isDefault` 诊断不会出现在名册里；
 *   · worker 子会话的标签在名册缺失时会退化为原始 id，需 DSH 侧回退 label。
 *
 * 重叠 apply：多个 scope 共享同一个 wrapper（refs 计数），最后一个 scope 释放时
 * 才恢复原方法；避免旧实现里“第一个 scope 释放就把过滤恢复、另一个 scope 失效”
 * 的问题。
 *
 * @param ctx - 插件上下文。
 */
export function hideInternalWorkerPresets(ctx) {
  try {
    ctx.inject(['agentPresets'], (scope) => {
      const service = scope.get('agentPresets')
      if (service === undefined || service === null || typeof service.remoteExportList !== 'function') return
      const proto = Object.getPrototypeOf(service)
      if (proto === null || typeof proto.remoteExportList !== 'function') return
      let state = hiddenWorkerStates.get(proto)
      if (state === undefined || proto.remoteExportList !== state.wrapper) {
        /* 首次包装，或外部已替换/恢复过实现：以当前实现为 original 重新包装 */
        const original = proto.remoteExportList
        const wrapper = async function (...args) {
          const result = await original.apply(this, args)
          if (result === null || typeof result !== 'object' || !Array.isArray(result.presets)) return result
          return {
            ...result,
            presets: result.presets.filter((entry) => {
              const id = entry && entry.id
              return !(typeof id === 'string' && INTERNAL_WORKER_ID_SET.has(id))
            }),
          }
        }
        wrapper.__redteamHiddenWorkerFilter = true
        state = { original, wrapper, refs: 0 }
        hiddenWorkerStates.set(proto, state)
        proto.remoteExportList = wrapper
        ctx.logger?.info?.('redteam-mode: 已在模式列表中隐藏 7 个 redteam-worker* 内部角色预设（精确匹配）')
      }
      state.refs += 1
      let released = false
      scope.effect(() => () => {
        if (released) return
        released = true
        state.refs = Math.max(0, state.refs - 1)
        if (state.refs > 0) return
        if (proto.remoteExportList === state.wrapper) proto.remoteExportList = state.original
        if (hiddenWorkerStates.get(proto) === state) hiddenWorkerStates.delete(proto)
      }, 'redteam-mode: hide internal worker presets')
    })
  } catch (error) {
    /* 隐藏失败不该拖垮红队模式；最坏情况只是 worker 预设仍出现在模式列表里 */
    ctx.logger?.warn?.('redteam-mode: 隐藏内部执行角色预设失败：%s', error && error.message ? error.message : String(error))
  }
}

/**
 * @param ctx - 插件上下文。
 */
export function apply(ctx) {
  const paths = packagePaths()
  let result
  try {
    result = installPreset({
      force: process.env.REDTEAM_PRESET_REFRESH === '1',
      log: (msg) => ctx.logger?.info?.('redteam-mode: ' + msg),
    })
  } catch (error) {
    /* 装不上不该拖垮整个 harness：把原因说清楚，面板与资产库照常可用 */
    ctx.logger?.error?.('redteam-mode: 预设安装失败：%s', error && error.message ? error.message : String(error))
    result = { action: 'failed', dir: join(userPresetRoot(), 'redteam'), skillsDir: paths.skills, skills: 0 }
  }
  /* Cordis 要求服务走 provide（直接赋值会报 "cannot set property without provide"） */
  ctx.provide('redteamMode', Object.freeze({ paths, preset: result }))
  hideInternalWorkerPresets(ctx)
  ctx.logger?.info?.(
    'redteam-mode: 就绪（数据目录默认 $DSH_HOME/redteam；预设 %s；技能目录 %s）',
    result.dir, result.skillsDir,
  )
}

export default { name, inject, apply }
