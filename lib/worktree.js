import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { pickLocale, resolveLocale } from './locale.js'

export const WORKTREE_POOL_DIRNAME = '.dsh-orchestrator'
export const WORKTREE_POOL_SUBDIR = 'worktrees'
export const WORKTREE_BRANCH_PREFIX = 'dsh-wt/'
export const WORKTREE_STATES = Object.freeze([
  'active', 'ready_for_review', 'synced', 'merged', 'discarded', 'merge_conflict', 'cleanup_failed',
])

const PROTECTED_STATES = new Set(['active', 'ready_for_review', 'merge_conflict'])
const CLOSED_STATES = new Set(['merged', 'discarded'])
const WINDOWS = process.platform === 'win32'
const fold = (filename) => WINDOWS ? filename.toLowerCase() : filename
const pathKey = (filename) => fold(path.resolve(filename))
const posix = (filename) => filename.split(path.sep).join('/')
const missing = (error) => error.code === 'ENOENT' || error.code === 'ENOTDIR'
const line = (text) => text.replace(/\r?\n$/, '')
const failure = (code, message, fields = {}) => ({ ok: false, code, message, ...fields })
const errorText = (error) => String(error.stderr || error.message).trim()
const isId = (value) => typeof value === 'string' && value.length > 0
const textOrNull = (value) => typeof value === 'string' ? value : null
const timeOrNull = (value) => Number.isFinite(value) ? value : null
const GIT_TIMEOUT_MS = 30000
const GIT_MAX_BUFFER = 16 * 1024 * 1024
const execFileAsync = promisify(execFile)

export function isWorktreeLockedRecord(record) {
  if (record?.state === 'synced' && !record?.locked && !record?.cleaned) return false
  return Boolean(record?.locked) || record?.state === 'merged' || record?.state === 'discarded' ||
    Boolean(record?.mergeCommit) || Boolean(record?.cleaned)
}

function childIdsOf(record) {
  const ids = Array.isArray(record.childIds) ? record.childIds : []
  return [...new Set([record.childId, ...ids].filter(isId))]
}

function persistedRecord(record) {
  return {
    id: record.id, parentId: textOrNull(record.parentId), childId: textOrNull(record.childId),
    childIds: childIdsOf(record), batchId: textOrNull(record.batchId),
    itemIndex: Number.isSafeInteger(record.itemIndex) ? record.itemIndex : null,
    repoRoot: textOrNull(record.repoRoot), gitCommonDir: textOrNull(record.gitCommonDir),
    sourceCwd: textOrNull(record.sourceCwd),
    subPath: textOrNull(record.subPath), worktreePath: textOrNull(record.worktreePath),
    execCwd: textOrNull(record.execCwd), branch: textOrNull(record.branch),
    baseBranch: textOrNull(record.baseBranch), baseCommit: textOrNull(record.baseCommit),
    label: textOrNull(record.label), state: record.state, mergeCommit: textOrNull(record.mergeCommit),
    lastMergeCommit: textOrNull(record.lastMergeCommit),
    cleaned: record.cleaned === true, locked: isWorktreeLockedRecord(record),
    createdAt: timeOrNull(record.createdAt), updatedAt: timeOrNull(record.updatedAt),
  }
}

// A restored record may be a pathless tombstone. Never use an unverified shape as a Git target.
function isManagedCheckout(record) {
  const { id, repoRoot, worktreePath, branch, baseCommit } = record
  return /^wt-[a-z0-9_-]{1,8}$/.test(id) && branch === `${WORKTREE_BRANCH_PREFIX}${id}` &&
    isId(repoRoot) && path.isAbsolute(repoRoot) && isId(worktreePath) && path.isAbsolute(worktreePath) &&
    pathKey(worktreePath) === pathKey(path.join(poolPaths(repoRoot).pool, id)) &&
    typeof baseCommit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseCommit)
}

const gitOptions = (cwd) => ({
  cwd,
  encoding: 'utf8',
  windowsHide: true,
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  maxBuffer: GIT_MAX_BUFFER,
  timeout: GIT_TIMEOUT_MS,
})

// Synchronous runner kept only for `summarizeChanges`, whose callers sit on synchronous close paths.
function git(cwd, args, readOnly = false) {
  return execFileSync('git', readOnly ? ['--no-optional-locks', ...args] : args, {
    ...gitOptions(cwd),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/**
 * Run Git without blocking the event loop, normalizing its rejection to the sync error shape.
 *
 * @param {string} cwd - Working directory for the Git process.
 * @param {string[]} args - Git arguments.
 * @param {boolean} [readOnly] - Add `--no-optional-locks` for read-only queries.
 * @returns {Promise<string>} Standard output.
 */
async function gitAsync(cwd, args, readOnly = false) {
  try {
    const { stdout } = await execFileAsync('git', readOnly ? ['--no-optional-locks', ...args] : args, gitOptions(cwd))
    return stdout
  } catch (error) {
    // Node reports a numeric exit status as `code` for execFile; callers rely on `status`.
    if (typeof error.status !== 'number') {
      if (typeof error.code === 'number') error.status = error.code
      else if (typeof error.code === 'string' && /^\d+$/.test(error.code)) error.status = Number(error.code)
    }
    if (typeof error.stdout !== 'string') error.stdout = error.stdout == null ? '' : String(error.stdout)
    if (typeof error.stderr !== 'string') error.stderr = error.stderr == null ? '' : String(error.stderr)
    throw error
  }
}

const querySync = (cwd, ...args) => git(cwd, args, true)
const query = (cwd, ...args) => gitAsync(cwd, args, true)

async function optionalQuery(cwd, args, expectedStatus) {
  try {
    return line(await query(cwd, ...args))
  } catch (error) {
    if (error.status === expectedStatus) return null
    throw error
  }
}

function isInside(root, filename) {
  const relative = path.relative(fold(root), fold(filename))
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function lstat(filename) {
  try {
    return fs.lstatSync(filename)
  } catch (error) {
    if (missing(error)) return null
    throw error
  }
}

// Resolve a prospective path through every existing ancestor, including junctions.
function prospectiveRealpath(filename) {
  if (lstat(filename)) return fs.realpathSync.native(filename)
  const parent = path.dirname(filename)
  if (parent === filename) return fs.realpathSync.native(filename)
  return path.join(prospectiveRealpath(parent), path.basename(filename))
}

/**
 * Inspect a directory's Git checkout without mutating it.
 *
 * @param {string} cwd - Directory to probe.
 * @returns {Promise<{
 *   isGit: boolean, repoRoot: string | null, gitDir: string | null,
 *   gitCommonDir: string | null, isLinkedWorktree: boolean,
 *   headCommit: string | null, headBranch: string | null, subPath: string, reason: string | null,
 * }>} Probe result; unavailable directories report `isGit: false` and null Git paths.
 */
export async function probeGitRepo(cwd, locale) {
  const unavailable = {
    isGit: false, repoRoot: null, gitDir: null, gitCommonDir: null, isLinkedWorktree: false,
    headCommit: null, headBranch: null, subPath: '', reason: 'not-git-repo',
  }
  if (typeof cwd !== 'string' || !cwd.trim()) return unavailable
  let repoRoot
  let realCwd
  let paths
  try {
    realCwd = fs.realpathSync.native(path.resolve(cwd))
    paths = line(await query(realCwd, 'rev-parse', '--path-format=absolute',
      '--show-toplevel', '--git-common-dir', '--git-dir')).split(/\r?\n/)
    if (paths.length !== 3) throw new Error(pickLocale(locale, 'Git 返回的工作树路径不完整或含换行。', 'Git returned incomplete worktree paths or embedded newlines.'))
    repoRoot = fs.realpathSync.native(paths[0])
  } catch (error) {
    if (missing(error) || error.status === 128) return unavailable
    throw error
  }
  const gitCommonDir = fs.realpathSync.native(paths[1])
  const gitDir = fs.realpathSync.native(paths[2])
  const isLinkedWorktree = pathKey(gitDir) !== pathKey(gitCommonDir)
  const headCommit = await optionalQuery(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD'], 1)
  const headBranch = await optionalQuery(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'], 1)
  return {
    isGit: true, repoRoot, gitDir, gitCommonDir, isLinkedWorktree, headCommit, headBranch,
    subPath: posix(path.relative(repoRoot, realCwd)), reason: headCommit ? null : 'unborn-head',
  }
}

function poolPaths(repoRoot) {
  const owner = path.join(repoRoot, WORKTREE_POOL_DIRNAME)
  return { owner, pool: path.join(owner, WORKTREE_POOL_SUBDIR) }
}

function assertDirectory(filename, locale) {
  const stats = lstat(filename)
  if (stats && (!stats.isDirectory() || stats.isSymbolicLink())) {
    throw new Error(pickLocale(locale, `工作树池路径不是普通目录：${filename}`, `Worktree pool path is not a regular directory: ${filename}`))
  }
  return stats
}

export function ensurePoolIgnore(repoRoot, locale) {
  const { owner, pool } = poolPaths(repoRoot)
  assertDirectory(owner, locale)
  assertDirectory(pool, locale)
  fs.mkdirSync(pool, { recursive: true })
  const filename = path.join(owner, '.gitignore')
  const stats = lstat(filename)
  if (stats && !stats.isFile()) throw new Error(pickLocale(locale, `池忽略文件不是普通文件：${filename}`, `Pool ignore file is not a regular file: ${filename}`))
  const previous = stats ? fs.readFileSync(filename, 'utf8') : ''
  // Put the catch-all last so existing negation rules cannot expose the pool.
  if (!/(?:^|\n)\*\n$/.test(previous)) {
    const separator = previous.length > 0 && !previous.endsWith('\n') ? '\n' : ''
    fs.appendFileSync(filename, `${separator}*\n`)
  }
  return pool
}

function parseStatus(records) {
  const stagedFiles = []
  const unstagedFiles = []
  const untrackedFiles = []
  const dirtyFiles = []
  for (const row of records.split('\0')) {
    if (!row) continue
    const filename = row.slice(3)
    dirtyFiles.push(filename)
    if (row.startsWith('??')) untrackedFiles.push(filename)
    else {
      if (row[0] !== ' ') stagedFiles.push(filename)
      if (row[1] !== ' ') unstagedFiles.push(filename)
    }
  }
  return { stagedFiles, unstagedFiles, untrackedFiles, dirtyFiles, dirty: dirtyFiles.length > 0 }
}

function statusSync(cwd) {
  return parseStatus(querySync(cwd, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=none'))
}

async function status(cwd) {
  return parseStatus(await query(cwd, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=none'))
}

function commitsOf(text) {
  return line(text).split('\n').filter(Boolean).map((row) => {
    const [hash, shortHash, ...subject] = row.split('\x1f')
    return { hash, shortHash, subject: subject.join('\x1f') }
  })
}

/** Parse NUL-delimited `git diff --name-status -z`, keeping the destination of renames/copies. */
function parseNameStatus(text) {
  const tokens = text.split('\0')
  if (tokens.at(-1) === '') tokens.pop()
  const entries = []
  for (let index = 0; index < tokens.length;) {
    const changeStatus = tokens[index++]
    const renamed = changeStatus.startsWith('R') || changeStatus.startsWith('C')
    const firstPath = tokens[index++] ?? ''
    const filename = renamed ? (tokens[index++] ?? firstPath) : firstPath
    entries.push({ status: changeStatus, path: filename })
  }
  return entries
}

const lineCountOrNull = (value) => /^\d+$/.test(value) ? Number(value) : null

/** Parse NUL-delimited `git diff --numstat -z`; binary entries report null line counts. */
function parseNumstat(text) {
  const tokens = text.split('\0')
  if (tokens.at(-1) === '') tokens.pop()
  const entries = []
  for (let index = 0; index < tokens.length;) {
    const row = tokens[index++]
    const firstTab = row.indexOf('\t')
    const secondTab = row.indexOf('\t', firstTab + 1)
    if (firstTab < 0 || secondTab < 0) continue
    const added = lineCountOrNull(row.slice(0, firstTab))
    const deleted = lineCountOrNull(row.slice(firstTab + 1, secondTab))
    let filename = row.slice(secondTab + 1)
    if (filename === '') {
      // Rename/copy records emit an empty third field followed by old and new paths.
      index += 1
      filename = tokens[index++] ?? ''
    }
    entries.push({ path: filename, added, deleted })
  }
  return entries
}

/** Pair name-status entries with numstat line counts for the same diff scope. */
function pairChangedFiles(nameStatus, numstatText) {
  const numstat = parseNumstat(numstatText)
  return parseNameStatus(nameStatus).map((entry, index) => ({
    status: entry.status, path: entry.path,
    added: numstat[index]?.added ?? null, deleted: numstat[index]?.deleted ?? null,
  }))
}

function changedFilesSync(cwd, baseCommit, pathspec, diffArgs) {
  const nameStatus = querySync(cwd, ...diffArgs, '--name-status', '-z', baseCommit, ...pathspec)
  const numstat = querySync(cwd, ...diffArgs, '--numstat', '-z', baseCommit, ...pathspec)
  return pairChangedFiles(nameStatus, numstat)
}

async function changedFilesOf(cwd, baseCommit, pathspec, diffArgs) {
  const nameStatus = await query(cwd, ...diffArgs, '--name-status', '-z', baseCommit, ...pathspec)
  const numstat = await query(cwd, ...diffArgs, '--numstat', '-z', baseCommit, ...pathspec)
  return pairChangedFiles(nameStatus, numstat)
}

/** Slice a full patch into one offset page while reporting the complete length. */
function slicePatch(patch, offset, limit) {
  const nextDiffOffset = offset + limit < patch.length ? offset + limit : null
  return {
    diffPatch: patch.slice(offset, offset + limit),
    diffTruncated: nextDiffOffset !== null,
    diffOffset: offset,
    diffTotalChars: patch.length,
    nextDiffOffset,
  }
}

async function gitWorktrees(repoRoot) {
  const entries = []
  let entry
  for (const row of (await query(repoRoot, 'worktree', 'list', '--porcelain', '-z')).split('\0')) {
    const at = row.indexOf(' ')
    const name = at < 0 ? row : row.slice(0, at)
    const value = at < 0 ? '' : row.slice(at + 1)
    if (name === 'worktree') {
      entry = { path: path.resolve(value), branch: null, prunable: false }
      entries.push(entry)
    } else if (entry && name === 'branch') entry.branch = value.replace(/^refs\/heads\//, '')
    else if (entry && name === 'prunable') entry.prunable = true
  }
  return entries
}

async function branchExists(repoRoot, branch) {
  return await optionalQuery(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], 1) !== null
}

async function hasNewCommits(cwd, baseCommit, tip = 'HEAD') {
  return Number(line(await query(cwd, 'rev-list', '--count', `${baseCommit}..${tip}`))) > 0
}

async function isAncestor(cwd, ancestor, descendant) {
  return await optionalQuery(cwd, ['merge-base', '--is-ancestor', ancestor, descendant], 1) !== null
}

async function identityArgs(cwd) {
  const defaults = { 'user.name': 'DSH Orchestrator', 'user.email': 'dsh-orchestrator@localhost' }
  const args = []
  for (const [key, value] of Object.entries(defaults)) {
    if (!await optionalQuery(cwd, ['config', '--get', key], 1)) args.push('-c', `${key}=${value}`)
  }
  return args
}

async function removeWorktree(record, force = false, runGit = gitAsync, locale) {
  const { repoRoot, worktreePath } = record
  const entry = (await gitWorktrees(repoRoot)).find((row) => pathKey(row.path) === pathKey(worktreePath))
  if (!entry && !lstat(worktreePath)) return
  if (!entry || (entry.branch && entry.branch !== record.branch)) {
    throw new Error(pickLocale(locale, '工作树登记缺失或已换用其他分支，拒绝删除目录。', 'Worktree registration is missing or on a different branch; refusing to delete directory.'))
  }
  const directory = worktreeDirectory(record, locale)
  if (directory) await assertCheckout(record, locale)
  const args = ['worktree', 'remove', ...(force ? ['--force'] : []), '--', worktreePath]
  for (let attempt = 0; ; attempt += 1) {
    try {
      await runGit(repoRoot, args)
      return
    } catch (error) {
      if (!WINDOWS || attempt >= 3 || !/permission denied|access is denied|directory not empty|failed to (delete|remove)|resource busy/i.test(errorText(error))) {
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)))
    }
  }
}

async function sourceOperationInProgress(repoRoot) {
  const gitDir = line(await query(repoRoot, 'rev-parse', '--absolute-git-dir'))
  return ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer']
    .some((marker) => lstat(path.join(gitDir, marker)))
}

function worktreeDirectory({ repoRoot, worktreePath }, locale) {
  const { owner, pool } = poolPaths(repoRoot)
  assertDirectory(owner, locale)
  assertDirectory(pool, locale)
  return assertDirectory(worktreePath, locale)
}

async function assertCheckout({ repoRoot, worktreePath, gitCommonDir }, locale) {
  const reported = line(await query(worktreePath, 'rev-parse', '--show-toplevel'))
  const common = line(await query(worktreePath, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
  const expected = line(await query(repoRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
  const actualCommon = fs.realpathSync.native(common)
  if (pathKey(fs.realpathSync.native(reported)) !== pathKey(fs.realpathSync.native(worktreePath)) ||
      pathKey(actualCommon) !== pathKey(fs.realpathSync.native(expected)) ||
      (typeof gitCommonDir === 'string' && gitCommonDir.length > 0 &&
        pathKey(actualCommon) !== pathKey(gitCommonDir))) {
    throw new Error(pickLocale(locale, '目录不再是原工作树根目录。', 'Directory is no longer the original worktree root.'))
  }
}

function recordedCommonDir(worktree) {
  return typeof worktree.gitCommonDir === 'string' && worktree.gitCommonDir.length > 0
    ? worktree.gitCommonDir : null
}

function sourceRepoMismatch(worktree, actualGitCommonDir, locale) {
  return failure('source-repo-mismatch', pickLocale(locale, '工作树创建源目录不再匹配原 Git 仓库，拒绝操作。', 'Worktree source directory no longer matches the original Git repository; refusing operation.'), {
    worktree,
    expectedGitCommonDir: worktree.gitCommonDir,
    actualGitCommonDir,
  })
}

/**
 * Anchor an operation to the checkout that originally created the worktree. A legacy
 * record without a stored gitCommonDir is checked by its recorded repoRoot only.
 *
 * @param {object} worktree - Persisted worktree record.
 * @returns {{ ok: true, probe: object } | { ok: false, code: string, message: string }}
 */
async function assertSourceCheckout(worktree, locale) {
  const { repoRoot } = worktree
  const directory = typeof repoRoot === 'string' && repoRoot.length > 0 ? lstat(repoRoot) : null
  if (!directory || !directory.isDirectory() || directory.isSymbolicLink()) {
    return failure('source-repo-missing', pickLocale(locale, '工作树创建源目录已不存在，无法执行该操作。', 'Worktree source directory no longer exists; cannot perform this operation.'), { worktree })
  }
  const probe = await probeGitRepo(repoRoot, locale)
  if (!probe.isGit) return sourceRepoMismatch(worktree, null, locale)
  const realRoot = fs.realpathSync.native(repoRoot)
  if (pathKey(probe.repoRoot) !== pathKey(realRoot) ||
      (recordedCommonDir(worktree) !== null &&
        pathKey(probe.gitCommonDir) !== pathKey(worktree.gitCommonDir))) {
    return sourceRepoMismatch(worktree, probe.gitCommonDir, locale)
  }
  return { ok: true, probe }
}

async function assertSourceBranch(worktree, locale) {
  const sourceHeadBranch = await optionalQuery(worktree.repoRoot,
    ['symbolic-ref', '--quiet', '--short', 'HEAD'], 1)
  if ((worktree.baseBranch !== null && sourceHeadBranch !== worktree.baseBranch) ||
      (worktree.baseBranch === null && sourceHeadBranch !== null)) {
    return failure('source-branch-changed',
      pickLocale(locale, `工作树创建源仓库当前检出分支（${sourceHeadBranch ?? 'detached HEAD'}）已偏离原分支（${worktree.baseBranch ?? 'detached HEAD'}），请先切回原分支后再合回。`, `Source repository branch (${sourceHeadBranch ?? 'detached HEAD'}) has diverged from original branch (${worktree.baseBranch ?? 'detached HEAD'}); switch back before merging.`),
      { worktree, expectedBranch: worktree.baseBranch, actualBranch: sourceHeadBranch })
  }
  return null
}

async function assertCallerCwd(worktree, callerCwd, locale) {
  if (typeof callerCwd !== 'string' || callerCwd.length === 0) return null
  const probe = await probeGitRepo(callerCwd, locale)
  const actualRoot = probe.isGit ? probe.repoRoot : prospectiveRealpath(path.resolve(callerCwd))
  if (pathKey(actualRoot) !== pathKey(fs.realpathSync.native(worktree.repoRoot))) {
    return failure('source-cwd-mismatch',
      pickLocale(locale, `当前会话工作目录（${callerCwd}）已偏离工作树创建源目录（${worktree.repoRoot}），请先切回创建源工作树后再合回。`, `Current session working directory (${callerCwd}) has diverged from worktree source directory (${worktree.repoRoot}); switch back before merging.`),
      { worktree, expectedRepoRoot: worktree.repoRoot, actualCwd: callerCwd })
  }
  return null
}

/**
 * Create an in-memory manager for isolated Git worktrees and their durable records.
 *
 * @param {{ now?: () => number, newId?: () => string, locale?: unknown, getLocale?: unknown,
 *   run?: (cwd: string, args: string[]) => string | Promise<string> }} [options]
 *   `run` overrides the Git runner for post-merge cleanup mutations (directory removal and
 *   branch deletion, including forced discard cleanup); it defaults to the asynchronous
 *   Git runner and exists so tests can simulate cleanup failures after a mainline merge.
 * @returns {object} Worktree manager commands (create, inspect, merge, discard, prune, ...).
 */
export function createWorktreeManager({ now = () => Date.now(), newId = randomUUID, run = gitAsync, locale, getLocale } = {}) {
  const currentLocale = (override) => resolveLocale(override ?? getLocale ?? locale)
  const msg = (zh, en, loc) => pickLocale(loc ?? currentLocale(), zh, en)
  const records = new Map()
  const children = new Map()
  const childHistory = new Map()
  let generation = 0
  const repoQueues = new Map()
  const get = (id) => records.get(id) ?? null
  const getByChild = (childId) => get(children.get(childId))
  const getByWorktreeOrChild = (idOrChildId) => get(idOrChildId) ?? get(childHistory.get(idOrChildId))
  const notFound = (loc) => failure('worktree-not-found', msg('未找到工作树记录。', 'Worktree record not found.', loc))
  const unsafeCheckout = (worktree, loc) => failure('worktree-invalid-record', msg('工作树登记不符合受管目录或分支约束。', 'Worktree record does not satisfy managed directory or branch constraints.', loc), { worktree })
  const save = (record, atGeneration = generation) => {
    const { childIds, locked, ...fields } = record
    const snapshot = { ...fields, conflictFiles: Object.freeze([...record.conflictFiles]) }
    // Keep the enumerable shape of legacy manager receipts; exportRecords owns the persistence shape.
    Object.defineProperties(snapshot, {
      childIds: { value: Object.freeze(childIdsOf({ childId: record.childId, childIds })) },
      locked: { value: isWorktreeLockedRecord({ ...fields, locked }) },
    })
    const frozen = Object.freeze(snapshot)
    if (atGeneration === generation) {
      records.set(frozen.id, frozen)
      if (frozen.childId && (!children.has(frozen.childId) || children.get(frozen.childId) === frozen.id)) childHistory.set(frozen.childId, frozen.id)
    }
    return frozen
  }
  const update = (record, changes, atGeneration = generation) => save({
    ...record, childIds: record.childIds, locked: record.locked, ...changes, updatedAt: now(),
  }, atGeneration)
  const cleared = (fields = {}, loc) => failure('worktree-cleared', msg('工作树管理器已清空，本次异步操作结果未写回。', 'Worktree manager was cleared; async operation result was not persisted.', loc), fields)

  // Canonical repository key for the per-repository write queue.
  const repoKey = (gitCommonDir) => {
    try {
      return pathKey(fs.realpathSync.native(gitCommonDir))
    } catch {
      return pathKey(gitCommonDir)
    }
  }

  async function recordQueueKey(worktree) {
    const recorded = recordedCommonDir(worktree)
    if (recorded !== null) return repoKey(recorded)
    const probe = await probeGitRepo(worktree.repoRoot)
    if (probe.isGit) return repoKey(probe.gitCommonDir)
    return repoKey(worktree.repoRoot || worktree.worktreePath || worktree.id)
  }

  // Serialize whole check-then-act mutations per repository; the returned promise carries the result.
  function enqueueRepo(key, task) {
    const previous = repoQueues.get(key) ?? Promise.resolve()
    const pending = previous.catch(() => {}).then(task)
    const tail = pending.catch(() => {})
    repoQueues.set(key, tail)
    tail.then(() => { if (repoQueues.get(key) === tail) repoQueues.delete(key) })
    return pending
  }

  function exportRecords() {
    return [...records.values()].map(persistedRecord)
  }

  function hydrateRecords(rows, { replace = false } = {}) {
    let restored = 0
    let skipped = 0
    if (!Array.isArray(rows)) return { restored, skipped }
    if (replace) clear()
    for (const row of rows) {
      if (!isId(row?.id) || !WORKTREE_STATES.includes(row.state) ||
          (row.updatedAt != null && !Number.isFinite(row.updatedAt))) {
        skipped += 1
        continue
      }
      const updatedAt = timeOrNull(row.updatedAt) ?? timeOrNull(row.createdAt) ?? 0
      const previous = get(row.id)
      const childIds = [...new Set([...childIdsOf(row), ...(previous?.childIds ?? [])])]
      if ((previous && previous.updatedAt > updatedAt) || childIds.some((childId) =>
        childHistory.has(childId) && childHistory.get(childId) !== row.id)) {
        skipped += 1
        continue
      }
      const record = save({
        ...persistedRecord({
          ...row, childIds, updatedAt, locked: isWorktreeLockedRecord(row) || isWorktreeLockedRecord(previous),
          mergeCommit: row.mergeCommit || previous?.mergeCommit,
          cleaned: row.cleaned || previous?.cleaned,
        }),
        settledAt: timeOrNull(row.settledAt), closedAt: timeOrNull(row.closedAt),
        conflictFiles: Array.isArray(row.conflictFiles) ? row.conflictFiles.filter(isId) : [],
        error: textOrNull(row.error),
      })
      if (previous?.childId) children.delete(previous.childId)
      for (const childId of record.childIds) childHistory.set(childId, record.id)
      if (record.childId) children.set(record.childId, record.id)
      restored += 1
    }
    return { restored, skipped }
  }
  const cleanFailure = (record, error, fields, atGeneration = generation) => {
    const detail = errorText(error)
    return failure('worktree-cleanup-failed', detail, {
      ...fields, worktree: update(record, { state: 'cleanup_failed', error: detail }, atGeneration),
    })
  }

  /**
   * Create a managed worktree on a fresh branch. Queued per repository so concurrent creates cannot
   * race on Git metadata; an in-flight create never writes back after `clear()` bumped the generation.
   *
   * @param {{ sourceCwd: string, workspaceRoot?: string | null, label?: string | null,
   *   parentId?: string | null, childId?: string | null, batchId?: string | null,
   *   itemIndex?: number | null }} options - Source checkout and ownership metadata.
   * @returns {Promise<object>} Create receipt, coded failure, or `worktree-cleared`.
   */
  async function create({ sourceCwd, workspaceRoot = null, label = null, parentId = null,
    childId = null, batchId = null, itemIndex = null, locale: optionLocale } = {}) {
    const loc = currentLocale(optionLocale)
    const gen = generation
    try {
      const probe = await probeGitRepo(sourceCwd, loc)
      if (gen !== generation) return cleared()
      if (!probe.isGit) return failure('not-git-repo', msg('源目录不在 Git 工作树内。', 'Source directory is not inside a Git worktree.', loc))
      if (!probe.headCommit) return failure('unborn-head', msg('源仓库没有可检出的提交。', 'Source repository has no commit to check out.', loc))
      return await enqueueRepo(repoKey(probe.gitCommonDir), async () => {
        if (gen !== generation) return cleared()
        const { repoRoot, gitCommonDir, headCommit: baseCommit, headBranch: baseBranch, subPath } = probe
        const suffix = String(newId()).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8).toLowerCase()
        const id = `wt-${suffix}`
        const branch = `${WORKTREE_BRANCH_PREFIX}${id}`
        const worktreePath = path.join(poolPaths(repoRoot).pool, id)
        if (workspaceRoot !== null) {
          let allowed = false
          try {
            const root = fs.realpathSync.native(path.resolve(workspaceRoot))
            allowed = isInside(root, prospectiveRealpath(worktreePath)) && isInside(root, repoRoot) &&
              (probe.isLinkedWorktree
                ? isInside(gitCommonDir, probe.gitDir)
                : isInside(root, gitCommonDir))
          } catch {
            // A containment boundary that cannot be resolved is not safe to use.
          }
          if (!allowed) return failure('worktree-outside-workspace', msg('工作树或共享 Git 目录超出工作区边界。', 'Worktree or shared Git directory is outside workspace bounds.', loc), {
            worktreePath, gitCommonDir, workspaceRoot,
          })
        }
        if (!suffix || records.has(id) || lstat(worktreePath)) {
          return failure('worktree-id-conflict', msg('工作树 ID 无效或已存在。', 'Worktree ID is invalid or already exists.', loc))
        }
        const branchPresent = await branchExists(repoRoot, branch)
        if (gen !== generation) return cleared()
        if (branchPresent) return failure('worktree-id-conflict', msg('工作树 ID 无效或已存在。', 'Worktree ID is invalid or already exists.', loc))
        if (childId !== null && childHistory.has(childId)) return failure('worktree-child-conflict', msg('子代理已绑定工作树。', 'Subagent is already bound to a worktree.', loc))
        ensurePoolIgnore(repoRoot, loc)
        await gitAsync(repoRoot, ['worktree', 'add', '-b', branch, worktreePath, baseCommit])
        if (gen !== generation) return cleared()
        const candidate = path.join(worktreePath, subPath)
        const execCwd = lstat(candidate)?.isDirectory() &&
          isInside(fs.realpathSync.native(worktreePath), fs.realpathSync.native(candidate)) ? candidate : worktreePath
        const time = now()
        const worktree = save({
          id, parentId, childId, batchId, itemIndex, label, repoRoot, gitCommonDir,
          sourceCwd: path.resolve(sourceCwd),
          subPath, worktreePath, execCwd, branch, baseCommit, baseBranch, state: 'active',
          createdAt: time, updatedAt: time, settledAt: null, closedAt: null,
          mergeCommit: null, conflictFiles: [], error: null,
        }, gen)
        if (gen !== generation) return cleared()
        if (childId !== null) children.set(childId, id)
        return { ok: true, worktree }
      })
    } catch (error) {
      return failure('worktree-create-failed', errorText(error))
    }
  }

  function bindChild(worktreeId, childId) {
    const record = get(worktreeId)
    if (!record || !isId(childId) ||
        (childHistory.has(childId) && childHistory.get(childId) !== worktreeId)) return null
    children.set(childId, worktreeId)
    childHistory.set(childId, worktreeId)
    if (record.childIds.includes(childId)) return record
    return update(record, { childIds: [...record.childIds, childId] })
  }

  function rebindChild(id, childId) {
    const record = get(id)
    if (!record || (childId != null && (!isId(childId) ||
        (childHistory.has(childId) && childHistory.get(childId) !== id)))) return null
    children.delete(record.childId)
    if (childId != null) {
      children.set(childId, id)
      childHistory.set(childId, id)
    }
    return update(record, {
      childId: childId ?? null,
      childIds: childId != null ? [...record.childIds, childId] : record.childIds,
    })
  }

  /**
   * Detach one child from its current worktree without closing or deleting the tree.
   * Clears active and historical lookup keys for that child only, so the same childId can
   * later bind a fresh worktree while the old tree stays manageable in worktree_manage.
   * @param {string} childId - Child session id to detach.
   * @returns {object | null} Previous worktree record, or null when unbound.
   */
  function unbindChild(childId) {
    if (!isId(childId)) return null
    const previousId = children.get(childId) ?? childHistory.get(childId) ?? null
    const record = previousId ? get(previousId) : null
    if (record?.batchId) return record
    children.delete(childId)
    childHistory.delete(childId)
    if (!record) return null
    const childIds = record.childIds.filter((id) => id !== childId)
    const nextChildId = record.childId === childId ? null : record.childId
    if (nextChildId === record.childId && childIds.length === record.childIds.length) return record
    return update(record, { childId: nextChildId, childIds })
  }

  function getChildWorktreeMap() {
    return new Map(childHistory)
  }

  function list({ parentId = null, state = null, includeClosed = true } = {}) {
    return [...records.values()].filter((row) => (parentId === null || row.parentId === parentId) &&
      (state === null || state === row.state) && (includeClosed || !CLOSED_STATES.has(row.state)))
      .sort((left, right) => right.createdAt - left.createdAt)
  }

  function isChildLocked(childId) {
    const record = get(childHistory.get(childId))
    if (!record) return { locked: false }
    const { id: worktreeId, state, worktreePath } = record
    const locked = isWorktreeLockedRecord(record) || !worktreePath || !fs.existsSync(worktreePath)
    return locked ? { locked, reason: msg('工作树已合回、关闭或目录已移除。', 'Worktree was merged back, closed, or its directory was removed.'), worktreeId, state }
      : { locked, worktreeId, state }
  }

  function reopenForRetry(id) {
    const record = get(id)
    if (!record || isWorktreeLockedRecord(record) ||
        !['ready_for_review', 'merge_conflict', 'synced'].includes(record.state)) return record
    return update(record, {
      state: 'active', mergeCommit: null,
      lastMergeCommit: record.mergeCommit ?? record.lastMergeCommit ?? null,
      conflictFiles: [], error: null,
    })
  }

  function markReadyForReview(id) {
    const record = get(id)
    if (!record || isWorktreeLockedRecord(record) ||
        !['active', 'ready_for_review'].includes(record.state)) return record
    return update(record, { state: 'ready_for_review', settledAt: now() })
  }

  /**
   * Read a worktree's commits, change summary and one paginated slice of its diff.
   *
   * @param {string} idOrChildId - Worktree ID or bound child ID.
   * @param {{ maxDiffChars?: number, maxCommits?: number, diffOffset?: number,
   *   paths?: string[] | null, statOnly?: boolean }} [options]
   *   `paths` limits the diff to those path specs; `diffOffset` starts a page at that
   *   non-negative character offset; `statOnly` skips patch generation entirely.
   * @returns {Promise<object>} Inspection receipt; existing fields keep their historical meaning and
   *   `changedFiles`, `diffOffset`, `diffTotalChars` and `nextDiffOffset` are added.
   */
  async function inspect(idOrChildId, { maxDiffChars = 16000, maxCommits = 30, diffOffset = 0, paths = null, statOnly = false, locale: optionLocale } = {}) {
    const loc = currentLocale(optionLocale)
    const gen = generation
    const worktree = getByWorktreeOrChild(idOrChildId)
    if (!worktree) return notFound(loc)
    if (!isManagedCheckout(worktree)) return unsafeCheckout(worktree, loc)
    const { worktreePath, baseCommit } = worktree
    try {
      const source = await assertSourceCheckout(worktree, loc)
      if (gen !== generation) return cleared({ worktree })
      if (!source.ok) return source
      if (!worktreeDirectory(worktree, loc)) {
        return { ok: true, worktree, exists: false, headCommit: null, aheadCount: 0, commits: [],
          diffStat: '', diffPatch: '', diffTruncated: false, stagedFiles: [], unstagedFiles: [],
          untrackedFiles: [], dirty: false, changedFiles: [], diffOffset: 0, diffTotalChars: 0, nextDiffOffset: null }
      }
      await assertCheckout(worktree, loc)
      if (gen !== generation) return cleared({ worktree })
      const range = `${baseCommit}..HEAD`
      const commitLimit = Number.isFinite(maxCommits) ? Math.max(0, Math.floor(maxCommits)) : 30
      const diffLimit = Number.isFinite(maxDiffChars) ? Math.max(0, Math.floor(maxDiffChars)) : 16000
      const offset = Number.isFinite(diffOffset) ? Math.max(0, Math.floor(diffOffset)) : 0
      const current = await status(worktreePath)
      if (gen !== generation) return cleared({ worktree })
      const diffArgs = ['diff', '--no-ext-diff', '--no-textconv']
      const pathspec = ['--', ...(Array.isArray(paths) ? paths.filter(isId) : [])]
      const changedFiles = await changedFilesOf(worktreePath, baseCommit, pathspec, diffArgs)
      const slice = statOnly
        ? { diffPatch: '', diffTruncated: false, diffOffset: 0, diffTotalChars: 0, nextDiffOffset: null }
        : slicePatch(await query(worktreePath, ...diffArgs, baseCommit, ...pathspec), offset, diffLimit)
      const headCommit = line(await query(worktreePath, 'rev-parse', 'HEAD'))
      const aheadCount = Number(line(await query(worktreePath, 'rev-list', '--count', range)))
      const commits = commitsOf(await query(worktreePath, 'log', '--format=%H%x1f%h%x1f%s', `--max-count=${commitLimit}`, range))
      const diffStat = await query(worktreePath, ...diffArgs, '--stat', baseCommit, ...pathspec)
      if (gen !== generation) return cleared({ worktree })
      return {
        ok: true, worktree, exists: true,
        headCommit, aheadCount, commits, diffStat,
        ...slice,
        stagedFiles: current.stagedFiles, unstagedFiles: current.unstagedFiles,
        untrackedFiles: current.untrackedFiles, dirty: current.dirty, changedFiles,
      }
    } catch (error) {
      if (gen !== generation) return cleared({ worktree })
      return failure('worktree-inspect-failed', errorText(error), { worktree })
    }
  }

  /**
   * Quickly read the objective review fingerprint of one managed worktree.
   *
   * @param {string} idOrChildId - Worktree ID or bound child ID.
   * @param {{ maxFiles?: number }} [options] - Maximum entries listed in `files`.
   * @returns {{ id: string, branch: string, worktreePath: string, aheadCount: number,
   *   dirty: boolean, fileCount: number, added: number, deleted: number,
   *   files: Array<{ status: string, path: string }>, truncatedFiles: boolean } | null}
   *   Summary, or null for unknown records, missing directories and any failed read.
   *   `files` lists tracked diff entries followed by untracked files with status `??`;
   *   `added`/`deleted` total the tracked diff line counts only (binary entries are null).
   */
  function summarizeChanges(idOrChildId, { maxFiles = 15 } = {}) {
    try {
      const worktree = getByWorktreeOrChild(idOrChildId)
      if (!worktree || !isManagedCheckout(worktree)) return null
      const { id, branch, worktreePath, baseCommit } = worktree
      if (!worktreeDirectory(worktree)) return null
      const current = statusSync(worktreePath)
      const diffArgs = ['diff', '--no-ext-diff', '--no-textconv']
      const changedFiles = changedFilesSync(worktreePath, baseCommit, ['--'], diffArgs)
      // Untracked files are real pending work even though `git diff` cannot see them.
      const pendingFiles = [
        ...changedFiles.map((file) => ({ status: file.status, path: file.path, added: file.added, deleted: file.deleted })),
        ...current.untrackedFiles.map((filename) => ({ status: '??', path: filename, added: null, deleted: null })),
      ]
      const limit = Number.isFinite(maxFiles) ? Math.max(0, Math.floor(maxFiles)) : 15
      const files = pendingFiles.slice(0, limit).map((file) => ({ status: file.status, path: file.path }))
      return {
        id, branch, worktreePath,
        aheadCount: Number(line(querySync(worktreePath, 'rev-list', '--count', `${baseCommit}..HEAD`))),
        dirty: current.dirty,
        fileCount: pendingFiles.length,
        added: changedFiles.reduce((sum, file) => sum + (file.added ?? 0), 0),
        deleted: changedFiles.reduce((sum, file) => sum + (file.deleted ?? 0), 0),
        files,
        truncatedFiles: pendingFiles.length > files.length,
      }
    } catch {
      return null
    }
  }

  /**
   * Queued implementation of merge; sees the record refreshed after earlier writes finish.
   *
   * @param {string} idOrChildId - Worktree ID or bound child ID.
   * @param {{ strategy?: string, commitMessage?: string | null, autoStageDirty?: boolean,
   *   deleteAfterMerge?: boolean, keepReusable?: boolean, callerCwd?: string | null }} [options]
   *   `keepReusable` only applies when `deleteAfterMerge` is false and the worktree is not a batch:
   *   after a successful merge the original worktree and branch are hard-reset in place to the
   *   mainline merge commit and recorded as `synced` so the same child can keep iterating without
   *   a conflict-prone stale base. A failed reset degrades to a merged-but-uncleaned tombstone.
   * @returns {Promise<object>} Merge receipt or a coded failure.
   */
  async function mergeQueued(idOrChildId, { strategy, commitMessage, autoStageDirty, deleteAfterMerge, keepReusable, callerCwd, locale: optionLocale }, gen) {
    const loc = currentLocale(optionLocale)
    let worktree = getByWorktreeOrChild(idOrChildId)
    if (!worktree) return notFound(loc)
    if (!['merge', 'squash', 'ff-only'].includes(strategy)) return failure('worktree-invalid-strategy', msg('未知合并策略。', 'Unknown merge strategy.', loc))
    if (worktree.state === 'active') return failure('worktree-active', msg('活跃工作树尚不能合并。', 'Active worktree cannot be merged yet.', loc), { worktree })
    if (worktree.mergeCommit !== null) {
      const needsCleanup = worktree.state !== 'discarded' && worktree.cleaned === false
      const alreadyMerged = msg('工作树已合回，不要重复合并。', 'Worktree was already merged back; do not merge again.', loc)
      const cleanupHint = msg('请调用 worktree_manage(action: "discard", force: true) 清理残留目录或分支。', 'Call worktree_manage(action: "discard", force: true) to clean up the remaining directory or branch.', loc)
      const message = alreadyMerged + (needsCleanup ? cleanupHint : '')
      return failure('worktree-already-closed', message, { worktree, mergeCommit: worktree.mergeCommit })
    }
    if (isWorktreeLockedRecord(worktree)) {
      return failure('worktree-already-closed', msg('工作树已关闭。', 'Worktree is closed.', loc), { worktree })
    }
    if (!isManagedCheckout(worktree)) return unsafeCheckout(worktree, loc)
    const { repoRoot, worktreePath, branch, baseCommit } = worktree
    const message = commitMessage ?? `Merge worktree ${branch}`
    let autoCommitted = false
    const stale = () => gen !== generation
    try {
      const source = await assertSourceCheckout(worktree, loc)
      if (stale()) return cleared({ worktree })
      if (!source.ok) return source
      const sourceBranch = await assertSourceBranch(worktree, loc)
      if (stale()) return cleared({ worktree })
      if (sourceBranch) return sourceBranch
      const callerCheck = await assertCallerCwd(worktree, callerCwd, loc)
      if (stale()) return cleared({ worktree })
      if (callerCheck) return callerCheck
      if (!worktreeDirectory(worktree, loc)) return failure('worktree-missing', msg('待合并的工作树目录不存在。', 'Worktree directory to merge does not exist.', loc), { worktree })
      await assertCheckout(worktree, loc)
      if (stale()) return cleared({ worktree })
      const checkedOut = await optionalQuery(worktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], 1)
      if (stale()) return cleared({ worktree })
      if (checkedOut !== branch) return failure('worktree-branch-changed', msg('工作树不再检出原隔离分支。', 'Worktree no longer checks out its original isolated branch.', loc), { worktree })
      const dirtyFiles = (await status(worktreePath)).dirtyFiles
      if (stale()) return cleared({ worktree })
      if (dirtyFiles.length && !autoStageDirty) {
        return failure('worktree-dirty', msg('工作树仍有未提交改动。', 'Worktree still has uncommitted changes.', loc), { dirtyFiles, worktree })
      }
      if (!dirtyFiles.length) {
        const ahead = await hasNewCommits(worktreePath, baseCommit)
        if (stale()) return cleared({ worktree })
        if (!ahead) return { ok: true, noop: true, merged: false, autoCommitted, worktree }
      }
      // Check the source before auto-committing too: a refusal should not mutate either checkout.
      const sourceDirty = (await status(repoRoot)).dirtyFiles
      if (stale()) return cleared({ worktree })
      if (sourceDirty.length) return failure('source-repo-dirty', msg('源仓库有未提交改动。', 'Source repository has uncommitted changes.', loc), { dirtyFiles: sourceDirty, worktree })
      const sourceBusy = await sourceOperationInProgress(repoRoot)
      if (stale()) return cleared({ worktree })
      if (sourceBusy) {
        return failure('source-repo-busy', msg('源仓库已有未完成的 Git 操作。', 'Source repository already has an unfinished Git operation.', loc), { worktree })
      }
      if (dirtyFiles.length) {
        const identity = await identityArgs(worktreePath)
        if (stale()) return cleared({ worktree })
        await gitAsync(worktreePath, ['add', '-A'])
        await gitAsync(worktreePath, [...identity, 'commit', '-m', message])
        autoCommitted = true
        if (stale()) return cleared({ worktree, autoCommitted })
        const remaining = (await status(worktreePath)).dirtyFiles
        if (stale()) return cleared({ worktree, autoCommitted })
        if (remaining.length) {
          return failure('worktree-dirty', msg('自动提交后仍有未提交改动。', 'Uncommitted changes remain after auto-commit.', loc), { dirtyFiles: remaining, autoCommitted, worktree })
        }
        const latestSource = await assertSourceCheckout(worktree, loc)
        if (stale()) return cleared({ worktree, autoCommitted })
        if (!latestSource.ok) return { ...latestSource, autoCommitted }
        const latestSourceBranch = await assertSourceBranch(worktree, loc)
        if (stale()) return cleared({ worktree, autoCommitted })
        if (latestSourceBranch) return { ...latestSourceBranch, autoCommitted }
      }
      const latestSourceDirty = (await status(repoRoot)).dirtyFiles
      if (stale()) return cleared({ worktree, autoCommitted })
      if (latestSourceDirty.length) return failure('source-repo-dirty', msg('源仓库有未提交改动。', 'Source repository has uncommitted changes.', loc), {
        dirtyFiles: latestSourceDirty, autoCommitted, worktree,
      })
      const sourceBusyAfter = await sourceOperationInProgress(repoRoot)
      if (stale()) return cleared({ worktree, autoCommitted })
      if (sourceBusyAfter) {
        return failure('source-repo-busy', msg('源仓库已有未完成的 Git 操作。', 'Source repository already has an unfinished Git operation.', loc), { autoCommitted, worktree })
      }
      const repoIdentity = strategy === 'ff-only' ? [] : await identityArgs(repoRoot)
      if (stale()) return cleared({ worktree, autoCommitted })
      let squashStaged = false
      try {
        if (strategy === 'squash') {
          await gitAsync(repoRoot, ['merge', '--squash', branch])
          squashStaged = true
          if ((await status(repoRoot)).stagedFiles.length) {
            await gitAsync(repoRoot, [...repoIdentity, 'commit', '-m', message])
          }
        } else if (strategy === 'ff-only') {
          await gitAsync(repoRoot, ['merge', '--ff-only', branch])
        } else {
          await gitAsync(repoRoot, [...repoIdentity, 'merge', '--no-ff', branch, '-m', message])
        }
      } catch (error) {
        const conflictOutput = await query(repoRoot, 'diff', '--name-only', '--diff-filter=U', '-z')
        const conflictFiles = [...new Set(conflictOutput.split('\0').filter(Boolean))]
        const detail = errorText(error)
        let rollbackError = null
        try {
          if (strategy === 'squash' && (squashStaged || conflictFiles.length)) await gitAsync(repoRoot, ['reset', '--merge'])
          else if (strategy !== 'squash' && (await sourceOperationInProgress(repoRoot))) await gitAsync(repoRoot, ['merge', '--abort'])
        } catch (rollback) {
          rollbackError = errorText(rollback)
        }
        if (conflictFiles.length) worktree = update(worktree, { state: 'merge_conflict', conflictFiles, error: detail }, gen)
        return failure(conflictFiles.length ? 'merge-conflict' : 'worktree-merge-failed',
          rollbackError ? `${detail}\n${msg('源仓回退失败：', 'Source repository rollback failed: ', loc)}${rollbackError}` : detail,
          { conflictFiles, worktreePath, branch, worktree, autoCommitted, ...(rollbackError && { rollbackError }) })
      }
      const mergeCommit = line(await query(repoRoot, 'rev-parse', 'HEAD'))
      if (!deleteAfterMerge && keepReusable && !worktree.batchId) {
        // Realign the original checkout in place. Never leave a half-synced record behind:
        // if the reset fails the mainline merge is still recorded as a merged tombstone.
        try {
          await gitAsync(worktreePath, ['reset', '--hard', mergeCommit])
        } catch (error) {
          const detail = errorText(error)
          worktree = update(worktree, {
            mergeCommit, lastMergeCommit: mergeCommit, state: 'merged', cleaned: false,
            closedAt: now(), error: detail,
          }, gen)
          return failure('worktree-sync-failed', detail,
            { merged: true, cleaned: false, mergeCommit, autoCommitted, worktree })
        }
        worktree = update(worktree, {
          baseCommit: mergeCommit, mergeCommit, lastMergeCommit: mergeCommit, state: 'synced',
          cleaned: false, closedAt: null, conflictFiles: [], error: null,
        }, gen)
        return { ok: true, merged: true, cleaned: false, reusable: true, mergeCommit, autoCommitted, worktree }
      }
      worktree = update(worktree, { mergeCommit, cleaned: false, conflictFiles: [], error: null }, gen)
      if (deleteAfterMerge) {
        try {
          await removeWorktree(worktree, false, run, loc)
          // A squash commit is a fresh single-parent commit on the mainline, so the managed
          // branch is never an ancestor of HEAD and `git branch -d` always refuses it. Only
          // after the mainline commit exists and the directory is gone, force-delete that
          // squash branch; merge and ff-only keep the strict ancestor check of `-d`.
          if (await branchExists(repoRoot, branch)) {
            await run(repoRoot, ['branch', strategy === 'squash' ? '-D' : '-d', '--', branch])
          }
        } catch (error) {
          return cleanFailure(worktree, error, { merged: true, cleaned: false, mergeCommit, autoCommitted }, gen)
        }
      }
      worktree = update(worktree, { state: 'merged', cleaned: deleteAfterMerge, closedAt: now() }, gen)
      return { ok: true, merged: true, cleaned: deleteAfterMerge, mergeCommit, autoCommitted, worktree }
    } catch (error) {
      if (stale()) return cleared({ worktree, autoCommitted })
      return failure('worktree-merge-failed', errorText(error), { worktree, autoCommitted })
    }
  }

  /**
   * Review-merge a worktree into its source checkout. Mutations are queued per Git common directory.
   *
   * @param {string} idOrChildId - Worktree or bound child ID.
   * @param {{ strategy?: string, commitMessage?: string | null, autoStageDirty?: boolean,
   *   deleteAfterMerge?: boolean, keepReusable?: boolean, callerCwd?: string | null }} [options]
   * @returns {Promise<object>} Merge receipt, coded failure, or `worktree-cleared` when the manager was cleared.
   */
  async function merge(idOrChildId, options = {}) {
    const { strategy = 'merge', commitMessage = null, autoStageDirty = false,
      deleteAfterMerge = true, keepReusable = false, callerCwd = null, locale: optionLocale } = options
    const loc = currentLocale(optionLocale)
    const initial = getByWorktreeOrChild(idOrChildId)
    if (!initial) return notFound(loc)
    const gen = generation
    const key = await recordQueueKey(initial)
    return enqueueRepo(key, async () => {
      if (gen !== generation) return cleared()
      const result = await mergeQueued(idOrChildId, {
        strategy, commitMessage, autoStageDirty, deleteAfterMerge, keepReusable, callerCwd,
      }, gen)
      return gen === generation ? result : cleared()
    })
  }

  async function discardQueued(idOrChildId, force, gen, optionLocale) {
    const loc = currentLocale(optionLocale)
    const worktree = getByWorktreeOrChild(idOrChildId)
    if (!worktree) return notFound(loc)
    if (worktree.state === 'discarded') return { ok: true, discarded: true, worktree }
    if (worktree.state === 'active' && !force) return failure('worktree-active', msg('活跃工作树必须显式强制丢弃。', 'Active worktree requires explicit force to discard.', loc), { worktree })
    if (!isManagedCheckout(worktree)) return unsafeCheckout(worktree, loc)
    const { repoRoot, worktreePath, branch, baseCommit, mergeCommit } = worktree
    const stale = () => gen !== generation
    try {
      const source = await assertSourceCheckout(worktree, loc)
      if (stale()) return cleared({ worktree })
      if (!source.ok) return source
      const directory = worktreeDirectory(worktree, loc)
      if (directory) {
        await assertCheckout(worktree, loc)
        if (stale()) return cleared({ worktree })
        if (!force) {
          const { dirtyFiles } = await status(worktreePath)
          if (stale()) return cleared({ worktree })
          if (dirtyFiles.length) return failure('worktree-dirty', msg('工作树仍有未提交改动。', 'Worktree still has uncommitted changes.', loc), { dirtyFiles, worktree })
        }
      }
      // A synced checkout is reusable; a new commit made there without reopening must
      // still be treated as unmerged work, exactly like any other retained tree.
      if (!force && (!mergeCommit || worktree.state === 'synced')) {
        // Check the actual worktree tip as well as the original branch before any deletion.
        const refs = []
        if (await branchExists(repoRoot, branch)) refs.push(branch)
        if (stale()) return cleared({ worktree })
        if (directory) {
          refs.push(line(await query(worktreePath, 'rev-parse', 'HEAD')))
          if (stale()) return cleared({ worktree })
        }
        let unmerged = false
        for (const ref of refs) {
          const ahead = await hasNewCommits(repoRoot, baseCommit, ref)
          if (stale()) return cleared({ worktree })
          if (!ahead) continue
          const ancestor = await isAncestor(repoRoot, ref, 'HEAD')
          if (stale()) return cleared({ worktree })
          if (!ancestor) {
            unmerged = true
            break
          }
        }
        if (unmerged) {
          return failure('worktree-unmerged', msg('工作树仍有未合并提交，必须显式强制丢弃。', 'Worktree still has unmerged commits; explicit force is required to discard.', loc), { worktree })
        }
      }
      if (stale()) return cleared({ worktree })
      await removeWorktree(worktree, force, run, loc)
      if (await branchExists(repoRoot, branch)) await run(repoRoot, ['branch', '-D', '--', branch])
      return { ok: true, discarded: true, worktree: update(worktree, {
        state: 'discarded', closedAt: now(), error: null, ...(mergeCommit !== null && { cleaned: true }),
      }, gen) }
    } catch (error) {
      if (stale()) return cleared({ worktree })
      return cleanFailure(worktree, error, { discarded: false }, gen)
    }
  }

  /**
   * Discard a worktree and delete its managed branch. Queued per Git common directory.
   *
   * @param {string} idOrChildId - Worktree or bound child ID.
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<object>} Discard receipt, coded failure, or `worktree-cleared`.
   */
  async function discard(idOrChildId, { force = false, locale: optionLocale } = {}) {
    const loc = currentLocale(optionLocale)
    const initial = getByWorktreeOrChild(idOrChildId)
    if (!initial) return notFound(loc)
    const gen = generation
    const key = await recordQueueKey(initial)
    return enqueueRepo(key, async () => {
      if (gen !== generation) return cleared()
      const result = await discardQueued(idOrChildId, force, gen, loc)
      return gen === generation ? result : cleared()
    })
  }

  /**
   * Queued implementation of syncToHead.
   *
   * Call this before waking a `synced` child with another `send_message`: the mainline may have
   * received unrelated commits after the previous merge. Any uncommitted change or new unmerged
   * commit is refused so user work is never overwritten. Other states are left untouched.
   *
   * @param {string} idOrChildId - Worktree ID or bound child ID.
   * @returns {Promise<{ ok: true, synced: boolean, skipped?: boolean, headCommit?: string, worktree: object } |
   *   { ok: false, code: string, message: string, worktree?: object, dirtyFiles?: string[] }>} Sync receipt or coded failure.
   */
  async function syncQueued(idOrChildId, gen, optionLocale) {
    const loc = currentLocale(optionLocale)
    let worktree = getByWorktreeOrChild(idOrChildId)
    if (!worktree) return notFound(loc)
    if (worktree.state !== 'synced' || worktree.batchId || isWorktreeLockedRecord(worktree)) {
      return { ok: true, synced: false, skipped: true, worktree }
    }
    if (!isManagedCheckout(worktree)) return unsafeCheckout(worktree, loc)
    const { repoRoot, worktreePath } = worktree
    const stale = () => gen !== generation
    try {
      const source = await assertSourceCheckout(worktree, loc)
      if (stale()) return cleared({ worktree })
      if (!source.ok) return source
      if (!worktreeDirectory(worktree, loc)) return failure('worktree-missing', msg('待对齐的工作树目录不存在。', 'Worktree directory to align does not exist.', loc), { worktree })
      await assertCheckout(worktree, loc)
      if (stale()) return cleared({ worktree })
      const dirtyFiles = (await status(worktreePath)).dirtyFiles
      if (stale()) return cleared({ worktree })
      if (dirtyFiles.length) {
        return failure('worktree-dirty', msg('保留工作树存在未提交改动，已拒绝自动对齐主线。', 'Retained worktree has uncommitted changes; automatic alignment to mainline refused.', loc), { dirtyFiles, worktree })
      }
      const headCommit = line(await query(worktreePath, 'rev-parse', 'HEAD'))
      if (stale()) return cleared({ worktree })
      const ahead = await hasNewCommits(repoRoot, worktree.baseCommit, headCommit)
      if (stale()) return cleared({ worktree })
      if (ahead) {
        return failure('worktree-unmerged', msg('保留工作树存在未合回提交，已拒绝自动对齐主线。', 'Retained worktree has unmerged commits; automatic alignment to mainline refused.', loc), { worktree })
      }
      const currentHead = line(await query(repoRoot, 'rev-parse', 'HEAD'))
      if (stale()) return cleared({ worktree })
      if (currentHead === worktree.baseCommit && currentHead === headCommit) {
        return { ok: true, synced: false, headCommit: currentHead, worktree }
      }
      await gitAsync(worktreePath, ['reset', '--hard', currentHead])
      worktree = update(worktree, {
        baseCommit: currentHead, mergeCommit: currentHead, lastMergeCommit: currentHead, error: null,
      }, gen)
      return { ok: true, synced: true, headCommit: currentHead, worktree }
    } catch (error) {
      if (stale()) return cleared({ worktree })
      return failure('worktree-sync-failed', errorText(error), { worktree })
    }
  }

  /**
   * Fast-forward a clean, already-merged reusable worktree to mainline HEAD. Queued per repository.
   *
   * @param {string} idOrChildId - Worktree or bound child ID.
   * @returns {Promise<object>} Sync receipt, coded failure, or `worktree-cleared`.
   */
  async function syncToHead(idOrChildId, { locale: optionLocale } = {}) {
    const loc = currentLocale(optionLocale)
    const initial = getByWorktreeOrChild(idOrChildId)
    if (!initial) return notFound(loc)
    const gen = generation
    const key = await recordQueueKey(initial)
    return enqueueRepo(key, async () => {
      if (gen !== generation) return cleared()
      const result = await syncQueued(idOrChildId, gen, loc)
      return gen === generation ? result : cleared()
    })
  }

  async function pruneQueued(repoRoot, dryRun, gen, optionLocale) {
    const loc = currentLocale(optionLocale)
    const stale = () => gen !== generation
    try {
      const { owner, pool } = poolPaths(repoRoot)
      assertDirectory(owner, loc)
      const poolExists = assertDirectory(pool, loc)
      const protectedPaths = new Set(list().filter((row) => PROTECTED_STATES.has(row.state) && isManagedCheckout(row))
        .map((row) => pathKey(row.worktreePath)))
      const entries = await gitWorktrees(repoRoot)
      if (stale()) return cleared()
      const registered = new Map(entries.map((entry) => [pathKey(entry.path), entry]))
      const inPool = (filename) => pathKey(path.dirname(filename)) === pathKey(pool)
      const eligible = (filename) => inPool(filename) && !protectedPaths.has(pathKey(filename))
      const missingWorktrees = entries.filter((entry) => entry.prunable && eligible(entry.path) && !lstat(entry.path))
      const loose = (poolExists ? fs.readdirSync(pool, { withFileTypes: true }) : [])
        .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
        .map((entry) => path.join(pool, entry.name))
        .filter((filename) => eligible(filename) && !registered.has(pathKey(filename)))
      const orphans = [...loose, ...missingWorktrees.map((entry) => entry.path)].sort()
      const result = { ok: true, dryRun, repoRoot, orphans, prunedWorktrees: [], prunedBranches: [], errors: [] }
      if (stale()) return cleared()
      if (dryRun) return result
      const note = (filename, error) => result.errors.push({ path: filename, message: errorText(error) })
      const branchCandidates = new Set()
      // `git worktree prune` is repository-wide; never let it touch unrelated or protected entries.
      const allowedPrunable = new Set(missingWorktrees.map((entry) => pathKey(entry.path)))
      if (!entries.some((entry) => entry.prunable && !allowedPrunable.has(pathKey(entry.path)))) {
        try {
          await gitAsync(repoRoot, ['worktree', 'prune'])
          const remaining = new Set((await gitWorktrees(repoRoot)).map((entry) => pathKey(entry.path)))
          if (stale()) return cleared()
          for (const entry of missingWorktrees) {
            if (remaining.has(pathKey(entry.path))) continue
            result.prunedWorktrees.push(entry.path)
            if (entry.branch) branchCandidates.add(entry.branch)
          }
        } catch (error) {
          if (stale()) return cleared()
          note(pool, error)
        }
      } else if (missingWorktrees.length) {
        note(pool, new Error(msg('Git 清理会影响池外或受保护的登记项，已跳过。', 'Git prune would affect entries outside the pool or protected entries and was skipped.', loc)))
      }
      for (const filename of loose) {
        if (stale()) return cleared()
        try {
          if (!assertDirectory(filename, loc)) continue
          // An independently owned checkout is not a disposable orphan.
          if (lstat(path.join(filename, '.git'))) throw new Error(msg('目录含 Git 元数据，拒绝自动清理。', 'Directory contains Git metadata; automatic cleanup refused.', loc))
          const registeredNow = (await gitWorktrees(repoRoot)).some((row) => pathKey(row.path) === pathKey(filename))
          if (stale()) return cleared()
          if (registeredNow) continue
          fs.rmSync(filename, { recursive: true, force: false })
          result.prunedWorktrees.push(filename)
          branchCandidates.add(`${WORKTREE_BRANCH_PREFIX}${path.basename(filename)}`)
        } catch (error) {
          if (stale()) return cleared()
          note(filename, error)
        }
      }
      for (const branch of branchCandidates) {
        if (stale()) return cleared()
        if (!branch.startsWith(WORKTREE_BRANCH_PREFIX)) continue
        try {
          const exists = await branchExists(repoRoot, branch)
          if (stale()) return cleared()
          if (!exists) continue
          const checkedOut = (await gitWorktrees(repoRoot)).some((row) => row.branch === branch)
          if (stale()) return cleared()
          if (checkedOut) continue
          await gitAsync(repoRoot, ['branch', '-D', '--', branch])
          result.prunedBranches.push(branch)
        } catch (error) {
          if (stale()) return cleared()
          note(branch, error)
        }
      }
      if (stale()) return cleared()
      return result
    } catch (error) {
      if (stale()) return cleared()
      return failure('worktree-prune-failed', errorText(error))
    }
  }

  /**
   * Remove eligible orphaned worktree directories and branches. Queued per Git common directory.
   *
   * @param {{ repoRoot?: string, dryRun?: boolean }} [options]
   * @returns {Promise<object>} Prune report, coded failure, or `worktree-cleared`.
   */
  async function prune(options = {}) {
    const { repoRoot, dryRun = false, locale: optionLocale } = options
    const loc = currentLocale(optionLocale)
    const gen = generation
    let probe
    try {
      probe = await probeGitRepo(repoRoot, loc)
    } catch (error) {
      if (gen !== generation) return cleared()
      return failure('worktree-prune-failed', errorText(error))
    }
    if (gen !== generation) return cleared()
    if (!probe.isGit) return failure('not-git-repo', msg('清理目录不在 Git 工作树内。', 'Cleanup directory is not inside a Git worktree.', loc))
    return enqueueRepo(repoKey(probe.gitCommonDir), async () => {
      if (gen !== generation) return cleared()
      const result = await pruneQueued(probe.repoRoot, dryRun, gen, loc)
      return gen === generation ? result : cleared()
    })
  }

  function clear() {
    generation += 1
    records.clear()
    children.clear()
    childHistory.clear()
  }

  return { create, probeGitRepo, rebindChild, bindChild, unbindChild, get, getByChild, getByWorktreeOrChild, list, summarizeChanges,
    isChildLocked,
    getChildWorktreeMap, exportRecords, hydrateRecords, markReadyForReview, reopenForRetry,
    inspect, merge, syncToHead, discard, prune, clear }
}
