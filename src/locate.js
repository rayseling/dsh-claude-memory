/**
 * Shared async filesystem helpers, repository root discovery, and bounded
 * readers used by every memory source. Nothing here imports the harness.
 *
 * Source-specific helpers live under `./sources/`; Claude Code's original
 * exports remain re-exported here to preserve the `./locate` subpath contract.
 * @module dsh-claude-memory/locate
 */

import { constants } from 'node:fs'
import { lstat, open, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/**
 * Whether a filesystem error means the path is simply not there. Every other
 * failure (EACCES, EIO, ELOOP, ...) says nothing about what exists and is
 * passed on, so a caller never mistakes "cannot look" for "absent".
 * @param {unknown} error - error thrown by `node:fs`.
 * @returns {boolean} true for `ENOENT` and `ENOTDIR`.
 */
export function isAbsence(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
}

/**
 * @param {string} path
 * @returns {Promise<import('node:fs').Stats | undefined>} stats, or undefined when the path is absent.
 */
export async function statOrAbsent(path) {
  try {
    return await stat(path)
  } catch (error) {
    if (isAbsence(error)) return undefined
    throw error
  }
}

/**
 * @param {string} path
 * @returns {Promise<import('node:fs').Stats | undefined>} link stats without following symlinks, or undefined when absent.
 */
export async function lstatOrAbsent(path) {
  try {
    return await lstat(path)
  } catch (error) {
    if (isAbsence(error)) return undefined
    throw error
  }
}

/**
 * Create an error representing a file or directory identity mismatch between
 * canonical-path verification and the opened file descriptor.
 * @param {string} path
 * @returns {Error & { code: string }}
 */
export function identityError(path) {
  return Object.assign(new Error(`path identity changed during verification: ${path}`), { code: 'EIDENTITY' })
}

/**
 * Read at most `maxBytes + 1` bytes from an already-open file handle.
 * @param {import('node:fs/promises').FileHandle} handle
 * @param {number} maxBytes
 * @returns {Promise<{ buffer: Buffer, partial: boolean }>}
 */
async function readHandlePrefix(handle, maxBytes) {
  const budget = maxBytes + 1
  const buffer = Buffer.alloc(budget)
  // A read may return fewer bytes than asked without reaching the end.
  let filled = 0
  while (filled < budget) {
    const { bytesRead } = await handle.read(buffer, filled, budget - filled, filled)
    if (bytesRead === 0) break
    filled += bytesRead
  }
  const slice = buffer.subarray(0, filled)
  return { buffer: slice, partial: slice.length === budget }
}
/**
 * @param {string} path
 * @returns {Promise<string | undefined>} file text, or undefined when the path is absent.
 */
export async function readOrAbsent(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (isAbsence(error)) return undefined
    throw error
  }
}

/**
 * @param {string} path
 * @returns {Promise<string | undefined>} canonical real path, or undefined when the path is absent.
 */
export async function realpathOrAbsent(path) {
  try {
    return await realpath(path)
  } catch (error) {
    if (isAbsence(error)) return undefined
    throw error
  }
}

/**
 * @param {string} path
 * @returns {Promise<import('node:fs').Dirent[] | undefined>} directory entries, or undefined when absent or not a directory.
 */
export async function readdirOrAbsent(path) {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch (error) {
    if (isAbsence(error)) return undefined
    throw error
  }
}

/**
 * Whether `candidate` equals `root` or sits strictly inside it. Both arguments
 * should already be resolved (and canonicalized when checking symlink bounds).
 * @param {string} candidate
 * @param {string} root
 * @returns {boolean}
 */
export function isWithin(candidate, root) {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * Locale-independent code-unit comparison for deterministic sorting.
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
export function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Nearest ancestor of `start` (inclusive) holding a `.git` entry.
 * @param {string} start - absolute directory to walk up from.
 * @returns {Promise<{ root: string, isFile: boolean, path: string } | undefined>} the
 *   repository root, whether `.git` is a file (linked worktree or separate git dir) or a directory, and the entry path.
 */
export async function findGitEntry(start) {
  let dir = resolve(start)
  for (;;) {
    const candidate = join(dir, '.git')
    const info = await statOrAbsent(candidate)
    if (info !== undefined) return { root: dir, isFile: info.isFile(), path: candidate }
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/**
 * Git directory named by a `.git` file (`gitdir: <path>`), absolute.
 * @param {string} gitFile - path of the `.git` file.
 * @returns {Promise<string | undefined>} the git directory, or undefined when the file names none.
 */
async function gitdirOf(gitFile) {
  const text = await readOrAbsent(gitFile)
  if (text === undefined) return undefined
  const match = /^gitdir:\s*(.+)$/m.exec(text)
  if (match === null) return undefined
  const raw = match[1].trim()
  return isAbsolute(raw) ? raw : resolve(dirname(gitFile), raw)
}

/**
 * Whether `<realCommon>/config` marks the repository bare or points
 * `core.worktree` somewhere other than `expectedRoot`. An absent config file
 * is treated as a standard non-bare layout.
 */
async function hasNonMatchingWorktreeConfig(realCommon, expectedRoot) {
  const configText = await readOrAbsent(join(realCommon, 'config'))
  if (configText === undefined) return false
  let inCore = false
  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[')) {
      inCore = /^\[core\]$/i.test(line)
      continue
    }
    if (!inCore) continue
    const match = /^([A-Za-z0-9-]+)\s*=\s*(.+)$/.exec(line)
    if (match === null) continue
    const key = match[1].toLowerCase()
    const value = match[2].replace(/\s+[#;].*$/, '').trim().replace(/^"(.*)"$/, '$1')
    if (key === 'bare' && /^(?:true|yes|on|1)$/i.test(value)) return true
    if (key === 'worktree' && value !== '') {
      const target = isAbsolute(value) ? value : resolve(realCommon, value)
      if (await realpathOrAbsent(target) !== expectedRoot) return true
    }
  }
  return false
}

/**
 * Main repository root for a linked worktree's `.git` file, resolved via git's
 * `<gitdir>/commondir`. A main repository using `--separate-git-dir` (whose
 * common dir is not literally named `.git` or declares a different
 * `core.worktree`) or a bare repository has no derivable root, and a `.git`
 * file that is itself a separate git directory is not a worktree. Rejects
 * symlinked `.git` entries and requires the canonical `gitdir` to sit directly
 * under `<commondir>/worktrees/` with a `gitdir` file pointing back to
 * `gitFile`, so an untrusted directory cannot redirect reads to an arbitrary
 * repository on disk.
 * @param {string} gitFile - path of the `.git` file.
 * @returns {Promise<string | undefined>} the main repository root, or undefined when none can be derived.
 */
export async function mainRootOfWorktree(gitFile) {
  const gitFileInfo = await lstatOrAbsent(gitFile)
  if (gitFileInfo === undefined || !gitFileInfo.isFile()) return undefined
  const gitdir = await gitdirOf(gitFile)
  if (gitdir === undefined) return undefined
  const [realGitFile, realGitdir] = await Promise.all([
    realpathOrAbsent(gitFile),
    realpathOrAbsent(gitdir),
  ])
  if (realGitFile === undefined || realGitdir === undefined) return undefined
  const commondirText = await readOrAbsent(join(realGitdir, 'commondir'))
  if (commondirText === undefined) return undefined
  const raw = commondirText.trim()
  if (raw === '') return undefined
  const common = isAbsolute(raw) ? raw : resolve(realGitdir, raw)
  const realCommon = await realpathOrAbsent(common)
  if (realCommon === undefined || realCommon === realGitdir) return undefined
  if (!realCommon.endsWith(`${sep}.git`)) return undefined
  if (dirname(realGitdir) !== join(realCommon, 'worktrees')) return undefined
  const backText = await readOrAbsent(join(realGitdir, 'gitdir'))
  if (backText === undefined) return undefined
  const backRaw = backText.trim()
  if (backRaw === '') return undefined
  const backPath = isAbsolute(backRaw) ? backRaw : resolve(realGitdir, backRaw)
  if (await realpathOrAbsent(backPath) !== realGitFile) return undefined
  const candidateRoot = dirname(realCommon)
  if (await hasNonMatchingWorktreeConfig(realCommon, candidateRoot)) return undefined
  return candidateRoot
}

/**
 * Project roots that may own `cwd`, most specific first: the enclosing
 * repository (a linked worktree's own path first, then its main repository),
 * then `cwd` itself. Tried as given and as its real path so a session entered
 * through a symbolic link still finds the repository behind it.
 * @param {string} cwd - absolute session working directory.
 * @returns {Promise<string[]>} distinct absolute candidates in lookup order.
 */
export async function projectRoots(cwd) {
  const given = resolve(cwd)
  const real = (await realpathOrAbsent(given)) ?? given
  const roots = []
  for (const start of new Set([given, real])) {
    const git = await findGitEntry(start)
    if (git !== undefined) {
      roots.push(git.root)
      if (git.isFile) {
        const main = await mainRootOfWorktree(git.path)
        if (main !== undefined) roots.push(main)
      }
    }
    roots.push(start)
  }
  return [...new Set(roots)]
}

/**
 * Decode the longest prefix of `buffer` that is complete UTF-8, dropping at
 * most the three bytes of one unfinished trailing sequence.
 * @param {Buffer} buffer - bytes read from the file.
 * @returns {string} the decoded prefix.
 */
export function decodeCompletePrefix(buffer) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for (let end = buffer.length; end >= 0 && end >= buffer.length - 3; end -= 1) {
    try {
      return decoder.decode(buffer.subarray(0, end))
    } catch {
      // The tail splits a multibyte sequence; drop one more byte.
    }
  }
  return new TextDecoder('utf-8').decode(buffer)
}

/**
 * Read at most `maxBytes + 1` bytes from `path` so the caller can tell whether
 * the file continued past `maxBytes`.
 * @param {string} path
 * @param {number} maxBytes
 * @returns {Promise<{ buffer: Buffer, partial: boolean }>}
 */
export async function readPrefix(path, maxBytes) {
  const handle = await open(path, 'r')
  try {
    return await readHandlePrefix(handle, maxBytes)
  } finally {
    await handle.close()
  }
}

/**
 * Bound an index to the first `maxLines` lines or the first `maxChars` UTF-16
 * code units, whichever comes first. A cut lands on the last line end before
 * the limit when there is one; otherwise the first line's longest prefix that
 * does not split a surrogate pair.
 * @param {string} text - index content, possibly already a prefix of the file.
 * @param {{ maxLines: number, maxChars: number }} limits - positive integer caps.
 * @returns {{ text: string, truncated: boolean }} the bounded text and whether anything was cut.
 */
export function truncateIndex(text, { maxLines, maxChars }) {
  const lines = text.split('\n')
  const lineCount = text.endsWith('\n') ? lines.length - 1 : lines.length
  let out = lineCount > maxLines ? lines.slice(0, maxLines).join('\n') : text
  let truncated = lineCount > maxLines
  if (out.length > maxChars) {
    out = out.slice(0, maxChars)
    const newline = out.lastIndexOf('\n')
    if (newline > 0) {
      out = out.slice(0, newline)
    } else {
      const last = out.charCodeAt(out.length - 1)
      if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1)
    }
    truncated = true
  }
  return { text: out, truncated }
}

/**
 * Bound `text` to at most `maxBytes` UTF-8 bytes on a complete character
 * boundary, cutting back to the last line end when one exists.
 * @param {string} text
 * @param {number} maxBytes
 * @returns {{ text: string, truncated: boolean }}
 */
export function truncateBytes(text, maxBytes) {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 }
  const raw = Buffer.from(text, 'utf8')
  if (raw.length <= maxBytes) return { text, truncated: false }
  let out = decodeCompletePrefix(raw.subarray(0, maxBytes))
  const newline = out.lastIndexOf('\n')
  if (newline > 0) out = out.slice(0, newline)
  return { text: out, truncated: true }
}

/**
 * Decode a complete UTF-8 buffer and strip a single leading UTF-8 BOM so full
 * reads match `TextDecoder('utf-8')` used by {@link decodeCompletePrefix} on
 * truncated reads.
 */
function decodeUtf8(buffer) {
  const text = buffer.toString('utf8')
  return text.startsWith('\uFEFF') ? text.slice(1) : text
}

/**
 * Read a bounded prefix of a file and apply {@link truncateIndex}. At most
 * `3 * maxChars + 1` bytes leave the disk (a UTF-16 code unit needs at most
 * three UTF-8 bytes).
 * @param {string} path
 * @param {{ maxLines: number, maxChars: number }} limits - positive integer caps.
 * @returns {Promise<{ text: string, truncated: boolean }>}
 */
export async function readIndex(path, limits) {
  const { buffer, partial } = await readPrefix(path, 3 * limits.maxChars)
  const decoded = partial ? decodeCompletePrefix(buffer) : decodeUtf8(buffer)
  const bounded = truncateIndex(decoded, limits)
  // A window that stops mid-file cannot vouch for its last line.
  if (partial && !bounded.truncated) {
    const newline = bounded.text.lastIndexOf('\n')
    return { text: newline > 0 ? bounded.text.slice(0, newline) : bounded.text, truncated: true }
  }
  return bounded
}

/**
 * Read at most `maxBytes` UTF-8 bytes from a file on a complete character
 * boundary, cutting back to the last line end when truncated.
 * @param {string} path
 * @param {number} maxBytes - positive integer cap.
 * @returns {Promise<{ text: string, truncated: boolean }>}
 */
export async function readBoundedUtf8(path, maxBytes) {
  const { buffer, partial } = await readPrefix(path, maxBytes)
  if (!partial) return { text: decodeUtf8(buffer), truncated: false }
  const decoded = decodeCompletePrefix(buffer.subarray(0, maxBytes))
  const newline = decoded.lastIndexOf('\n')
  return { text: newline > 0 ? decoded.slice(0, newline) : decoded, truncated: true }
}

/**
 * Open a canonical regular file without following a final symlink (`O_NOFOLLOW`),
 * verify through `fstat` that it is still a regular file matching `expected`,
 * and read at most `maxBytes` UTF-8 bytes on a complete character boundary.
 * @param {string} realPath - previously verified canonical file path.
 * @param {number} maxBytes - positive integer cap.
 * @param {{ dev: number, ino: number }} expected - `lstat` identity recorded during discovery.
 * @returns {Promise<{ text: string, truncated: boolean }>}
 */
export async function readVerifiedBoundedUtf8(realPath, maxBytes, expected) {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
  const handle = await open(realPath, flags)
  let buffer
  let partial
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.dev !== expected.dev || info.ino !== expected.ino) {
      throw identityError(realPath)
    }
    ;({ buffer, partial } = await readHandlePrefix(handle, maxBytes))
  } finally {
    await handle.close()
  }
  if (!partial) return { text: decodeUtf8(buffer), truncated: false }
  const decoded = decodeCompletePrefix(buffer.subarray(0, maxBytes))
  const newline = decoded.lastIndexOf('\n')
  return { text: newline > 0 ? decoded.slice(0, newline) : decoded, truncated: true }
}

/**
 * Open a canonical directory without following a final symlink and verify
 * through `fstat` that its identity still matches `expected`.
 * @param {string} realDir
 * @param {{ dev: number, ino: number }} expected
 * @returns {Promise<void>}
 */
export async function verifyDirectoryIdentity(realDir, expected) {
  const flags = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0)
  const handle = await open(realDir, flags)
  try {
    const info = await handle.stat()
    if (!info.isDirectory() || info.dev !== expected.dev || info.ino !== expected.ino) {
      throw identityError(realDir)
    }
  } finally {
    await handle.close()
  }
}

export { locateMemoryIndex, renderIndexMessage, renderWithdrawnMessage, slugOf } from './sources/claude.js'
