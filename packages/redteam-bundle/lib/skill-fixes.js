/**
 * 技能不可用提示（零依赖，纯 ESM）
 *
 * 本插件不提供工具下载、安装脚本、安装链接或安装教程；工具由用户自行准备。
 * 技能库只说明缺什么、影响是什么，具体怎么装由用户自己决定。
 */

const FIX = '工具由用户自行准备；本插件不提供下载、安装脚本、安装链接或教程。'

/** 兼容旧导出：不再提供逐工具安装步骤。 */
export const TOOL_FIXES = {}

/** 兼容旧导出：不再提供逐技能安装步骤。 */
export const SKILL_FIXES = {}

/** 统一的修复提示：只说明缺口，不提供下载/安装方式。 */
export function fixesForIssue (issue) {
  /* PR-03：旧版技能副本引用了已移除的工具。不是环境缺件，而是这份副本过期了：
     说清"同步随包新版"，不引导下载/安装。 */
  if (issue && typeof issue === 'object' && issue.kind === 'obsolete') {
    const tool = issue.tool ? ' `' + String(issue.tool) + '`' : ''
    const replacement = issue.replacement ? '：' + String(issue.replacement) : ''
    return '旧版技能副本引用了已移除的工具' + tool + '——请把这份旧技能同步为随包新版'
      + '（或删掉 `$DSH_HOME/skills/` 下的旧副本，让包内新版生效）' + replacement + '；本插件不提供下载/安装。'
  }
  const detail = issue && typeof issue === 'object'
    ? String(issue.detail || issue.problem || issue.reason || '').trim()
    : ''
  return detail === '' ? FIX : FIX + '（' + detail + '）'
}
