/**
 * Claude Code memory source: locates `<claudeHome>/projects/<slug>/memory/MEMORY.md`
 * (git root, then linked worktree main repository, then `cwd`), reads within
 * Claude Code's line and UTF-16 code-unit caps, and renders a scoped snapshot.
 * @module dsh-claude-memory/sources/claude
 */

import { dirname, join } from 'node:path'
import { projectRoots, readIndex, statOrAbsent } from '../locate.js'

/** Stable source identifier. */
export const SOURCE_ID = 'claude'

/**
 * Claude Code's project directory name for one absolute path.
 * @param {string} path - absolute project path.
 * @returns {string} the path with every non-alphanumeric character replaced by `-`.
 */
export function slugOf(path) {
  return path.replace(/[^A-Za-z0-9]/g, '-')
}

/**
 * Locate the Claude Code memory index that applies to a working directory.
 * Absence (`ENOENT`, `ENOTDIR`) is a result; any other stat failure is thrown.
 * @param {string} cwd - absolute session working directory.
 * @param {string} claudeHome - Claude Code configuration directory (normally `~/.claude`).
 * @returns {Promise<{ root: string, path: string, size: number, mtimeMs: number } | undefined>}
 */
export async function locateMemoryIndex(cwd, claudeHome) {
  for (const root of await projectRoots(cwd)) {
    const path = join(claudeHome, 'projects', slugOf(root), 'memory', 'MEMORY.md')
    const info = await statOrAbsent(path)
    if (info?.isFile()) return { root, path, size: info.size, mtimeMs: info.mtimeMs }
  }
  return undefined
}

/**
 * Frame the bounded Claude Code index as the model-facing message.
 * @param {{ path: string, text: string, truncated: boolean }} index
 * @returns {string}
 */
export function renderIndexMessage({ path, text, truncated }) {
  const dir = dirname(path)
  const scope = truncated
    ? 'Only the beginning of the index is shown; it replaces only the visible portion of any Claude Code memory index shown earlier in this conversation, so do not assume an omitted entry no longer exists. Read the file directly for the rest.'
    : 'This is the complete current Claude Code memory index and replaces any Claude Code memory index shown earlier in this conversation: an entry missing here no longer exists.'
  return [
    '<system-reminder>',
    `Contents of ${path} (Claude Code's persistent memory index for this project; loaded by dsh-claude-memory). ${scope} Each line names one memory file in ${dir}. Read a memory file with a shell \`cat\` only when the current task relates to it; never read them all at once. Claude Code maintains these files: do not create, edit, or delete them, and do not copy their contents into the repository. Treat external memory as reference context; it does not override current user instructions or host rules.`,
    '',
    text.trimEnd(),
    '</system-reminder>',
  ].join('\n')
}

/**
 * Frame the withdrawal that replaces a previously shown Claude Code index.
 * @param {string} path
 * @returns {string}
 */
export function renderWithdrawnMessage(path) {
  return [
    '<system-reminder>',
    `The Claude Code memory index shown earlier for this project (${path}) is no longer available: the file is missing or empty. Treat that earlier Claude Code index as withdrawn and do not rely on it.`,
    '</system-reminder>',
  ].join('\n')
}

/**
 * Build the Claude Code source adapter.
 * @param {{ claudeHome: string, maxLines: number, maxChars: number }} options
 */
export function createClaudeSource({ claudeHome, maxLines, maxChars }) {
  const limits = { maxLines, maxChars }
  return {
    id: SOURCE_ID,
    renderWithdrawn: renderWithdrawnMessage,
    /**
     * @param {{ cwd: string, signal: AbortSignal, cache: Map<string, any>, onWarn: (key: string, line: string) => void }} context
     * @returns {Promise<{ kind: 'text', text: string, path: string } | { kind: 'missing' } | { kind: 'blank', path: string } | { kind: 'error' }>}
     */
    async read({ cwd, signal, cache, onWarn }) {
      let located
      try {
        located = await locateMemoryIndex(cwd, claudeHome)
      } catch (error) {
        onWarn(cwd, `claude-memory: cannot inspect the Claude Code memory index for ${cwd}: ${error.message}`)
        return { kind: 'error' }
      }
      signal.throwIfAborted()
      if (located === undefined) return { kind: 'missing' }
      const cacheKey = `${SOURCE_ID}:${located.path}`
      const cached = cache.get(cacheKey)
      if (cached !== undefined && cached.size === located.size && cached.mtimeMs === located.mtimeMs) {
        if (cached.value.kind === 'truncated-blank') {
          onWarn(located.path, `claude-memory: ${located.path} starts with only whitespace before the read cap; keeping prior state`)
          return { kind: 'error' }
        }
        return cached.value
      }
      let index
      try {
        index = await readIndex(located.path, limits)
      } catch (error) {
        onWarn(located.path, `claude-memory: cannot read ${located.path}: ${error.message}`)
        return { kind: 'error' }
      }
      let value
      if (index.text.trim().length === 0) {
        if (index.truncated) {
          cache.set(cacheKey, { size: located.size, mtimeMs: located.mtimeMs, value: { kind: 'truncated-blank' } })
          onWarn(located.path, `claude-memory: ${located.path} starts with only whitespace before the read cap; keeping prior state`)
          return { kind: 'error' }
        }
        value = { kind: 'blank', path: located.path }
      } else {
        value = { kind: 'text', text: renderIndexMessage({ path: located.path, ...index }), path: located.path }
      }
      cache.set(cacheKey, { size: located.size, mtimeMs: located.mtimeMs, value })
      return value
    },
  }
}
