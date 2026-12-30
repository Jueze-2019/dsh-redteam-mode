/**
 * DSH 0.4 兼容回归：子代理并发列表 / subagent-end 自动释放 / preflight 技能 scope。
 *
 * 纯内存桩：不启动 DSH、不访问真实靶标/技能目录、不写库。
 */
import { register } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

register(new URL(
  'data:text/javascript,export function resolve(s,c,n){if(s==="@deepseek-ai/dsh-tools")return{shortCircuit:true,url:"data:text/javascript,export const defineTool=(t)=>t"};return n(s,c)}',
), import.meta.url)

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'redteam-dsh04-'))
const { apply } = await import('../lib/index.js')

let pass = 0
let fail = 0
const ok = (cond, msg) => {
  if (cond) { pass += 1; console.log('  ✓ ' + msg) } else { fail += 1; console.log('  ✗ ' + msg) }
}

const rootId = 'root-session'
const tools = new Map()
const handlers = new Map()
let children = []
let sessions = [
  { id: rootId, header: { id: rootId } },
  { id: 'child-1', header: { id: 'child-1', parentSession: rootId } },
]
let listChildrenCalls = 0
let listDescendantsCalls = 0
let skillsListOptions
let skillsGetOptions
let skillsGetName
let childListMode = 'descendants'

const fakeSkill = {
  name: 'fake-skill',
  /* 预检默认只检查“红队技能”（描述以【…】开头，或位于 $DSH_HOME/skills）。
     这个桩用【测试】标记自己属于红队技能，才能验证 scope 透传与技能检查。 */
  description: '【测试】fake skill for preflight test',
  resourceBase: { kind: 'directory', path: '/tmp/redteam-dsh04-nonexistent' },
}

const ctx = {
  redteam: { root: process.env.DSH_HOME + '/redteam', listPrompts: () => [] },
  tools: { register: (tool) => tools.set(tool.name, tool) },
  on: (event, listener) => { handlers.set(event, listener) },
  get: (name) => {
    if (name === 'subagents') {
      return {
        listDescendants: async (id) => { listDescendantsCalls += 1; return children },
        listChildren: async (id) => { listChildrenCalls += 1; return children },
      }
    }
    if (name === 'sessions') return { list: () => sessions }
    if (name === 'skills') {
      return {
        list: async (options) => { skillsListOptions = options; return [fakeSkill] },
        get: async (skillName, options) => {
          skillsGetName = skillName
          skillsGetOptions = options
          return { content: '---\nname: fake-skill\ndescription: fake skill\n---\n', path: '/tmp/redteam-dsh04-nonexistent/fake-skill.md' }
        },
      }
    }
    return undefined
  },
  logger: { info() {}, warn() {}, error() {} },
}

apply(ctx, { profile: 'all' })
const slot = tools.get('redteam_agent_slot')
const preflight = tools.get('redteam_preflight')
ok(slot !== undefined && preflight !== undefined, 'redteam_agent_slot / redteam_preflight 已注册')
ok(typeof handlers.get('subagent/end') === 'function', 'subagent/end 监听器已注册')

const agent = { session: { id: rootId, header: { id: rootId } } }
const exec = { agent }

/* 1) listDescendants 取代被移除的 listChildren；只累计直接/运行中的子会话 */
children = [
  { kind: 'child', id: 'child-1', parentId: rootId, depth: 1, activity: 'running', label: 'worker-1', mode: 'continuable' },
  { kind: 'child', id: 'grandchild-1', parentId: 'child-1', depth: 2, activity: 'running', label: 'nested', mode: 'continuable' },
  { kind: 'child', id: 'child-2', parentId: rootId, depth: 1, activity: 'inactive', label: 'worker-2', mode: 'continuable' },
]
const status1 = JSON.parse(await slot.execute({ action: 'status' }, exec))
ok(status1.registry_available === true, '并发状态能读取 subagents 注册表（listDescendants 路径）')
ok(status1.used === 1 && status1.running_from_registry === 1, '只统计直接且 running 的子会话（不把嵌套/非运行算进去）')
ok(listDescendantsCalls > 0 && listChildrenCalls === 0, '优先使用 listDescendants，不再调用已移除的 listChildren')

/* 2) acquire 占位后，subagent/end（DSH 0.4 只有 info.parentSessionId）自动释放 */
const acq = JSON.parse(await slot.execute({ action: 'acquire', label: 'worker-task' }, exec))
ok(acq.ok === true && typeof acq.slot === 'string', 'acquire 成功并生成预留')
const statusAcquired = JSON.parse(await slot.execute({ action: 'status' }, exec))
ok(Array.isArray(statusAcquired.reservations) && statusAcquired.reservations.length === 1, 'acquire 后的预留可见')
children = children.filter((row) => row.id !== 'child-1')
const listener = handlers.get('subagent/end')
listener({ id: 'child-1', parentSessionId: rootId })
const status2 = JSON.parse(await slot.execute({ action: 'status' }, exec))
ok(status2.used === 0, '子会话结束后自动释放预留（只凭 info.parentSessionId）')
ok(Array.isArray(status2.reservations) && status2.reservations.length === 0, '预留已清空，不再泄漏名额')

/* 3) 旧版 listChildren 兜底仍可用 */
childListMode = 'children'
children = [{ kind: 'child', id: 'child-old', activity: 'running', label: 'legacy', mode: 'one-shot' }]
const subagentsCtx = ctx
const originalGet = subagentsCtx.get
subagentsCtx.get = (name) => {
  if (name === 'subagents') return { listChildren: async () => children }
  return originalGet(name)
}
const statusOld = JSON.parse(await slot.execute({ action: 'status' }, exec))
ok(statusOld.registry_available === true && statusOld.used === 1, '没有 listDescendants 时回退 listChildren')
subagentsCtx.get = originalGet

/* 4) preflight 用 exec.agent 作为技能 scope，才能看到红队预设里的随包技能 */
const pre = JSON.parse(await preflight.execute({}, exec))
ok(skillsListOptions !== undefined && skillsListOptions.scope === agent, 'redteam_preflight 的 skills.list 传入 scope=exec.agent')
ok(skillsGetName === 'fake-skill' && skillsGetOptions !== undefined && skillsGetOptions.scope === agent, 'redteam_preflight 的 skills.get 传入同一 scope')
ok(Number(pre.all_checked?.total) === 1, 'preflight 检查到了带 scope 返回的技能（不再只看到 host 全局层）')

rmSync(process.env.DSH_HOME, { recursive: true, force: true })
console.log(`通过 ${pass}/${pass + fail}`)
if (fail > 0) process.exit(1)
