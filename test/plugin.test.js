import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, utimesSync, chmodSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId, buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import {
  COMMAND_DEFINITION_ID,
  COMMAND_NAME,
  Config,
  MODE_EVENT_TYPE,
  MODE_PROJECTION_KEY,
  MODE_UNSET,
  PROJECTION_KEY,
  SOURCES,
  SOURCE_KIND,
  apply,
  applyModeProjection,
  applyProjection,
  inject,
  modeStateSchema,
  modeViewSchema,
  name,
  parseMemoryCommand,
  projectionStateSchema,
} from '../src/index.js'
import { slugOf } from '../src/locate.js'

const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), 'dsh-claude-memory-plugin-')))

let sessionCounter = 0

/** Minimal in-memory SessionDataService for real Session and projection tests. */
class TestSessionDataService extends SessionDataService {
  createData(header, options) {
    return Promise.resolve(new ArraySessionData(checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'snapshot'), this))
  }
}

/** Create and publish a real Session backed by ArraySessionData. */
function openRealSession(ctx, rawId, events = []) {
  const id = SessionId(rawId)
  const data = new ArraySessionData(checkSessionLog(id, buildSessionHeader(id), [...events], undefined, 'snapshot'), ctx.sessionData)
  const session = ctx.sessions.prepare(data, { mode: events.length === 0 ? 'create' : 'restore' })
  ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  return session
}

/** A real Session so `appendPluginRecord` can commit mode records. */
async function newRealSession() {
  const ctx = new Context()
  await ctx.plugin(TestSessionDataService)
  await ctx.plugin(SessionStore)
  return openRealSession(ctx, `memory-command-${++sessionCounter}`)
}

const modeEvents = (session) => session.snapshotEvents().filter((event) => event.type === MODE_EVENT_TYPE)
const lastModeEvent = (session) => modeEvents(session).at(-1)

/**
 * Mount the plugin against a recording context whose projection registry folds
 * committed events like the host. Injection tests pass explicit config; by
 * default `claude` is enabled here unless overridden, and codex/agy homes point
 * at empty scratch directories so host files never leak into unit tests.
 */
async function mount(config = {}, { withCommands = false, commandError = undefined } = {}) {
  const logs = []
  let listener
  const definitions = new Map()
  const states = new WeakMap()
  const commands = []
  const ctx = {
    logger: { info: (line) => logs.push(['info', line]), warn: (line) => logs.push(['warn', line]) },
    on(event, handler) {
      assert.equal(event, 'agent/pre-step')
      listener = handler
      return () => {}
    },
    inject(deps, callback) {
      if (!withCommands || !deps.includes('commands')) return
      callback({
        commands: {
          register(definition) {
            if (commandError !== undefined) throw commandError
            commands.push(definition)
            return () => {}
          },
        },
      })
    },
    sessionProjections: {
      async register(definition) {
        definitions.set(definition.key, definition)
        return { stateOf: (session) => projections.read(session, definition.key) }
      },
      stateOf() {
        throw new Error('the plugin must read through its registration handles')
      },
    },
  }
  const projections = {
    read(session, key) {
      const definition = definitions.get(key)
      let byKey = states.get(session)
      if (byKey === undefined) states.set(session, byKey = new Map())
      if (!byKey.has(key)) byKey.set(key, definition.init(session.header, 0))
      return byKey.get(key)
    },
  }
  const defaults = {
    claudeHome: scratch(),
    codexHome: scratch(),
    agyHome: scratch(),
    enabledByDefault: true,
    ...config,
  }
  await apply(ctx, Config(defaults))
  const definition = definitions.get(PROJECTION_KEY)
  const modeDefinition = definitions.get(MODE_PROJECTION_KEY)
  assert.equal(definition.key, PROJECTION_KEY)
  assert.equal(definition.stateVersion, 3)
  assert.equal(modeDefinition.key, MODE_PROJECTION_KEY)
  assert.equal(modeDefinition.stateVersion, 3)
  assert.deepEqual(modeDefinition.init(), MODE_UNSET)
  const sampleView = modeDefinition.wire.view(MODE_UNSET)
  assert.deepEqual(modeDefinition.wire.viewSchema.parse(sampleView), sampleView)
  const commit = (session, event) => {
    for (const [key, unit] of definitions) {
      const prior = projections.read(session, key)
      states.get(session).set(key, unit.apply(prior, event))
    }
  }
  return { listener, logs, commit, definition, modeDefinition, commands, projections }
}

const userMessage = (text) => ({ id: `u-${text}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

function fakeAgent({ cwd, origin }) {
  return { session: { id: 'session-test', header: { ...(cwd === undefined ? {} : { cwd }), ...(origin === undefined ? {} : { origin }) } } }
}

async function run(listener, { agent, step = 1, claimed = [userMessage('hi')], extra = [], batch }) {
  const decision = { kind: 'enter', messages: batch ?? [...claimed, ...extra] }
  return listener({ agent, messages: claimed, turn: 1, step, signal: new AbortController().signal }, async () => decision)
}

function commitAll(commit, session, decision, seq) {
  let next = seq
  for (const message of decision.messages) commit(session, { type: 'user/message', seq: next++, time: next, surfaceOp: 'append', data: message })
  return next
}

function seedProject(text = '- [Reply in Chinese](reply-in-chinese.md) — 用中文回复\n') {
  const home = scratch()
  const project = scratch()
  const dir = join(home, 'projects', slugOf(project), 'memory')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'MEMORY.md'), text)
  return { home, project, path: join(dir, 'MEMORY.md') }
}

function seedAllSources() {
  const { home: claudeHome, project, path: claudePath } = seedProject('- claude note\n')
  const codexHome = scratch()
  mkdirSync(join(codexHome, 'memories_v2'), { recursive: true })
  const codexPath = join(codexHome, 'memories_v2', 'memory_summary.md')
  writeFileSync(codexPath, '- codex note\n')
  const agyHome = scratch()
  mkdirSync(join(agyHome, 'config', 'rules'), { recursive: true })
  const agyGlobal = join(agyHome, 'config', 'rules', 'global.md')
  writeFileSync(agyGlobal, '---\ntrigger: always_on\n---\nglobal agy\n')
  const agyGemini = join(project, 'GEMINI.md')
  writeFileSync(agyGemini, '# AGY\n- project agy\n')
  return { project, claudeHome, claudePath, codexHome, codexPath, agyHome, agyGlobal, agyGemini }
}

test('exports the plugin identity and source order', () => {
  assert.equal(name, 'claude-memory')
  assert.deepEqual(inject, ['sessionProjections'])
  assert.equal(SOURCE_KIND, 'plugin:claude-memory')
  assert.deepEqual(SOURCES, ['claude', 'codex', 'agy'])
  assert.equal(MODE_PROJECTION_KEY, 'claudeMemoryMode')
  assert.equal(COMMAND_NAME, 'memory')
})

test('Config applies defaults, preserves optional readByDefault.claude, and validates caps', () => {
  const resolved = Config({})
  assert.equal(resolved.maxLines, 200)
  assert.equal(resolved.maxChars, 25_000)
  assert.equal(resolved.codexMaxBytes, 10_000)
  assert.equal(resolved.agyMaxFileBytes, 24_000)
  assert.equal(resolved.agyMaxTotalBytes, 32_000)
  assert.equal(resolved.agyIncludeGlobal, true)
  assert.equal(resolved.includeSubagents, false)
  assert.equal(resolved.enabledByDefault, undefined)
  assert.deepEqual(resolved.readByDefault, { codex: false, agy: false })
  assert.ok(resolved.claudeHome.endsWith('/.claude'))
  assert.ok(resolved.codexHome.endsWith('/.codex'))
  assert.ok(resolved.agyHome.endsWith('/.gemini'))
  assert.throws(() => Config({ maxLines: 0 }))
  assert.throws(() => Config({ maxChars: 1.5 }))
  assert.throws(() => Config({ codexMaxBytes: 0 }))
  assert.throws(() => Config({ agyMaxFileBytes: 0 }))
  assert.throws(() => Config({ agyMaxTotalBytes: 0 }))
  assert.throws(() => Config({ agyMaxTotalBytes: 1023 }))
  assert.equal(Config({ agyMaxTotalBytes: 1024 }).agyMaxTotalBytes, 1024)
})

test('readByDefault and legacy enabledByDefault precedence', async () => {
  const viewOf = async (cfg) => (await mount({ enabledByDefault: undefined, ...cfg })).modeDefinition.wire.view(MODE_UNSET)
  assert.deepEqual(await viewOf({}), {
    sources: [{ id: 'claude', enabled: false }, { id: 'codex', enabled: false }, { id: 'agy', enabled: false }],
  })
  assert.deepEqual(await viewOf({ enabledByDefault: true }), {
    sources: [{ id: 'claude', enabled: true }, { id: 'codex', enabled: false }, { id: 'agy', enabled: false }],
  })
  assert.deepEqual(await viewOf({ enabledByDefault: true, readByDefault: { claude: false } }), {
    sources: [{ id: 'claude', enabled: false }, { id: 'codex', enabled: false }, { id: 'agy', enabled: false }],
  })
  assert.deepEqual(await viewOf({ readByDefault: { claude: true, codex: true, agy: true } }), {
    sources: [{ id: 'claude', enabled: true }, { id: 'codex', enabled: true }, { id: 'agy', enabled: true }],
  })
})

test('projection state schema accepts per-source states and rejects invalid shapes', () => {
  assert.deepEqual(projectionStateSchema.parse({ sources: {} }), { sources: {} })
  assert.deepEqual(
    projectionStateSchema.parse({ sources: { claude: { seq: 3, digest: 'd', path: '/p', extra: 1 } } }),
    { sources: { claude: { seq: 3, digest: 'd', path: '/p' } } },
  )
  assert.throws(() => projectionStateSchema.parse({ seq: null, digest: null, path: null }))
  assert.throws(() => projectionStateSchema.parse({ sources: [] }))
  assert.throws(() => projectionStateSchema.parse({ sources: { claude: { seq: 'x', digest: null, path: null } } }))
  assert.throws(() => projectionStateSchema.parse(null))
})

test('projection fold tracks each source independently, maps legacy snapshots to claude, and clears selectively', () => {
  const empty = { sources: {} }
  const legacy = { type: 'user/message', seq: 2, surfaceOp: 'append', data: { source: { kind: SOURCE_KIND, form: 'snapshot', sections: [{ name: 'claude-memory', text: 'x' }], digest: 'c1', path: '/c' } } }
  const s1 = applyProjection(empty, legacy)
  assert.deepEqual(s1, { sources: { claude: { seq: 2, digest: 'c1', path: '/c' } } })

  const codex = { type: 'user/message', seq: 5, surfaceOp: 'append', data: { source: { kind: SOURCE_KIND, form: 'snapshot', sections: [{ name: 'codex', text: 'y' }], digest: 'x1', path: '/x' } } }
  const s2 = applyProjection(s1, codex)
  assert.deepEqual(Object.keys(s2.sources), ['claude', 'codex'])

  const shadowClaude = { type: 'user/message', seq: 8, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 10 }, sourceEventSeqs: [1, 2, 3], data: userMessage('compacted') }
  const s3 = applyProjection(s2, shadowClaude)
  assert.deepEqual(s3, { sources: { codex: { seq: 5, digest: 'x1', path: '/x' } } })

  const unlisted = { type: 'user/message', seq: 9, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 10 }, sourceEventSeqs: [4, 6], data: userMessage('compacted') }
  assert.equal(applyProjection(s3, unlisted), s3)

  const rangeFallback = { type: 'user/message', seq: 10, surfaceOp: { op: 'replace', startSeq: 4, endSeq: 6 }, data: userMessage('compacted') }
  assert.deepEqual(applyProjection(s3, rangeFallback), empty)
})

test('mode state and view schemas preserve unknown keys and reject invalid values', () => {
  assert.deepEqual(modeStateSchema.parse({ read: { claude: true, future: false } }), { read: { claude: true, future: false } })
  assert.throws(() => modeStateSchema.parse({ enabled: true }))
  assert.throws(() => modeStateSchema.parse({ read: { claude: 'yes' } }))
  assert.throws(() => modeStateSchema.parse({ read: [] }))
  assert.deepEqual(modeViewSchema.parse({ sources: [{ id: 'claude', enabled: true, extra: 1 }] }), { sources: [{ id: 'claude', enabled: true }] })
  assert.throws(() => modeViewSchema.parse({ enabled: true }))
  assert.throws(() => modeViewSchema.parse({ sources: [{ id: 'claude', enabled: null }] }))
})

test('parses the /memory argument grammar with fail-safe bare on/off and explicit all', () => {
  assert.deepEqual(parseMemoryCommand(''), { action: 'status' })
  assert.deepEqual(parseMemoryCommand('  status '), { action: 'status' })
  assert.deepEqual(parseMemoryCommand('ON'), { action: 'set', sources: ['claude'], enabled: true })
  assert.deepEqual(parseMemoryCommand('off'), { action: 'set', sources: ['claude', 'codex', 'agy'], enabled: false })
  assert.deepEqual(parseMemoryCommand('codex on'), { action: 'set', sources: ['codex'], enabled: true })
  assert.deepEqual(parseMemoryCommand('agy off'), { action: 'set', sources: ['agy'], enabled: false })
  assert.deepEqual(parseMemoryCommand('all on'), { action: 'set', sources: ['claude', 'codex', 'agy'], enabled: true })
  assert.deepEqual(parseMemoryCommand('all off'), { action: 'set', sources: ['claude', 'codex', 'agy'], enabled: false })
  assert.equal(parseMemoryCommand('bogus'), undefined)
  assert.equal(parseMemoryCommand('cursor on'), undefined)
  assert.equal(parseMemoryCommand('all maybe'), undefined)
  assert.equal(parseMemoryCommand('claude on now'), undefined)
})

test('mode projection folds atomic { read }, legacy { enabled }, and { source, enabled }, ignoring replace', () => {
  const s1 = applyModeProjection(MODE_UNSET, { type: MODE_EVENT_TYPE, data: { enabled: true } })
  assert.deepEqual(s1, { read: { claude: true } })
  const s2 = applyModeProjection(s1, { type: MODE_EVENT_TYPE, data: { source: 'codex', enabled: true } })
  assert.deepEqual(s2, { read: { claude: true, codex: true } })
  const s3 = applyModeProjection(s2, { type: MODE_EVENT_TYPE, data: { read: { claude: false, codex: false, agy: true } } })
  assert.deepEqual(s3, { read: { claude: false, codex: false, agy: true } })
  assert.equal(applyModeProjection(s3, { type: MODE_EVENT_TYPE, data: { read: { claude: false } } }), s3)
  assert.equal(applyModeProjection(s3, { type: MODE_EVENT_TYPE, data: { read: { claude: 'bad' } } }), s3)
  assert.equal(applyModeProjection(s3, { type: 'user/message', surfaceOp: { op: 'replace', startSeq: 1, endSeq: 9 }, data: userMessage('x') }), s3)
})

test('the /memory command writes a single atomic record per mutation and skips no-ops', async () => {
  const { commands, commit, projections } = await mount({ enabledByDefault: false }, { withCommands: true })
  const command = commands[0]
  assert.equal(command.name, COMMAND_NAME)
  assert.equal(command.definitionId, COMMAND_DEFINITION_ID)
  const session = await newRealSession()
  const agent = { session }

  assert.deepEqual(command.handler({ agent, rawInput: '' }), { kind: 'success', text: 'Memory: claude off, codex off, agy off' })
  assert.deepEqual(command.handler({ agent, rawInput: 'off' }), { kind: 'success', text: 'Memory unchanged: claude off, codex off, agy off' })
  assert.equal(modeEvents(session).length, 0)

  const onClaude = command.handler({ agent, rawInput: 'on' })
  assert.equal(onClaude.kind, 'success')
  assert.equal(onClaude.text, 'Memory: claude on, codex off, agy off')
  assert.equal(modeEvents(session).length, 1)
  assert.deepEqual(lastModeEvent(session).data, { read: { claude: true } })
  commit(session, lastModeEvent(session))

  const allOn = command.handler({ agent, rawInput: 'all on' })
  assert.equal(allOn.text, 'Memory: claude on, codex on, agy on')
  assert.ok(Number.isInteger(allOn.sourceEventSeq))
  assert.equal(modeEvents(session).length, 2, 'single atomic record for all on')
  assert.deepEqual(lastModeEvent(session).data, { read: { codex: true, agy: true } })
  commit(session, lastModeEvent(session))

  const allOff = command.handler({ agent, rawInput: 'off' })
  assert.equal(allOff.text, 'Memory: claude off, codex off, agy off')
  assert.equal(modeEvents(session).length, 3, 'single atomic record for off')
  assert.deepEqual(lastModeEvent(session).data, { read: { claude: false, codex: false, agy: false } })
  commit(session, lastModeEvent(session))
  assert.deepEqual(projections.read(session, MODE_PROJECTION_KEY), { read: { claude: false, codex: false, agy: false } })

  assert.equal(command.handler({ agent, rawInput: 'bogus' }).kind, 'error')
})

test('a command registration failure is logged and leaves injection working', async () => {
  const { home, project } = seedProject()
  const { listener, logs } = await mount({ claudeHome: home }, { withCommands: true, commandError: new Error('duplicate') })
  assert.deepEqual(logs.map(([level]) => level), ['warn'])
  assert.equal((await run(listener, { agent: fakeAgent({ cwd: project }) })).messages.length, 2)
})

test('a throwing batch switch append leaves all three sources unchanged and reports an error', async () => {
  const { commands, logs, projections, modeDefinition } = await mount({ enabledByDefault: false }, { withCommands: true })
  const session = { id: 'session-test', header: {} }
  const result = commands[0].handler({ agent: { session }, rawInput: 'all on' })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /session log rejected/)
  assert.deepEqual(projections.read(session, MODE_PROJECTION_KEY), MODE_UNSET)
  assert.deepEqual(modeDefinition.wire.view(projections.read(session, MODE_PROJECTION_KEY)), {
    sources: [{ id: 'claude', enabled: false }, { id: 'codex', enabled: false }, { id: 'agy', enabled: false }],
  })
  assert.match(logs.at(-1)[1], /cannot store the memory switch/)
})

test('the real projection service restores atomic switches and legacy records from the committed log', async () => {
  const ctx = new Context()
  await ctx.plugin(TestSessionDataService)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(CommandRuntime)
  await apply(ctx, Config({}))
  const session = openRealSession(ctx, `memory-real-${++sessionCounter}`)
  const agent = { id: session.id, session }
  assert.deepEqual(ctx.sessionProjections.getProjections(session).values[MODE_PROJECTION_KEY], {
    sources: [{ id: 'claude', enabled: false }, { id: 'codex', enabled: false }, { id: 'agy', enabled: false }],
  })
  const execution = await ctx.commands.execute(agent, '/memory all on', [], new AbortController().signal)
  assert.equal(execution.result.kind, 'success')
  assert.ok(session.snapshotEvents().some((event) => event.type === MODE_EVENT_TYPE && event.ignorable === true))
  const restored = openRealSession(ctx, `memory-real-${++sessionCounter}`, session.snapshotEvents())
  assert.deepEqual(ctx.sessionProjections.getProjections(restored).values[MODE_PROJECTION_KEY], {
    sources: [{ id: 'claude', enabled: true }, { id: 'codex', enabled: true }, { id: 'agy', enabled: true }],
  })
  const legacyEvent = { seq: 0, time: 1, type: MODE_EVENT_TYPE, ignorable: true, data: { enabled: true } }
  const legacySession = openRealSession(ctx, `memory-real-${++sessionCounter}`, [legacyEvent])
  assert.deepEqual(ctx.sessionProjections.getProjections(legacySession).values[MODE_PROJECTION_KEY], {
    sources: [{ id: 'claude', enabled: true }, { id: 'codex', enabled: false }, { id: 'agy', enabled: false }],
  })
})

test('independent per-source snapshots: turn off, partial update, partial withdrawal, and error isolation', async () => {
  const { project, claudeHome, codexHome, codexPath, agyHome } = seedAllSources()
  const { listener, commit, logs } = await mount({
    claudeHome,
    codexHome,
    agyHome,
    enabledByDefault: undefined,
    readByDefault: { claude: true, codex: true, agy: true },
  })
  const agent = fakeAgent({ cwd: project })
  const runtime = userMessage('runtime')
  const first = await run(listener, { agent, extra: [runtime] })
  assert.equal(first.messages.length, 5, 'user + 3 source snapshots + runtime')
  assert.deepEqual(first.messages.slice(1, 4).map((m) => m.source.sections[0].name), ['claude', 'codex', 'agy'])
  assert.equal(first.messages[4], runtime)
  commitAll(commit, agent.session, first, 1)

  // Same content -> nothing entered.
  assert.equal((await run(listener, { agent })).messages.length, 1)

  // Updating only Codex re-enters only Codex.
  writeFileSync(codexPath, '- codex note updated\n')
  utimesSync(codexPath, new Date(Date.now() + 5000), new Date(Date.now() + 5000))
  const updated = await run(listener, { agent })
  assert.equal(updated.messages.length, 2)
  assert.equal(updated.messages[1].source.sections[0].name, 'codex')
  commitAll(commit, agent.session, updated, 10)

  // Turning off Codex emits nothing; re-enabling while unchanged does not re-enter it.
  commit(agent.session, { type: MODE_EVENT_TYPE, seq: 20, data: { read: { codex: false } } })
  assert.equal((await run(listener, { agent })).messages.length, 1)
  commit(agent.session, { type: MODE_EVENT_TYPE, seq: 21, data: { read: { codex: true } } })
  assert.equal((await run(listener, { agent })).messages.length, 1, 'unchanged source is not re-entered after re-enable')

  // Selective compaction shadowing only Claude re-enters only Claude.
  commit(agent.session, {
    type: 'user/message',
    seq: 22,
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 21 },
    sourceEventSeqs: [1, 2],
    data: userMessage('compacted'),
  })
  const afterCompact = await run(listener, { agent })
  assert.deepEqual(afterCompact.messages.slice(1).map((m) => m.source.sections[0].name), ['claude'])
  commitAll(commit, agent.session, afterCompact, 25)

  // Removing Codex while off stays silent; re-enabling withdraws only Codex once.
  commit(agent.session, { type: MODE_EVENT_TYPE, seq: 28, data: { read: { codex: false } } })
  rmSync(codexPath)
  assert.equal((await run(listener, { agent })).messages.length, 1)
  commit(agent.session, { type: MODE_EVENT_TYPE, seq: 29, data: { read: { codex: true } } })
  const withdrawn = await run(listener, { agent })
  assert.equal(withdrawn.messages.length, 2)
  assert.equal(withdrawn.messages[1].source.sections[0].name, 'codex')
  assert.ok(withdrawn.messages[1].content[0].text.includes('no longer available'))
  commitAll(commit, agent.session, withdrawn, 30)
  assert.equal((await run(listener, { agent })).messages.length, 1, 'withdrawal deduplicated')

  // Unreadable Codex does not block AGY updates, warns once, and recovers cleanly once readable again.
  writeFileSync(codexPath, '- codex restored\n')
  const restoredFirst = await run(listener, { agent })
  commitAll(commit, agent.session, restoredFirst, 35)
  utimesSync(codexPath, 1_700_000_000, 1_700_000_000)
  chmodSync(codexPath, 0o000)
  let readable = true
  try { readFileSync(codexPath) } catch { readable = false }
  try {
    if (!readable) {
      writeFileSync(join(project, 'GEMINI.md'), '# AGY\n- updated agy\n')
      utimesSync(join(project, 'GEMINI.md'), new Date(Date.now() + 10_000), new Date(Date.now() + 10_000))
      const res = await run(listener, { agent })
      assert.deepEqual(res.messages.slice(1).map((m) => m.source.sections[0].name), ['agy'])
      assert.equal(logs.filter(([level]) => level === 'warn').length, 1)
      commitAll(commit, agent.session, res, 40)
      await run(listener, { agent })
      assert.equal(logs.filter(([level]) => level === 'warn').length, 1, 'warn once per session')
    }
  } finally {
    chmodSync(codexPath, 0o644)
  }
  assert.equal((await run(listener, { agent })).messages.length, 1, 'recovered with same content: still deduplicated')
  writeFileSync(codexPath, '- codex recovered changed\n')
  utimesSync(codexPath, new Date(Date.now() + 15_000), new Date(Date.now() + 15_000))
  assert.ok((await run(listener, { agent })).messages[1].content[0].text.includes('codex recovered changed'))
})

test('truncated whitespace-only prefix never withdraws for claude, codex, or agy', async () => {
  const { project, claudeHome, claudePath, codexHome, codexPath, agyHome, agyGlobal, agyGemini } = seedAllSources()
  rmSync(agyGlobal)
  const { listener, commit, logs } = await mount({
    claudeHome,
    codexHome,
    agyHome,
    maxChars: 20,
    codexMaxBytes: 20,
    agyMaxFileBytes: 20,
    readByDefault: { claude: true, codex: true, agy: true },
  })
  const agent = fakeAgent({ cwd: project })
  const first = await run(listener, { agent })
  assert.equal(first.messages.length, 4)
  commitAll(commit, agent.session, first, 1)

  const future = new Date(Date.now() + 5000)
  for (const file of [claudePath, codexPath, agyGemini]) {
    writeFileSync(file, ' '.repeat(100) + 'after-cap\n')
    utimesSync(file, future, future)
  }
  const during = await run(listener, { agent })
  assert.equal(during.messages.length, 1, 'none of the three sources are withdrawn')
  assert.equal(logs.filter(([level]) => level === 'warn').length, 3)

  // Genuinely blank (not truncated) still withdraws.
  const later = new Date(Date.now() + 10_000)
  for (const file of [claudePath, codexPath, agyGemini]) {
    writeFileSync(file, '\n  \n')
    utimesSync(file, later, later)
  }
  const blank = await run(listener, { agent })
  assert.equal(blank.messages.length, 4)
  for (const msg of blank.messages.slice(1)) assert.ok(msg.content[0].text.includes('no longer available'))
})

test('a mid-flight switch off suppresses only the switched-off source', async () => {
  const { project, claudeHome, codexHome } = seedAllSources()
  const { listener, projections } = await mount({
    claudeHome,
    codexHome,
    readByDefault: { claude: true, codex: true, agy: false },
  })
  const original = projections.read
  let modeReads = 0
  projections.read = (session, key) => {
    if (key === MODE_PROJECTION_KEY) {
      modeReads += 1
      if (modeReads === 2) return { read: { claude: false } }
    }
    return original(session, key)
  }
  const decision = await run(listener, { agent: fakeAgent({ cwd: project }) })
  assert.deepEqual(decision.messages.slice(1).map((m) => m.source.sections[0].name), ['codex'])
})

test('appends at the tail when claimed messages were replaced by copies, deduplicates batch, and honors gates', async () => {
  const { home, project } = seedProject()
  const { listener } = await mount({ claudeHome: home, readByDefault: { claude: true, codex: true, agy: true } })
  const claimed = [userMessage('hi')]
  const copied = await run(listener, { agent: fakeAgent({ cwd: project }), claimed, batch: [structuredClone(claimed[0])] })
  assert.deepEqual(copied.messages.map((m) => m.source.kind), ['user', SOURCE_KIND])
  const again = await run(listener, { agent: fakeAgent({ cwd: project }), extra: [copied.messages[1]] })
  assert.equal(again.messages.length, 2)

  assert.deepEqual(await listener({ agent: fakeAgent({ cwd: project }), messages: [], turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'reject' })), { kind: 'reject' })
  assert.equal((await run(listener, { agent: fakeAgent({ cwd: project }), step: 2 })).messages.length, 1)
  assert.equal((await run(listener, { agent: fakeAgent({ cwd: project }), claimed: [] })).messages.length, 0)
  assert.equal((await run(listener, { agent: fakeAgent({ cwd: project, origin: 'subagent' }) })).messages.length, 1)
  assert.equal((await run(listener, { agent: fakeAgent({}) })).messages.length, 1, 'no cwd: nothing entered, including global sources')

  const { listener: withSubagents } = await mount({ claudeHome: home, includeSubagents: true })
  assert.equal((await run(withSubagents, { agent: fakeAgent({ cwd: project, origin: 'subagent' }) })).messages.length, 2)
})

test('reuses cached renders while size and mtime hold, and honors agyIncludeGlobal: false', async () => {
  const { project, claudeHome, claudePath, agyHome, agyGemini } = seedAllSources()
  rmSync(agyGemini)
  const { listener } = await mount({ claudeHome, agyHome, agyIncludeGlobal: false, readByDefault: { claude: true, codex: false, agy: true } })
  const agent = fakeAgent({ cwd: project })
  const fixed = 1_700_000_000
  utimesSync(claudePath, fixed, fixed)
  const first = await run(listener, { agent })
  assert.equal(first.messages.length, 2, 'global AGY excluded and workspace AGY absent')
  writeFileSync(claudePath, '- claude not!\n') // same size
  utimesSync(claudePath, fixed, fixed)
  const stale = await run(listener, { agent })
  assert.equal(stale.messages[1].source.digest, first.messages[1].source.digest)
  writeFileSync(claudePath, '- claude changed!\n')
  assert.ok((await run(listener, { agent })).messages[1].content[0].text.includes('- claude changed!'))
})

test('an uninspectable memory directory never withdraws a shown index', async () => {
  const { home, project, path } = seedProject('- one\n')
  const { listener, logs, commit } = await mount({ claudeHome: home })
  const agent = fakeAgent({ cwd: project })
  const first = await run(listener, { agent })
  commitAll(commit, agent.session, first, 1)
  const dir = join(path, '..')
  chmodSync(dir, 0o000)
  let inspectable = true
  try { statSync(path) } catch { inspectable = false }
  try {
    if (!inspectable) {
      assert.equal((await run(listener, { agent })).messages.length, 1)
      assert.equal(logs.at(-1)[0], 'warn')
    }
  } finally {
    chmodSync(dir, 0o755)
  }
})

test('AGY truncated frontmatter and undersized total budget warn without withdrawing', async () => {
  const project = scratch()
  mkdirSync(join(project, '.agents', 'rules'), { recursive: true })
  const rule = join(project, '.agents', 'rules', 'only.md')
  writeFileSync(rule, '---\ntrigger: always_on\n---\nvalid\n')
  const { listener, commit, logs } = await mount({
    agyMaxFileBytes: 100,
    agyIncludeGlobal: false,
    enabledByDefault: undefined,
    readByDefault: { claude: false, codex: false, agy: true },
  })
  const agent = fakeAgent({ cwd: project })
  const first = await run(listener, { agent })
  assert.equal(first.messages.length, 2)
  commitAll(commit, agent.session, first, 1)

  writeFileSync(rule, '---\ntrigger: always_on\ndescription: "' + 'x'.repeat(200) + '"\n---\nvalid\n')
  const future = new Date(Date.now() + 5000)
  utimesSync(rule, future, future)
  const during = await run(listener, { agent })
  assert.equal(during.messages.length, 1, 'truncated frontmatter does not withdraw the shown snapshot')
  assert.equal(logs.filter(([level]) => level === 'warn').length, 1)

  // Adding a UTF-8 BOM to the same valid rule neither withdraws nor re-injects.
  writeFileSync(rule, '\uFEFF---\ntrigger: always_on\n---\nvalid\n')
  const bomTime = new Date(Date.now() + 10_000)
  utimesSync(rule, bomTime, bomTime)
  const afterBom = await run(listener, { agent })
  assert.equal(afterBom.messages.length, 1, 'BOM-prefixed identical rule does not withdraw or duplicate')

  // Undersized total budget (cannot hold wrapper + one long rule line) warns and enters nothing.
  const longDesc = 'd'.repeat(600)
  writeFileSync(rule, `---\ntrigger: model_decision\ndescription: "${longDesc}"\n---\nbody\n`)
  const tightMount = await mount({
    agyMaxTotalBytes: 1024,
    agyIncludeGlobal: false,
    enabledByDefault: undefined,
    readByDefault: { claude: false, codex: false, agy: true },
  })
  const tightAgent = fakeAgent({ cwd: project })
  const tightRes = await run(tightMount.listener, { agent: tightAgent })
  assert.equal(tightRes.messages.length, 1, 'never injects broken or empty reminder markup')
  assert.equal(tightMount.logs.filter(([level]) => level === 'warn').length, 1)
})

test('blank withdrawal reports the previously shown path rather than a newly shadowing empty file', async () => {
  const project = scratch()
  const codexHome = scratch()
  const v1 = join(codexHome, 'memories', 'memory_summary.md')
  mkdirSync(join(codexHome, 'memories'), { recursive: true })
  writeFileSync(v1, '# legacy summary\n')
  const { listener, commit } = await mount({
    codexHome,
    readByDefault: { claude: false, codex: true, agy: false },
  })
  const agent = fakeAgent({ cwd: project })
  const first = await run(listener, { agent })
  assert.equal(first.messages.length, 2)
  assert.equal(first.messages[1].source.path, v1)
  commitAll(commit, agent.session, first, 1)

  const v2 = join(codexHome, 'memories_v2', 'memory_summary.md')
  mkdirSync(join(codexHome, 'memories_v2'), { recursive: true })
  writeFileSync(v2, '   \n')
  const withdrawn = await run(listener, { agent })
  assert.equal(withdrawn.messages.length, 2)
  assert.equal(withdrawn.messages[1].source.path, v1)
  assert.ok(withdrawn.messages[1].content[0].text.includes(v1))
  assert.ok(!withdrawn.messages[1].content[0].text.includes(v2))
})

test('mode wire view reuses frozen object references across unchanged resolved switches', async () => {
  const { modeDefinition } = await mount({
    enabledByDefault: true,
    readByDefault: { claude: undefined, codex: false, agy: false },
  })
  const vUnset = modeDefinition.wire.view(MODE_UNSET)
  const vUnknown = modeDefinition.wire.view({ read: { future: true } })
  const vExplicitDefault = modeDefinition.wire.view({ read: { claude: true, codex: false } })
  const vChanged = modeDefinition.wire.view({ read: { claude: true, codex: true } })
  const vChangedAgain = modeDefinition.wire.view({ read: { codex: true, future: false } })
  assert.equal(Object.is(vUnset, vUnknown), true)
  assert.equal(Object.is(vUnset, vExplicitDefault), true)
  assert.equal(Object.is(vUnset, vChanged), false)
  assert.equal(Object.is(vChanged, vChangedAgain), true)
})

test('expands ~ in claudeHome, codexHome, and agyHome', async () => {
  const { listener } = await mount({
    claudeHome: '~/.claude-does-not-exist-for-this-test',
    codexHome: '~/.codex-does-not-exist-for-this-test',
    agyHome: '~/.gemini-does-not-exist-for-this-test',
    readByDefault: { claude: true, codex: true, agy: true },
  })
  assert.equal((await run(listener, { agent: fakeAgent({ cwd: scratch() }) })).messages.length, 1)
})
