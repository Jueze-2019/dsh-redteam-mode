/**
 * 隐藏内部执行角色预设的回归测试（零依赖）
 *
 * 跑法：node packages/redteam-bundle/test/hide-worker-presets.test.mjs
 *
 * 主预设的 `tool-subagent` 仍按 id 选择 `redteam-worker*`，但浏览器模式选择器
 * 只读 `agentPresets/list`。插件通过包装 `AgentPresetRegistry.prototype.remoteExportList`
 * 把随包的 7 个 worker 预设从名册里隐藏。这里锁住四件事：
 *   ① 只隐藏已知 7 个 worker id，不误伤用户自建的同前缀预设；
 *   ② 保留返回对象的其它字段，且不影响 `agentPresets/read` 等其它入口（未包装）；
 *   ③ 两个 scope 重叠 apply 时，先释放一个不会让过滤提前消失；
 *   ④ 全部释放后恢复原方法，再次 apply 仍能正常过滤（幂等/可重入）。
 */
import { hideInternalWorkerPresets, INTERNAL_WORKER_PRESET_IDS } from '../lib/index.js'

let pass = 0
let fail = 0
const ok = (cond, msg) => { if (cond) { pass += 1; console.log(`  ✓ ${msg}`) } else { fail += 1; console.log(`  ✗ ${msg}`) } }

const EXPECTED_IDS = [
  'redteam-worker',
  'redteam-worker-recon',
  'redteam-worker-assess',
  'redteam-worker-vuln-scan',
  'redteam-worker-exploit',
  'redteam-worker-internal-recon',
  'redteam-worker-internal',
]

const ROWS = [
  { id: 'standard', name: '标准' },
  { id: 'redteam', name: '红队模式' },
  ...EXPECTED_IDS.map((id) => ({ id, name: '红队执行角色 · ' + id })),
  /* 用户自建的同前缀预设：不能因为前缀被误伤（旧实现用 startsWith） */
  { id: 'redteam-worker-my-custom', name: '用户自建' },
  { id: 'redteam-other', name: '用户自建 2' },
]
const ALL_IDS = ROWS.map((r) => r.id)

class FakeRegistry {
  async remoteExportList() {
    return { presets: ROWS.map((r) => ({ ...r })), total: ROWS.length, source: 'fake' }
  }
}

function makeCtx(service) {
  const cleanups = []
  const scope = {
    get: (name) => (name === 'agentPresets' ? service : undefined),
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
  }
  const ctx = {
    inject: (deps, cb) => { if (deps.includes('agentPresets')) cb(scope) },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  return { ctx, cleanups }
}

console.log('— 已知 7 个 worker id')
ok(INTERNAL_WORKER_PRESET_IDS.length === 7 && EXPECTED_IDS.every((id) => INTERNAL_WORKER_PRESET_IDS.includes(id)),
  '隐藏集合正好是通用 worker + 6 个角色变体（7 个 id）')

console.log('— 过滤 / 恢复 / 二次 apply')
{
  const original = FakeRegistry.prototype.remoteExportList
  const service = new FakeRegistry()
  const first = makeCtx(service)
  hideInternalWorkerPresets(first.ctx)
  ok(FakeRegistry.prototype.remoteExportList !== original, 'apply 后包装了 remoteExportList')

  const filtered = await service.remoteExportList()
  const filteredIds = filtered.presets.map((p) => p.id)
  ok(EXPECTED_IDS.every((id) => !filteredIds.includes(id)), '7 个 worker 预设全部从名册隐藏')
  ok(filteredIds.includes('redteam') && filteredIds.includes('standard'), '主模式与内置预设保留')
  ok(filteredIds.includes('redteam-worker-my-custom'), '用户自建的同前缀预设不被误伤（精确匹配而非 startsWith）')
  ok(filteredIds.includes('redteam-other'), '其它 redteam-* 预设保留')
  ok(filtered.total === ROWS.length && filtered.source === 'fake', '返回对象其它字段原样保留（total/source）')
  ok(filteredIds.length === ALL_IDS.length - EXPECTED_IDS.length, '只少了 7 行，剩下 ' + filteredIds.length + ' 行')

  console.log('— 重叠 apply：先释放一个 scope 时过滤仍在')
  const second = makeCtx(service)
  hideInternalWorkerPresets(second.ctx)
  ok(FakeRegistry.prototype.remoteExportList !== original, '第二次 apply 复用/保持包装（不会叠加或丢失）')
  first.cleanups[0]()
  const afterFirstDispose = await service.remoteExportList()
  ok(EXPECTED_IDS.every((id) => !afterFirstDispose.presets.map((p) => p.id).includes(id)),
    '先释放第一个 scope 后 worker 仍被隐藏（旧实现在这里有静默失效风险）')
  ok(FakeRegistry.prototype.remoteExportList !== original, '还有 scope 存活时不恢复原方法')

  second.cleanups[0]()
  ok(FakeRegistry.prototype.remoteExportList === original, '全部 scope 释放后恢复原方法')
  const restored = await service.remoteExportList()
  ok(restored.presets.length === ALL_IDS.length && EXPECTED_IDS.every((id) => restored.presets.map((p) => p.id).includes(id)),
    '恢复后 worker 预设重新出现在名册里')

  console.log('— 释放后再次 apply')
  const third = makeCtx(service)
  hideInternalWorkerPresets(third.ctx)
  const again = await service.remoteExportList()
  ok(EXPECTED_IDS.every((id) => !again.presets.map((p) => p.id).includes(id)), '再次 apply 仍能正常过滤')
  ok(FakeRegistry.prototype.remoteExportList !== original, '再次 apply 重新包装')
  third.cleanups[0]()
  ok(FakeRegistry.prototype.remoteExportList === original, '再次释放后恢复原方法')
}

console.log('— 重复释放 / 无 agentPresets 服务时不炸')
{
  const original = FakeRegistry.prototype.remoteExportList
  const service = new FakeRegistry()
  const { ctx, cleanups } = makeCtx(service)
  hideInternalWorkerPresets(ctx)
  cleanups[0]()
  cleanups[0]() /* 幂等释放：不应二次 decrement 或改坏状态 */
  ok(FakeRegistry.prototype.remoteExportList === original, '同一 disposer 调用两次也安全')
  const noopCtx = {
    inject: (deps, cb) => cb({ get: () => undefined, effect: () => {} }),
    logger: { info: () => {}, warn: () => {} },
  }
  hideInternalWorkerPresets(noopCtx)
  ok(true, 'agentPresets 服务缺失时静默跳过（不抛错）')
}

console.log(`\n通过 ${pass}/${pass + fail}`)
process.exit(fail === 0 ? 0 : 1)
