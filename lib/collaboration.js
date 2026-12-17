import { realpathSync } from 'node:fs'
import path from 'node:path'
import { normalizeScope, overlaps } from './write-scope.js'
import { dispatchCwd } from './write-scope-tool.js'

function targets(name, args) {
  if (['write', 'edit', 'ops_write_file', 'ops_edit_file'].includes(name)) {
    return [args?.file_path ?? args?.filePath ?? args?.path]
  }
  if (name !== 'apply_patch' && name !== 'ops_apply_patch') return null
  const patch = args?.input ?? args?.patch ?? args
  if (typeof patch !== 'string') return []
  return Array.from(patch.matchAll(/^\s*\*\*\* (?:Add File|Update File|Delete File|Move to):([^\r\n]+)/gm),
    (match) => match[1].trim())
}

// An added file may be below a symlink even when its immediate parent is new.
function physical(file) {
  let ancestor = file
  while (true) {
    try {
      return path.resolve(realpathSync.native(ancestor), path.relative(ancestor, file))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      const parent = path.dirname(ancestor)
      if (parent === ancestor) return file
      ancestor = parent
    }
  }
}

/**
 * Check declared file operations only. Shell effects remain host policy.
 * @param {{name: string, arguments: object, agent: object}} exec
 * @param {{worktrees: object, writeLeases: object, warn: Function, resolveWorkingDirectory?: Function | { get?: Function }}} options
 * @returns {string|undefined} Refusal, or undefined to preserve the host decision.
 */
export function checkCollaborationWrite(exec, { worktrees, writeLeases, warn, resolveWorkingDirectory }) {
  const paths = targets(exec.name, exec.arguments)
  if (!paths) return
  if (!paths.length || paths.some((file) => typeof file !== 'string' || !file.trim())) {
    return '协同写入无法确认目标文件。'
  }
  const cwd = dispatchCwd({}, exec, resolveWorkingDirectory)
  const lexical = normalizeScope(paths, cwd)
  if (!lexical.ok) return lexical.message
  const real = normalizeScope(paths, cwd, { realpath: physical })
  if (!real.ok || real.unresolved.length) return '协同写入无法核实目标文件的实际路径。'
  for (const { entries } of [lexical, real]) {
    const checked = writeLeases.check({ entries })
    if (!checked.ok) return `协同写入与子代理写租约冲突：${checked.message}`
  }
  const entries = [...lexical.entries, ...real.entries]
  const leases = writeLeases.exportLeases()
  for (const tree of worktrees.list()) {
    if (!tree.worktreePath) continue
    const root = normalizeScope(['*'], tree.worktreePath).entries?.[0]
    if (!root) continue
    if (entries.some((entry) => overlaps(entry, root))) return `主代理不能直接写入子代理工作树 ${tree.id}。`
    if (!tree.repoRoot || tree.closedAt) continue
    for (const entry of entries) {
      const relative = path.relative(tree.repoRoot, entry.path)
      if (relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) continue
      const mapped = normalizeScope([relative], tree.worktreePath).entries?.[0]
      if (mapped && leases.some((lease) => lease.entries.some((other) => overlaps(mapped, other)))) {
        warn(`协同写入与独立工作树 ${tree.id} 的写范围重叠：${relative}，合回前请评审。`)
        break
      }
    }
  }
}
