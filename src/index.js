/**
 * dsh-claude-memory — read-only, cross-agent memory reader for DeepSeek
 * Harness covering Claude Code (`claude`), Codex (`codex`), and Antigravity
 * (`agy`).
 *
 * At the first step of every turn, each enabled source reads its own files
 * within its cap and enters an independent `user`-role snapshot message with
 * source kind `plugin:claude-memory` (`form: 'snapshot'`, tagged by
 * `sections[0].name`). Because every snapshot is an ordinary `user/message`
 * session event, model-visible state replays, compacts, and resumes directly
 * from the log.
 *
 * A session projection (`claudeMemory`, stateVersion 3) tracks the newest
 * visible snapshot per source (`seq`, `digest`, `path`) and clears an entry
 * only when a surface replacement shadows that source's `seq`. Unchanged
 * digests enter nothing; changed sources re-enter only themselves; sources
 * whose files disappear or become genuinely blank enter a withdrawal snapshot.
 * Read failures and whitespace-only truncated prefixes warn once per session
 * and never withdraw.
 *
 * A second projection (`claudeMemoryMode`, stateVersion 3) holds explicit
 * per-session read switches (`{ read }`). Unset sources resolve from
 * `readByDefault` (all off by default; `enabledByDefault` remains accepted for
 * `claude` when `readByDefault.claude` is omitted). Each `/memory` mutation
 * appends one atomic ignorable `plugin:claude-memory/mode` record carrying
 * `{ read: patch }`, while legacy `{ enabled }` and `{ source, enabled }`
 * records continue to fold. Turning a source off stops reading and refreshing
 * it without removing snapshots already shown.
 *
 * Subagent sessions and sessions without `header.cwd` receive nothing by
 * default.
 * @module dsh-claude-memory
 */

import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as dshSessionStore from '@deepseek-ai/dsh-session-store'
import { createClaudeSource } from './sources/claude.js'
import { createCodexSource } from './sources/codex.js'
import { MIN_TOTAL_BYTES as AGY_MIN_TOTAL_BYTES, createAgySource } from './sources/agy.js'

/** Stable Cordis plugin name (kept unchanged for profile compatibility). */
export const name = 'claude-memory'

/** The projection registry is required: it holds per-session dedup and switch state. */
export const inject = ['sessionProjections']

/** Producer-owned source kind of every message this plugin enters. */
export const SOURCE_KIND = `plugin:${name}`

/** Ordered memory source identifiers. */
export const SOURCES = Object.freeze(['claude', 'codex', 'agy'])

/** Host plugin-record writer exported by dsh-session-store. */
const appendPluginRecord = dshSessionStore.appendPluginRecord

/** Session projection key tracking visible snapshots per source. */
export const PROJECTION_KEY = 'claudeMemory'

/** Session projection key holding per-session read switches. */
export const MODE_PROJECTION_KEY = 'claudeMemoryMode'

/** Slash command name that toggles switches. */
export const COMMAND_NAME = 'memory'

/** Stable command identity the client verifies before dispatching `/memory`. */
export const COMMAND_DEFINITION_ID = 'dsh-claude-memory'

/** Ignorable plugin-record type holding each accepted switch mutation. */
export const MODE_EVENT_TYPE = 'plugin:claude-memory/mode'

const USAGE = 'usage: /memory [claude|codex|agy|all] on|off | status'

/**
 * Plugin configuration. All sources default to off; `enabledByDefault` is kept
 * for backward compatibility and applies to `claude` only when
 * `readByDefault.claude` is omitted.
 */
export const Config = z.object({
  /** Claude Code configuration directory holding `projects/`. A leading `~/` expands to the home directory. */
  claudeHome: z.string().default(join(homedir(), '.claude')),
  /** Maximum Claude Code index lines entered. */
  maxLines: z.number().step(1).min(1).default(200),
  /** Maximum Claude Code index UTF-16 code units entered. */
  maxChars: z.number().step(1).min(1).default(25_000),
  /** Codex configuration directory holding `memories_v2/` or `memories/`. */
  codexHome: z.string().default(join(homedir(), '.codex')),
  /** Maximum Codex `memory_summary.md` UTF-8 bytes entered. */
  codexMaxBytes: z.number().step(1).min(1).default(10_000),
  /** Antigravity configuration directory holding global rules (`~/.gemini`). */
  agyHome: z.string().default(join(homedir(), '.gemini')),
  /** Maximum UTF-8 bytes read from a single Antigravity rule file. */
  agyMaxFileBytes: z.number().step(1).min(1).default(24_000),
  /** Maximum total UTF-8 bytes for the rendered Antigravity snapshot (framing, paths, bodies, and index). */
  agyMaxTotalBytes: z.number().step(1).min(AGY_MIN_TOTAL_BYTES).default(32_000),
  /** Include global Antigravity rules under `agyHome`. */
  agyIncludeGlobal: z.boolean().default(true),
  /** Enter memory into sessions owned by a subagent. */
  includeSubagents: z.boolean().default(false),
  /** Legacy switch default for `claude` when `readByDefault.claude` is omitted. */
  enabledByDefault: z.boolean(),
  /** Default switch positions for sessions that have not explicitly switched a source. */
  readByDefault: z.object({
    claude: z.boolean(),
    codex: z.boolean().default(false),
    agy: z.boolean().default(false),
  }).default({}),
})

/**
 * @param {string} path - configured path.
 * @returns {string} the path with a leading `~/` expanded.
 */
function expandHome(path) {
  return path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path
}

/**
 * @param {string} text
 * @returns {string} hex sha256 of the rendered message.
 */
function digestOf(text) {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * Identify which source owns a committed snapshot message. Legacy snapshots
 * (no section name, or `name === 'claude-memory'`) map to `claude`.
 * @param {object} source
 * @returns {string}
 */
function snapshotSourceId(source) {
  const sectionName = Array.isArray(source.sections) ? source.sections[0]?.name : undefined
  if (typeof sectionName === 'string' && sectionName !== '' && sectionName !== name) return sectionName
  return 'claude'
}

/**
 * Format all source switch positions for command replies.
 * @param {Record<string, boolean>} resolved
 * @returns {string}
 */
function formatStatus(resolved) {
  return SOURCES.map((id) => `${id} ${resolved[id] ? 'on' : 'off'}`).join(', ')
}

/**
 * Parse the `/memory` argument grammar:
 * - empty / `status` -> inspect all sources
 * - `on` -> enable `claude` only (preserves legacy behavior without exposing cross-project sources)
 * - `off` -> disable all sources (fail-safe stop)
 * - `all on|off` -> enable or disable every source
 * - `<source> on|off` -> enable or disable one source
 * @param {string} rawInput - text after the command name.
 * @returns {{ action: 'status' } | { action: 'set', sources: string[], enabled: boolean } | undefined}
 */
export function parseMemoryCommand(rawInput) {
  const words = rawInput.trim().toLowerCase().split(/\s+/).filter((word) => word !== '')
  if (words.length === 0 || (words.length === 1 && words[0] === 'status')) return { action: 'status' }
  if (words.length === 1) {
    if (words[0] === 'on') return { action: 'set', sources: ['claude'], enabled: true }
    if (words[0] === 'off') return { action: 'set', sources: [...SOURCES], enabled: false }
    return undefined
  }
  if (words.length === 2 && (words[1] === 'on' || words[1] === 'off')) {
    const enabled = words[1] === 'on'
    if (words[0] === 'all') return { action: 'set', sources: [...SOURCES], enabled }
    if (SOURCES.includes(words[0])) return { action: 'set', sources: [words[0]], enabled }
  }
  return undefined
}

/**
 * Validator for the persisted per-source snapshot projection state (plain JSON).
 * The projection registry calls only `parse` (structural `ErasedDefinition`),
 * avoiding a zod dependency.
 * @type {{ parse(value: unknown): { sources: Record<string, { seq: number, digest: string | null, path: string | null }> } }}
 */
export const projectionStateSchema = {
  parse(value) {
    const raw = value?.sources
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new TypeError(`claude-memory: invalid projection state ${JSON.stringify(value)}`)
    }
    const sources = {}
    for (const [id, entry] of Object.entries(raw)) {
      const ok = id !== '' && entry !== null && typeof entry === 'object'
        && typeof entry.seq === 'number' && Number.isInteger(entry.seq)
        && (entry.digest === null || typeof entry.digest === 'string')
        && (entry.path === null || typeof entry.path === 'string')
      if (!ok) throw new TypeError(`claude-memory: invalid projection state ${JSON.stringify(value)}`)
      sources[id] = { seq: entry.seq, digest: entry.digest, path: entry.path }
    }
    return { sources }
  },
}

/** Projection state for a session showing no snapshot of this plugin. */
const EMPTY_STATE = Object.freeze({ sources: Object.freeze({}) })

/**
 * Validator for persisted per-source switches (plain JSON). `read` holds only
 * explicit per-session choices; omitted sources read `readByDefault` at runtime
 * so profile defaults reach undecided sessions without rewriting checkpoints.
 * Unknown source keys are preserved for forward compatibility.
 * @type {{ parse(value: unknown): { read: Record<string, boolean> } }}
 */
export const modeStateSchema = {
  parse(value) {
    const read = value?.read
    const ok = read !== null && typeof read === 'object' && !Array.isArray(read)
      && Object.entries(read).every(([id, enabled]) => id !== '' && typeof enabled === 'boolean')
    if (!ok) throw new TypeError(`claude-memory: invalid mode state ${JSON.stringify(value)}`)
    return { read: { ...read } }
  },
}

/**
 * Validator for the client wire view of switches: resolved positions in display order.
 * @type {{ parse(value: unknown): { sources: Array<{ id: string, enabled: boolean }> } }}
 */
export const modeViewSchema = {
  parse(value) {
    const sources = value?.sources
    const ok = Array.isArray(sources)
      && sources.every((entry) => entry !== null && typeof entry === 'object'
        && typeof entry.id === 'string' && entry.id !== '' && typeof entry.enabled === 'boolean')
    if (!ok) throw new TypeError(`claude-memory: invalid mode view ${JSON.stringify(value)}`)
    return { sources: sources.map(({ id, enabled }) => ({ id, enabled })) }
  },
}

/** Mode state for a session that has never switched any source. */
export const MODE_UNSET = Object.freeze({ read: Object.freeze({}) })

/**
 * Pure fold: newest snapshot per source still on the surface.
 * A surface replacement clears only the sources whose `seq` it names in
 * `sourceEventSeqs` (falling back to `startSeq..endSeq` only when absent).
 * @param {{ sources: Record<string, { seq: number, digest: string | null, path: string | null }> }} state
 * @param {object} event - committed session event.
 * @returns {{ sources: Record<string, { seq: number, digest: string | null, path: string | null }> }}
 */
export function applyProjection(state, event) {
  if (event.type === 'user/message') {
    const source = event.data?.source
    if (source?.kind === SOURCE_KIND && source.form === 'snapshot' && typeof event.seq === 'number' && Number.isInteger(event.seq)) {
      const id = snapshotSourceId(source)
      return {
        sources: {
          ...state.sources,
          [id]: {
            seq: event.seq,
            digest: typeof source.digest === 'string' ? source.digest : null,
            path: typeof source.path === 'string' ? source.path : null,
          },
        },
      }
    }
  }
  const entries = Object.entries(state.sources)
  if (entries.length === 0) return state
  const op = event.surfaceOp
  if (op === undefined || op === 'append' || op.op !== 'replace') return state
  const hasList = Array.isArray(event.sourceEventSeqs)
  let changed = false
  const next = {}
  for (const [id, entry] of entries) {
    const shadowed = hasList
      ? event.sourceEventSeqs.includes(entry.seq)
      : op.startSeq <= entry.seq && entry.seq <= op.endSeq
    if (shadowed) changed = true
    else next[id] = entry
  }
  if (!changed) return state
  return Object.keys(next).length === 0 ? EMPTY_STATE : { sources: next }
}

/**
 * Pure fold for per-session switches. Accepts `{ read }` atomic records as well
 * as legacy `{ enabled }` (mapped to `claude`) and `{ source, enabled }`.
 * Surface replacements and all other events leave switches untouched.
 * @param {{ read: Record<string, boolean> }} state
 * @param {object} event - committed session event.
 * @returns {{ read: Record<string, boolean> }}
 */
export function applyModeProjection(state, event) {
  if (event.type !== MODE_EVENT_TYPE) return state
  const data = event.data
  if (data === null || typeof data !== 'object') return state
  /** @type {Array<[string, boolean]>} */
  const updates = []
  if (data.read !== null && typeof data.read === 'object' && !Array.isArray(data.read)) {
    for (const [id, enabled] of Object.entries(data.read)) {
      if (id !== '' && typeof enabled === 'boolean') updates.push([id, enabled])
    }
  } else if (typeof data.source === 'string' && data.source !== '' && typeof data.enabled === 'boolean') {
    updates.push([data.source, data.enabled])
  } else if (typeof data.enabled === 'boolean') {
    updates.push(['claude', data.enabled])
  }
  if (updates.length === 0) return state
  let changed = false
  let next
  for (const [id, enabled] of updates) {
    const current = next === undefined ? state.read[id] : next[id]
    if (current === enabled) continue
    if (next === undefined) next = { ...state.read }
    next[id] = enabled
    changed = true
  }
  return changed ? { read: next } : state
}

/**
 * Mount the plugin. Both projections are registered before any listener runs;
 * the plugin fiber releases them on unload.
 * @param {object} ctx - Cordis context with `sessionProjections`.
 * @param {z.infer<typeof Config>} config - validated configuration.
 * @returns {Promise<void>}
 */
export async function apply(ctx, config) {
  const sources = [
    createClaudeSource({ claudeHome: expandHome(config.claudeHome), maxLines: config.maxLines, maxChars: config.maxChars }),
    createCodexSource({ codexHome: expandHome(config.codexHome), maxBytes: config.codexMaxBytes }),
    createAgySource({
      agyHome: expandHome(config.agyHome),
      maxFileBytes: config.agyMaxFileBytes,
      maxTotalBytes: config.agyMaxTotalBytes,
      includeGlobal: config.agyIncludeGlobal,
    }),
  ]
  /** Per-file and rendered caches keyed by source, invalidated on size/mtime change. */
  const cache = new Map()
  /** Warning keys already logged per session so persistent failures log once. */
  const warned = new WeakMap()

  const defaults = {
    claude: config.readByDefault?.claude ?? config.enabledByDefault ?? false,
    codex: config.readByDefault?.codex ?? false,
    agy: config.readByDefault?.agy ?? false,
  }
  const resolveRead = (mode) => ({
    claude: mode.read.claude ?? defaults.claude,
    codex: mode.read.codex ?? defaults.codex,
    agy: mode.read.agy ?? defaults.agy,
  })

  const memoryProjection = await ctx.sessionProjections.register({
    key: PROJECTION_KEY,
    stateVersion: 3,
    stateSchema: projectionStateSchema,
    init: () => EMPTY_STATE,
    apply: applyProjection,
  })

  // Reuse frozen view objects keyed by the resolved switch vector so the host's
  // `Object.is` comparison suppresses redundant publishes across writes to
  // unknown keys or explicit values matching defaults (at most 2^SOURCES.length entries).
  const modeViews = new Map()
  const modeViewOf = (state) => {
    const resolved = resolveRead(state)
    const key = SOURCES.map((id) => (resolved[id] ? '1' : '0')).join('')
    let cached = modeViews.get(key)
    if (cached === undefined) {
      cached = Object.freeze({
        sources: Object.freeze(SOURCES.map((id) => Object.freeze({ id, enabled: resolved[id] }))),
      })
      modeViews.set(key, cached)
    }
    return cached
  }

  const modeProjection = await ctx.sessionProjections.register({
    key: MODE_PROJECTION_KEY,
    stateVersion: 3,
    stateSchema: modeStateSchema,
    init: () => MODE_UNSET,
    apply: applyModeProjection,
    wire: {
      viewSchema: modeViewSchema,
      view: modeViewOf,
    },
  })

  ctx.inject(['commands'], (commandCtx) => {
    if (typeof appendPluginRecord !== 'function') {
      ctx.logger.warn('claude-memory: /memory is unavailable: the host does not export appendPluginRecord')
      return
    }
    try {
      commandCtx.commands.register({
        definitionId: COMMAND_DEFINITION_ID,
        name: COMMAND_NAME,
        description: 'Turn memory sources (claude, codex, agy) on or off for this session',
        input: { hint: '[claude|codex|agy|all] on|off | status' },
        handler: ({ agent, rawInput }) => {
          const parsed = parseMemoryCommand(rawInput)
          if (parsed === undefined) return { kind: 'error', text: USAGE }
          const current = resolveRead(modeProjection.stateOf(agent.session))
          if (parsed.action === 'status') return { kind: 'success', text: `Memory: ${formatStatus(current)}` }
          const patch = {}
          for (const id of parsed.sources) {
            if (current[id] !== parsed.enabled) patch[id] = parsed.enabled
          }
          if (Object.keys(patch).length === 0) return { kind: 'success', text: `Memory unchanged: ${formatStatus(current)}` }
          let seq
          try {
            seq = appendPluginRecord(agent.session, MODE_EVENT_TYPE, { read: patch })
          } catch (error) {
            ctx.logger.warn(`claude-memory: cannot store the memory switch for session ${agent.session.id}: ${error.message}`)
            return { kind: 'error', text: 'could not change the memory switch; the session log rejected the update' }
          }
          return { kind: 'success', text: `Memory: ${formatStatus({ ...current, ...patch })}`, sourceEventSeq: seq }
        },
      })
    } catch (error) {
      // A name collision on the optional command must not disable injection.
      ctx.logger.warn(`claude-memory: cannot register /${COMMAND_NAME}: ${error.message}`)
    }
  })

  const snapshotMessage = (sourceId, text, path, digest = digestOf(text)) => createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND, form: 'snapshot', sections: [{ name: sourceId, text }], path, digest },
  })

  const warnOnce = (session, key, line) => {
    let keys = warned.get(session)
    if (keys === undefined) warned.set(session, keys = new Set())
    if (keys.has(key)) return
    keys.add(key)
    ctx.logger.warn(line)
  }

  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || step !== 1 || decision.messages.length === 0) return decision
    const session = agent.session
    if (session.header.origin === 'subagent' && !config.includeSubagents) return decision
    const cwd = session.header.cwd
    if (cwd === undefined) return decision
    const initialRead = resolveRead(modeProjection.stateOf(session))
    const active = sources.filter((source) => initialRead[source.id])
    if (active.length === 0) return decision
    const projected = memoryProjection.stateOf(session)

    /** @type {Array<{ sourceId: string, message: object }>} */
    const pending = []
    for (const source of active) {
      const prior = projected.sources[source.id]
      const result = await source.read({
        cwd,
        signal,
        cache,
        onWarn: (key, line) => warnOnce(session, `${source.id}:${key}`, line),
      })
      signal.throwIfAborted()
      let message
      if (result.kind === 'error') continue
      if (result.kind === 'missing' || result.kind === 'blank') {
        if (prior === undefined || prior.digest === null || prior.path === null) continue
        const withdrawn = source.renderWithdrawn(prior.path)
        if (withdrawn === null) {
          warnOnce(session, `${source.id}:withdrawn-budget`, `claude-memory: budget too small to withdraw ${source.id}; keeping prior state`)
          continue
        }
        message = snapshotMessage(source.id, withdrawn, prior.path)
      } else {
        const digest = digestOf(result.text)
        if (prior?.digest === digest) continue
        message = snapshotMessage(source.id, result.text, result.path, digest)
      }
      if (prior?.digest === message.source.digest) continue
      const alreadyInBatch = decision.messages.some((entry) => entry.source?.kind === SOURCE_KIND
        && snapshotSourceId(entry.source) === source.id
        && entry.source.digest === message.source.digest)
      if (alreadyInBatch) continue
      pending.push({ sourceId: source.id, message })
    }
    if (pending.length === 0) return decision

    // Re-read switches after async I/O so a source turned off mid-flight enters nothing.
    const latestRead = resolveRead(modeProjection.stateOf(session))
    const ready = pending.filter((entry) => latestRead[entry.sourceId])
    if (ready.length === 0) return decision

    const toInsert = ready.map((entry) => entry.message)
    for (const { sourceId, message } of ready) {
      ctx.logger.info(`claude-memory: entered ${sourceId} (${message.source.path}, ${Buffer.byteLength(message.content[0].text, 'utf8')} bytes) into session ${session.id}`)
    }
    const lastClaimedIndex = decision.messages.findLastIndex((entry) => messages.includes(entry))
    const entered = lastClaimedIndex === -1
      ? [...decision.messages, ...toInsert]
      : decision.messages.toSpliced(lastClaimedIndex + 1, 0, ...toInsert)
    return { ...decision, messages: entered }
  })
}
