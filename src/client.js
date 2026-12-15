/**
 * Web client half of dsh-claude-memory.
 *
 * Loaded by DSH's `__ModuleLoader__` as a closure factory with no build step.
 * Registers one compact composer tool-row button before the model selector that
 * opens a multi-select menu over `claudeMemoryMode` (`{ sources }`), showing
 * the count of enabled sources and executing `/memory <id> on|off` or
 * `/memory all on|off`. Silently hides itself if an older server serves a view
 * without `sources`.
 */

window.__ModuleLoader__.load({
  id: 'dsh-claude-memory',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const MODE_KEY = 'claudeMemoryMode'
    const COMMAND_NAME = 'memory'
    const COMMAND_DEFINITION_ID = 'dsh-claude-memory'
    const NS = 'claude-memory'
    const KNOWN_SOURCES = new Set(['claude', 'codex', 'agy'])
    const zh = {
      'button.off': '记忆：关 ▾',
      'button.count': '记忆：{enabled}/{total} ▾',
      'button.title': '选择本会话允许读取的记忆来源',
      'button.failed': '切换失败',
      'menu.title': '记忆来源',
      'menu.enableAll': '全部开启',
      'menu.disableAll': '全部关闭',
      'source.claude.label': 'Claude Code',
      'source.claude.desc': '当前项目记忆',
      'source.codex.label': 'Codex',
      'source.codex.desc': '全局记忆 · 跨项目',
      'source.agy.label': 'Antigravity',
      'source.agy.desc': '项目及全局规则',
    }
    const en = {
      'button.off': 'Memory: off ▾',
      'button.count': 'Memory: {enabled}/{total} ▾',
      'button.title': 'Choose which memory sources this session may read',
      'button.failed': 'Switch failed',
      'menu.title': 'Memory sources',
      'menu.enableAll': 'Enable all',
      'menu.disableAll': 'Disable all',
      'source.claude.label': 'Claude Code',
      'source.claude.desc': 'Current project memory',
      'source.codex.label': 'Codex',
      'source.codex.desc': 'Global memory · cross-project',
      'source.agy.label': 'Antigravity',
      'source.agy.desc': 'Project & global rules',
    }
    const pillStyle = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: 4,
      height: 28,
      padding: '0 8px',
      border: 'none',
      borderRadius: 'var(--dsw-radius-sm, 6px)',
      background: 'transparent',
      color: 'var(--dsw-alias-label-secondary, inherit)',
      font: 'inherit',
      fontSize: 13,
      lineHeight: '20px',
      whiteSpace: 'nowrap',
      cursor: 'pointer',
    }
    const menuStyle = {
      position: 'absolute',
      bottom: '100%',
      right: 0,
      marginBottom: 4,
      minWidth: 230,
      padding: 6,
      borderRadius: 'var(--dsw-radius-md, 8px)',
      border: '1px solid var(--dsw-alias-border, rgba(127, 127, 127, 0.3))',
      background: 'var(--dsw-alias-bg-elevated, Canvas)',
      color: 'var(--dsw-alias-label-primary, inherit)',
      boxShadow: '0 4px 16px rgba(0, 0, 0, 0.14)',
      zIndex: 20,
    }
    const headerStyle = {
      padding: '4px 8px 6px',
      fontSize: 12,
      fontWeight: 600,
      color: 'var(--dsw-alias-label-secondary, inherit)',
      opacity: 0.85,
    }
    const rowStyle = {
      display: 'flex',
      alignItems: 'flex-start',
      gap: 8,
      width: '100%',
      padding: '6px 8px',
      border: 'none',
      borderRadius: 'var(--dsw-radius-sm, 6px)',
      background: 'transparent',
      color: 'inherit',
      font: 'inherit',
      fontSize: 13,
      lineHeight: '18px',
      textAlign: 'left',
      cursor: 'pointer',
    }
    const descStyle = {
      display: 'block',
      fontSize: 11,
      lineHeight: '16px',
      color: 'var(--dsw-alias-label-secondary, inherit)',
      opacity: 0.78,
    }
    const footerStyle = {
      display: 'flex',
      justifyContent: 'space-between',
      gap: 8,
      marginTop: 6,
      paddingTop: 6,
      borderTop: '1px solid var(--dsw-alias-border, rgba(127, 127, 127, 0.2))',
    }
    const actionStyle = {
      padding: '4px 8px',
      border: 'none',
      borderRadius: 'var(--dsw-radius-sm, 6px)',
      background: 'transparent',
      color: 'var(--dsw-alias-label-secondary, inherit)',
      font: 'inherit',
      fontSize: 12,
      cursor: 'pointer',
    }
    const hoverBg = 'var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12))'

    /**
     * Composer tool-row multi-select menu over the host-computed mode view.
     * @param {{ available: boolean, sessionId: string, useProjection: (key: string) => { sources?: Array<{ id: string, enabled: boolean }> } | undefined, toggleMemory: (line: string) => Promise<string | null>, t: (key: string) => string }} props
     */
    function MemoryMenu({ available, sessionId, useProjection, toggleMemory, t }) {
      const mode = useProjection(MODE_KEY)
      const [open, setOpen] = React.useState(false)
      const [busy, setBusy] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [hovered, setHovered] = React.useState(null)
      const alive = React.useRef(true)
      const request = React.useRef(0)
      const container = React.useRef(null)
      const sources = Array.isArray(mode?.sources) ? mode.sources : undefined
      const sourcesKey = sources === undefined ? '' : sources.map((source) => `${source.id}:${source.enabled}`).join(',')

      React.useEffect(() => {
        alive.current = true
        return () => { alive.current = false }
      }, [])
      React.useEffect(() => {
        request.current += 1
        setBusy(null)
        setError(null)
      }, [sessionId, sourcesKey])
      React.useEffect(() => {
        setOpen(false)
        setHovered(null)
      }, [sessionId])
      React.useEffect(() => {
        if (!open || typeof document === 'undefined') return undefined
        const onPointerDown = (event) => {
          const node = container.current
          if (node !== null && typeof node.contains === 'function' && !node.contains(event.target)) {
            setOpen(false)
          }
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('pointerdown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      if (!available || sources === undefined) return null

      const enabledCount = sources.filter((source) => source.enabled).length
      const totalCount = sources.length
      const label = enabledCount === 0
        ? t('button.off')
        : t('button.count').replace('{enabled}', String(enabledCount)).replace('{total}', String(totalCount))

      const run = (key, line) => {
        if (busy !== null) return
        const token = ++request.current
        setBusy(key)
        setError(null)
        void toggleMemory(line).then((failure) => {
          if (!alive.current || request.current !== token) return
          setBusy(null)
          if (failure !== null) setError(failure)
        }, (reason) => {
          if (!alive.current || request.current !== token) return
          setBusy(null)
          setError(reason instanceof Error ? reason.message : String(reason))
        })
      }

      const trigger = React.createElement('button', {
        type: 'button',
        'aria-haspopup': 'menu',
        'aria-expanded': open,
        title: t('button.title'),
        onClick: () => setOpen((was) => !was),
        onMouseEnter: () => setHovered('trigger'),
        onMouseLeave: () => setHovered(null),
        style: { ...pillStyle, background: hovered === 'trigger' || open ? hoverBg : 'transparent' },
      }, label)

      const rows = sources.map((source) => {
        const known = KNOWN_SOURCES.has(source.id)
        const title = known ? t(`source.${source.id}.label`) : source.id
        const desc = known ? t(`source.${source.id}.desc`) : ''
        const key = `source:${source.id}`
        return React.createElement('button', {
          key: source.id,
          type: 'button',
          role: 'menuitemcheckbox',
          'aria-checked': source.enabled,
          disabled: busy !== null,
          onClick: () => run(key, `/memory ${source.id} ${source.enabled ? 'off' : 'on'}`),
          onMouseEnter: () => setHovered(key),
          onMouseLeave: () => setHovered(null),
          style: {
            ...rowStyle,
            background: hovered === key && busy === null ? hoverBg : 'transparent',
            opacity: busy === key ? 0.6 : 1,
          },
        },
        React.createElement('span', { 'aria-hidden': true, style: { width: 14, flexShrink: 0 } }, source.enabled ? '☑' : '☐'),
        React.createElement('span', { style: { display: 'flex', flexDirection: 'column', minWidth: 0 } },
          React.createElement('span', null, title),
          desc === '' ? null : React.createElement('span', { style: descStyle }, desc)))
      })

      const enableAllDisabled = busy !== null || enabledCount === totalCount
      const disableAllDisabled = busy !== null || enabledCount === 0
      const footer = React.createElement('div', { style: footerStyle },
        React.createElement('button', {
          type: 'button',
          role: 'menuitem',
          disabled: enableAllDisabled,
          onClick: () => run('all-on', '/memory all on'),
          onMouseEnter: () => setHovered('all-on'),
          onMouseLeave: () => setHovered(null),
          style: {
            ...actionStyle,
            background: hovered === 'all-on' && !enableAllDisabled ? hoverBg : 'transparent',
            opacity: enableAllDisabled ? 0.45 : 1,
            cursor: enableAllDisabled ? 'default' : 'pointer',
          },
        }, t('menu.enableAll')),
        React.createElement('button', {
          type: 'button',
          role: 'menuitem',
          disabled: disableAllDisabled,
          onClick: () => run('all-off', '/memory all off'),
          onMouseEnter: () => setHovered('all-off'),
          onMouseLeave: () => setHovered(null),
          style: {
            ...actionStyle,
            background: hovered === 'all-off' && !disableAllDisabled ? hoverBg : 'transparent',
            opacity: disableAllDisabled ? 0.45 : 1,
            cursor: disableAllDisabled ? 'default' : 'pointer',
          },
        }, t('menu.disableAll')))

      const menu = open
        ? React.createElement('div', { role: 'menu', 'aria-label': t('menu.title'), style: menuStyle },
          React.createElement('div', { style: headerStyle }, t('menu.title')),
          ...rows,
          footer)
        : null

      const status = error === null
        ? null
        : React.createElement('span', { role: 'status', title: error, style: { fontSize: 12, opacity: 0.75 } }, t('button.failed'))

      return React.createElement('span', {
        ref: container,
        style: { position: 'relative', display: 'inline-flex', alignItems: 'center', gap: 4 },
      }, trigger, menu, status)
    }

    /**
     * Mount the client half.
     * @param {object} ctx - client Cordis context with slots, remote.commands, sessions, and locale.
     */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'claude-memory: dictionaries')
      ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
        name: 'conversation.input.right',
        id: 'memory',
        order: 0,
        locale: NS,
        inject: (sessionId) => ({
          available: ctx.sessions.subagentAddress(sessionId) === undefined,
          sessionId,
          toggleMemory: async (line) => {
            const catalog = await ctx.remote.commands.list(sessionId)
            if (!catalog.ok) return `${catalog.error.message} (${catalog.error.code})`
            const descriptor = catalog.value.find((entry) => entry.name === COMMAND_NAME)
            if (descriptor?.definitionId !== COMMAND_DEFINITION_ID) return `/${COMMAND_NAME} is not available for this plugin`
            const result = await ctx.remote.commands.execute(sessionId, line, [])
            if (!result.ok) return `${result.error.message} (${result.error.code})`
            if (result.value === undefined) return `unknown command: ${line}`
            if (result.value.result?.kind === 'error') return result.value.result.text ?? `command failed: ${line}`
            return null
          },
        }),
      }, MemoryMenu))
    }

    exports.name = 'claude-memory-ui'
    exports.inject = ['slots', 'remote', 'remote.commands', 'sessions', 'locale']
    exports.apply = apply
    return module.exports
  },
})
