import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname, join } from 'node:path'
import { COMMAND_DEFINITION_ID } from '../src/index.js'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

function createHarness() {
  const states = []
  const refs = []
  const effects = []
  let stateIndex = 0
  let refIndex = 0
  let effectIndex = 0
  const React = {
    createElement(type, props, ...children) {
      const flat = children.flat().filter((child) => child !== null && child !== undefined && child !== false)
      return {
        type,
        props: {
          ...(props ?? {}),
          ...(flat.length === 0 ? {} : { children: flat.length === 1 ? flat[0] : flat }),
        },
      }
    },
    useState(initial) {
      const idx = stateIndex++
      if (!(idx in states)) states[idx] = initial
      const set = (next) => { states[idx] = typeof next === 'function' ? next(states[idx]) : next }
      return [states[idx], set]
    },
    useRef(initial) {
      const idx = refIndex++
      if (!(idx in refs)) refs[idx] = { current: initial }
      return refs[idx]
    },
    useEffect(fn, deps) {
      const idx = effectIndex++
      const prev = effects[idx]
      const changed = prev === undefined || deps === undefined
        || prev.deps.length !== deps.length
        || deps.some((dep, i) => !Object.is(dep, prev.deps[i]))
      if (changed) {
        prev?.cleanup?.()
        const cleanup = fn()
        effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
      }
    },
  }
  const render = (component, props) => {
    stateIndex = 0
    refIndex = 0
    effectIndex = 0
    return component(props)
  }
  const unmount = () => {
    for (const effect of effects) effect?.cleanup?.()
  }
  return { React, render, unmount }
}

function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  const children = node.props?.children
  if (Array.isArray(children)) for (const child of children) findAll(child, predicate, out)
  else if (children !== undefined) findAll(children, predicate, out)
  return out
}

const textOf = (node) => {
  if (typeof node === 'string') return node
  if (!node || typeof node !== 'object') return ''
  const children = node.props?.children
  if (Array.isArray(children)) return children.map(textOf).join(' ')
  return textOf(children)
}

const harness = createHarness()
let loaderId
let clientExports
globalThis.window = {
  __ModuleLoader__: {
    load({ id, factory }) {
      loaderId = id
      clientExports = factory((specifier) => {
        assert.equal(specifier, 'react')
        return harness.React
      })
    },
  },
}
await import('../src/client.js')
delete globalThis.window

test('client bundle registers the memory menu, validates command ownership, and dispatches toggles', async () => {
  assert.equal(loaderId, pkg.name)
  assert.equal(clientExports.name, 'claude-memory-ui')
  assert.deepEqual(clientExports.inject, ['slots', 'remote', 'remote.commands', 'sessions', 'locale'])

  let dictionaries
  let registration
  const executed = []
  let reply = { ok: true, value: { result: { kind: 'success' } } }
  let catalog = { ok: true, value: [{ name: 'memory', definitionId: COMMAND_DEFINITION_ID }] }
  const ctx = {
    effect(fn) { fn(); return () => {} },
    locale: { register(namespace, dictionary) { dictionaries = { namespace, dictionary } } },
    sessions: { subagentAddress: () => undefined },
    slots: {
      inject(name, fn) {
        assert.equal(name, 'conversation.input.right')
        return fn()
      },
      register(definition, component) {
        registration = { definition, component }
        return () => {}
      },
    },
    remote: {
      commands: {
        async list() { return catalog },
        async execute(...args) { executed.push(args); return reply },
      },
    },
  }

  clientExports.apply(ctx)
  assert.equal(dictionaries.namespace, 'claude-memory')
  assert.equal(dictionaries.dictionary.zh['source.codex.desc'], '全局记忆 · 跨项目')
  assert.equal(registration.definition.id, 'memory')

  const injected = registration.definition.inject('session-1')
  assert.equal(injected.available, true)
  assert.equal(await injected.toggleMemory('/memory codex on'), null)
  assert.deepEqual(executed, [['session-1', '/memory codex on', []]])

  catalog = { ok: true, value: [{ name: 'memory', definitionId: 'someone-else' }] }
  assert.equal(await injected.toggleMemory('/memory codex on'), '/memory is not available for this plugin')
  catalog = { ok: false, error: { message: 'down', code: 'C' } }
  assert.equal(await injected.toggleMemory('/memory codex on'), 'down (C)')
  catalog = { ok: true, value: [{ name: 'memory', definitionId: COMMAND_DEFINITION_ID }] }

  reply = { ok: false, error: { message: 'no', code: 'E' } }
  assert.equal(await injected.toggleMemory('/memory off'), 'no (E)')
  reply = { ok: true, value: undefined }
  assert.equal(await injected.toggleMemory('/memory off'), 'unknown command: /memory off')
  reply = { ok: true, value: { result: { kind: 'error', text: 'rejected' } } }
  assert.equal(await injected.toggleMemory('/memory off'), 'rejected')

  ctx.sessions.subagentAddress = () => ({ parentSessionId: 'parent' })
  assert.equal(registration.definition.inject('session-2').available, false)

  const t = (key) => dictionaries.dictionary.zh[key] ?? key
  const sent = []
  const toggleMemory = (line) => { sent.push(line); return Promise.resolve(null) }
  const listeners = new Map()
  globalThis.document = {
    addEventListener(type, fn) { listeners.set(type, fn) },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type) },
  }

  try {
    // Missing view, legacy `{ enabled }` view, and subagent all render null.
    assert.equal(harness.render(registration.component, { available: true, sessionId: 's1', useProjection: () => undefined, toggleMemory, t }), null)
    assert.equal(harness.render(registration.component, { available: true, sessionId: 's1', useProjection: () => ({ enabled: true }), toggleMemory, t }), null)
    const allOff = { sources: [{ id: 'claude', enabled: false }, { id: 'codex', enabled: false }, { id: 'agy', enabled: false }] }
    assert.equal(harness.render(registration.component, { available: false, sessionId: 's2', useProjection: () => allOff, toggleMemory, t }), null)

    // Closed button shows `记忆：关 ▾`.
    let tree = harness.render(registration.component, { available: true, sessionId: 's1', useProjection: () => allOff, toggleMemory, t })
    const trigger = findAll(tree, (n) => n.props?.['aria-haspopup'] === 'menu')[0]
    assert.equal(trigger.props.children, '记忆：关 ▾')
    assert.equal(findAll(tree, (n) => n.props?.role === 'menu').length, 0)

    // Open menu and inspect 2/3 state.
    trigger.props.onClick()
    const twoOn = { sources: [{ id: 'claude', enabled: true }, { id: 'codex', enabled: false }, { id: 'agy', enabled: true }] }
    tree = harness.render(registration.component, { available: true, sessionId: 's1', useProjection: () => twoOn, toggleMemory, t })
    tree.props.ref.current = { contains: (target) => target === 'inside' }
    assert.equal(findAll(tree, (n) => n.props?.['aria-haspopup'] === 'menu')[0].props.children, '记忆：2/3 ▾')
    const items = findAll(tree, (n) => n.props?.role === 'menuitemcheckbox')
    assert.equal(items.length, 3)
    assert.equal(items[0].props['aria-checked'], true)
    assert.equal(items[1].props['aria-checked'], false)
    assert.ok(textOf(items[1]).includes('全局记忆 · 跨项目'))
    items[1].props.onClick()
    await Promise.resolve()
    assert.equal(sent.at(-1), '/memory codex on')

    // Re-render clears busy, then test Enable all / Disable all.
    tree = harness.render(registration.component, { available: true, sessionId: 's1', useProjection: () => ({ sources: [{ id: 'claude', enabled: true }, { id: 'codex', enabled: false }, { id: 'agy', enabled: false }] }), toggleMemory, t })
    const actions = findAll(tree, (n) => n.props?.role === 'menuitem')
    assert.equal(actions.length, 2)
    assert.equal(actions[0].props.disabled, false)
    assert.equal(actions[1].props.disabled, false)
    actions[0].props.onClick()
    await Promise.resolve()
    assert.equal(sent.at(-1), '/memory all on')

    const allOn = { sources: [{ id: 'claude', enabled: true }, { id: 'codex', enabled: true }, { id: 'agy', enabled: true }] }
    tree = harness.render(registration.component, { available: true, sessionId: 's1', useProjection: () => allOn, toggleMemory, t })
    const allOnActions = findAll(tree, (n) => n.props?.role === 'menuitem')
    assert.equal(allOnActions[0].props.disabled, true)
    allOnActions[1].props.onClick()
    await Promise.resolve()
    assert.equal(sent.at(-1), '/memory all off')

    // Escape closes the menu; outside pointerdown closes after reopening.
    listeners.get('keydown')({ key: 'Escape' })
    tree = harness.render(registration.component, { available: true, sessionId: 's1', useProjection: () => allOn, toggleMemory, t })
    assert.equal(findAll(tree, (n) => n.props?.role === 'menu').length, 0)

    findAll(tree, (n) => n.props?.['aria-haspopup'] === 'menu')[0].props.onClick()
    tree = harness.render(registration.component, { available: true, sessionId: 's1', useProjection: () => allOn, toggleMemory, t })
    tree.props.ref.current = { contains: (target) => target === 'inside' }
    listeners.get('pointerdown')({ target: 'inside' })
    tree = harness.render(registration.component, { available: true, sessionId: 's1', useProjection: () => allOn, toggleMemory, t })
    assert.equal(findAll(tree, (n) => n.props?.role === 'menu').length, 1)
    listeners.get('pointerdown')({ target: 'outside' })
    tree = harness.render(registration.component, { available: true, sessionId: 's1', useProjection: () => allOn, toggleMemory, t })
    assert.equal(findAll(tree, (n) => n.props?.role === 'menu').length, 0)
  } finally {
    harness.unmount()
    delete globalThis.document
  }
})

test('package.json exposes the web client bundle and ships src/', () => {
  assert.equal(pkg.exports['./client'], './src/client.js')
  assert.equal(pkg.dsh?.client?.platform, 'web')
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('src'))
  assert.equal(existsSync(new URL(pkg.exports['./client'], new URL('../', import.meta.url))), true)
})

function loadNpmSemver() {
  const req = createRequire(import.meta.url)
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const npmBin = join(dir, 'npm')
    if (!existsSync(npmBin)) continue
    try {
      const npmRoot = dirname(dirname(realpathSync(npmBin)))
      return req(join(npmRoot, 'node_modules', 'semver'))
    } catch {
      // Try next PATH entry.
    }
  }
  return undefined
}

test('package.json host dependency ranges satisfy supported prerelease and stable versions', (t) => {
  const semver = loadNpmSemver()
  if (semver === undefined) {
    t.skip('npm bundled semver not found on PATH')
    return
  }
  const hostDeps = [
    ...Object.entries(pkg.peerDependencies ?? {}),
    ...Object.entries(pkg.devDependencies ?? {}),
  ].filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
  assert.ok(hostDeps.length >= 6)
  for (const [name, range] of hostDeps) {
    assert.equal(semver.satisfies('0.2.3-alpha.4', range), true, `${name}@${range} should satisfy 0.2.3-alpha.4`)
    assert.equal(semver.satisfies('0.3.0-rc.2', range), true, `${name}@${range} should satisfy 0.3.0-rc.2`)
    assert.equal(semver.satisfies('0.3.0', range), true, `${name}@${range} should satisfy 0.3.0`)
    assert.equal(semver.satisfies('0.4.0', range), true, `${name}@${range} should satisfy 0.4.0`)
  }
  assert.equal(semver.satisfies('3.20.0', pkg.peerDependencies['@deepseek-ai/schemastery']), true)
  assert.equal(semver.satisfies('4.2.0', pkg.devDependencies['@deepseek-ai/cordis']), true)
})
