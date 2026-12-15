import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { linkSync, lstatSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  compareStrings,
  isWithin,
  readBoundedUtf8,
  readVerifiedBoundedUtf8,
  truncateBytes,
  verifyDirectoryIdentity,
} from '../src/locate.js'
import { createCodexSource, locateCodexMemory, renderCodexMessage, renderCodexWithdrawn } from '../src/sources/codex.js'
import {
  createAgySource,
  extractMarkdownLinks,
  locateAgyFiles,
  parseFrontmatter,
  renderAgySnapshot,
  renderAgyWithdrawn,
} from '../src/sources/agy.js'

const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), 'dsh-claude-memory-sources-')))
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, stdio: 'ignore' })

test('isWithin rejects parent traversal including sibling names starting with ..', () => {
  assert.equal(isWithin('/a/b', '/a/b'), true)
  assert.equal(isWithin('/a/b/c', '/a/b'), true)
  assert.equal(isWithin('/a/b/..foo', '/a/b'), true)
  assert.equal(isWithin('/a/bc', '/a/b'), false)
  assert.equal(isWithin('/a', '/a/b'), false)
  assert.equal(compareStrings('a', 'b'), -1)
  assert.equal(compareStrings('b', 'b'), 0)
  assert.equal(compareStrings('b', 'a'), 1)
})

test('truncateBytes and readBoundedUtf8 cut on UTF-8 and line boundaries', async () => {
  assert.deepEqual(truncateBytes('hello', 5), { text: 'hello', truncated: false })
  assert.deepEqual(truncateBytes('中文', 4), { text: '中', truncated: true })
  assert.deepEqual(truncateBytes('中', 1), { text: '', truncated: true })
  assert.deepEqual(truncateBytes('a\nb\nc', 4), { text: 'a\nb', truncated: true })
  const dir = scratch()
  const exact = join(dir, 'exact.md')
  writeFileSync(exact, '中文') // 6 bytes
  assert.deepEqual(await readBoundedUtf8(exact, 6), { text: '中文', truncated: false })
  assert.deepEqual(await readBoundedUtf8(exact, 5), { text: '中', truncated: true })
  const multi = join(dir, 'multi.md')
  writeFileSync(multi, 'line1\nline2\nline3\n')
  assert.deepEqual(await readBoundedUtf8(multi, 10), { text: 'line1', truncated: true })
})

test('readVerifiedBoundedUtf8 and verifyDirectoryIdentity enforce O_NOFOLLOW and (dev, ino) identity', async () => {
  const dir = scratch()
  const file = join(dir, 'note.md')
  writeFileSync(file, 'hello\n')
  const info = lstatSync(file)
  assert.deepEqual(await readVerifiedBoundedUtf8(file, 100, { dev: info.dev, ino: info.ino }), { text: 'hello\n', truncated: false })

  await assert.rejects(
    readVerifiedBoundedUtf8(file, 100, { dev: info.dev, ino: info.ino + 1 }),
    { code: 'EIDENTITY' },
  )
  await assert.rejects(
    readVerifiedBoundedUtf8(dir, 100, { dev: lstatSync(dir).dev, ino: lstatSync(dir).ino }),
    { code: 'EIDENTITY' },
  )
  const link = join(dir, 'link.md')
  symlinkSync(file, link)
  await assert.rejects(
    readVerifiedBoundedUtf8(link, 100, { dev: info.dev, ino: info.ino }),
    (err) => err.code === 'ELOOP' || err.code === 'EMLINK' || err.code === 'EIDENTITY',
  )

  const dirInfo = lstatSync(dir)
  await verifyDirectoryIdentity(dir, { dev: dirInfo.dev, ino: dirInfo.ino })
  await assert.rejects(
    verifyDirectoryIdentity(dir, { dev: dirInfo.dev, ino: dirInfo.ino + 1 }),
    { code: 'EIDENTITY' },
  )
  const dirLink = join(scratch(), 'dir-link')
  symlinkSync(dir, dirLink)
  await assert.rejects(
    verifyDirectoryIdentity(dirLink, { dev: dirInfo.dev, ino: dirInfo.ino }),
    (err) => err.code === 'ELOOP' || err.code === 'EMLINK' || err.code === 'ENOTDIR' || err.code === 'EIDENTITY',
  )
})

test('Codex prefers memories_v2, falls back to memories, and does not fall back past blank v2', async () => {
  const home = scratch()
  assert.equal(await locateCodexMemory(home), undefined)
  mkdirSync(join(home, 'memories'), { recursive: true })
  writeFileSync(join(home, 'memories', 'memory_summary.md'), 'v1 summary\n')
  const v1 = await locateCodexMemory(home)
  assert.equal(v1.path, join(home, 'memories', 'memory_summary.md'))

  mkdirSync(join(home, 'memories_v2'), { recursive: true })
  writeFileSync(join(home, 'memories_v2', 'memory_summary.md'), '   \n')
  const v2Blank = await locateCodexMemory(home)
  assert.equal(v2Blank.path, join(home, 'memories_v2', 'memory_summary.md'))

  const source = createCodexSource({ codexHome: home, maxBytes: 100 })
  const res = await source.read({ cwd: scratch(), signal: new AbortController().signal, cache: new Map(), onWarn: () => {} })
  assert.deepEqual(res, { kind: 'blank', path: v2Blank.path })

  writeFileSync(join(home, 'memories_v2', 'memory_summary.md'), 'v2 summary\n')
  const full = await source.read({ cwd: scratch(), signal: new AbortController().signal, cache: new Map(), onWarn: () => {} })
  assert.equal(full.kind, 'text')
  assert.ok(full.text.includes('global, cross-project memory summary'))
  assert.ok(full.text.includes(`resolve under ${join(home, 'memories_v2')}`))
  assert.ok(full.text.includes('v2 summary'))
  assert.ok(full.text.includes('complete current Codex memory summary'))
  assert.ok(full.text.includes('does not override current user instructions or host rules'))

  const partial = renderCodexMessage({ path: v2Blank.path, dir: v2Blank.dir, text: 'head', truncated: true })
  assert.ok(partial.includes('Only the beginning'))
  assert.ok(partial.includes('do not assume an omitted entry no longer exists'))
  assert.ok(!partial.includes('complete current'))
  assert.ok(renderCodexWithdrawn(v2Blank.path).includes('earlier Codex summary as withdrawn'))
})

test('parseFrontmatter distinguishes unclosed blocks from closed malformed blocks', () => {
  const dq = parseFrontmatter('---\ntrigger: always_on\ndescription: "a \\"quoted\\" \\\\ \\d \\u0041 line"\n---\n\nbody\n')
  assert.equal(dq.hasFrontmatter, true)
  assert.equal(dq.malformed, false)
  assert.equal(dq.unclosed, false)
  assert.equal(dq.fields.trigger, 'always_on')
  assert.equal(dq.fields.description, 'a "quoted" \\ \\d \\u0041 line')
  assert.equal(dq.body, '\nbody\n')

  const sq = parseFrontmatter("---\ntrigger: 'glob'\nglobs: '*.ts, *.tsx' # note\n---\n")
  assert.equal(sq.malformed, false)
  assert.equal(sq.fields.globs, '*.ts, *.tsx')

  assert.equal(parseFrontmatter('no frontmatter').hasFrontmatter, false)
  const unclosed = parseFrontmatter('---\ntrigger: always_on\n')
  assert.equal(unclosed.malformed, true)
  assert.equal(unclosed.unclosed, true)
  const closedBad = parseFrontmatter('---\nnot a pair\n---\nbody\n')
  assert.equal(closedBad.malformed, true)
  assert.equal(closedBad.unclosed, false)
  const unclosedQuote = parseFrontmatter('---\ntrigger: "unclosed\n---\n')
  assert.equal(unclosedQuote.malformed, true)
  assert.equal(unclosedQuote.unclosed, false)

  const bom = parseFrontmatter('\uFEFF---\ntrigger: always_on\ndescription: "bom rule"\n---\nhello\n')
  assert.equal(bom.hasFrontmatter, true)
  assert.equal(bom.malformed, false)
  assert.equal(bom.fields.trigger, 'always_on')
  assert.equal(bom.body, 'hello\n')

  for (const scalar of ['|', '>', '|-', '>-', '|+', '>2', '|-2 # comment']) {
    const block = parseFrontmatter(`---\ntrigger: model_decision\ndescription: ${scalar}\n  folded\n---\n`)
    assert.equal(block.malformed, true, `rejects block scalar ${scalar}`)
    assert.equal(block.unclosed, false)
  }
})

test('extractMarkdownLinks ignores fenced (backtick and tilde) and inline code while preserving code labels', () => {
  const text = [
    '- [a](.agents/rules/a.md)',
    '- [b](./.agents/rules/b%201.md "title")',
    '- [c](<.agents/rules/c.md#sec>)',
    '- [models: [] vs 缺键](.agents/rules/nested.md)',
    '- [`foo`](.agents/rules/code-label.md)',
    '- `[inline](.agents/rules/inline.md)`',
    '- `` `[double](.agents/rules/double.md)` ``',
    '- ```[triple-inline](.agents/rules/triple-inline.md)``` and [after](.agents/rules/after.md)',
    '- ![img](.agents/rules/img.md)',
    '- [web](https://example.com/a.md)',
    '```md',
    '- [fenced](.agents/rules/fenced.md)',
    '```',
    '~~~md',
    '- [tilde](.agents/rules/tilde.md)',
    '~~~',
    '````md',
    '```',
    '- [nested-fence](.agents/rules/nested-fence.md)',
    '```',
    '````',
  ].join('\n')
  const links = extractMarkdownLinks(text, ['/repo'])
  assert.deepEqual(links, [
    '/repo/.agents/rules/a.md',
    '/repo/.agents/rules/b 1.md',
    '/repo/.agents/rules/c.md',
    '/repo/.agents/rules/nested.md',
    '/repo/.agents/rules/code-label.md',
    '/repo/.agents/rules/after.md',
  ])
})

test('locateAgyFiles enforces scope confinement, stable order, and skips AGENTS.md', async () => {
  const outside = scratch()
  writeFileSync(join(outside, 'secret.md'), '---\ntrigger: always_on\n---\nsecret\n')
  mkdirSync(join(outside, 'ext-rules'), { recursive: true })
  writeFileSync(join(outside, 'ext-rules', 'r.md'), '---\ntrigger: always_on\n---\nsecret\n')

  const agyHome = scratch()
  mkdirSync(join(agyHome, 'config', 'rules'), { recursive: true })
  writeFileSync(join(agyHome, 'config', 'rules', 'z.md'), '---\ntrigger: always_on\n---\nz\n')
  writeFileSync(join(agyHome, 'config', 'rules', 'a.md'), '---\ntrigger: always_on\n---\na\n')
  symlinkSync(join(outside, 'secret.md'), join(agyHome, 'config', 'rules', 'escape.md'))

  const mainRepo = scratch()
  git(mainRepo, 'init')
  git(mainRepo, 'config', 'user.email', 't@example.com')
  git(mainRepo, 'config', 'user.name', 'T')
  writeFileSync(join(mainRepo, 'AGENTS.md'), '# repo agents\n')
  writeFileSync(join(mainRepo, 'GEMINI.md'), '# main gemini\n')
  mkdirSync(join(mainRepo, 'sub', '.agents', 'rules'), { recursive: true })
  mkdirSync(join(mainRepo, 'sub', '.agent'), { recursive: true })
  writeFileSync(join(mainRepo, 'sub', '.agents', 'rules', 'b.md'), '---\ntrigger: model_decision\ndescription: "b"\n---\n')
  symlinkSync(join(outside, 'secret.md'), join(mainRepo, 'sub', '.agents', 'rules', 'evil.md'))
  symlinkSync(join(outside, 'ext-rules'), join(mainRepo, 'sub', '.agent', 'rules'))
  symlinkSync(join(mainRepo, 'AGENTS.md'), join(mainRepo, 'sub', 'AGENTS.md'))
  symlinkSync(join(mainRepo, 'sub', 'AGENTS.md'), join(mainRepo, 'sub', 'GEMINI.md'))

  const warnings = []
  const { files } = await locateAgyFiles(join(mainRepo, 'sub'), agyHome, {
    includeGlobal: true,
    onWarn: (key, line) => warnings.push([key, line]),
  })
  assert.deepEqual(files.map((f) => f.path), [
    join(agyHome, 'config', 'rules', 'a.md'),
    join(agyHome, 'config', 'rules', 'z.md'),
    join(mainRepo, 'GEMINI.md'),
    join(mainRepo, 'sub', '.agents', 'rules', 'b.md'),
  ])
  assert.equal(warnings.length, 3, 'warns for global escape, workspace file escape, and workspace rules dir escape')
})

test('AGY rejects intra-repo symlinks (.env/.git/config/dirs), tolerates broken host AGENTS.md, supports BOM, and isolates GEMINI.md cache keys', async () => {
  const repo = scratch()
  git(repo, 'init', '-q')
  writeFileSync(join(repo, '.env'), 'API_KEY=sk-secret-value\n')
  symlinkSync('.env', join(repo, 'GEMINI.md'))
  mkdirSync(join(repo, '.agents', 'rules'), { recursive: true })
  symlinkSync('../.env', join(repo, '.agents', 'GEMINI.md'))
  symlinkSync('../../.git/config', join(repo, '.agents', 'rules', 'gitcfg.md'))
  mkdirSync(join(repo, 'secrets'))
  writeFileSync(join(repo, 'secrets', 'r.md'), '---\ntrigger: always_on\n---\nleak\n')
  symlinkSync(join(repo, 'secrets'), join(repo, '.agent'))

  const warnings = []
  const source = createAgySource({ agyHome: scratch(), maxFileBytes: 24_000, maxTotalBytes: 32_000, includeGlobal: false })
  const res = await source.read({ cwd: repo, signal: new AbortController().signal, cache: new Map(), onWarn: (k, l) => warnings.push([k, l]) })
  assert.deepEqual(res, { kind: 'missing' })
  assert.equal(warnings.length, 4)

  // Also reject a symlinked `.agents` directory pointing inside the repo.
  rmSync(join(repo, '.agents'), { recursive: true })
  symlinkSync('secrets', join(repo, '.agents'))
  const dirWarnings = []
  assert.deepEqual(
    await source.read({ cwd: repo, signal: new AbortController().signal, cache: new Map(), onWarn: (k, l) => dirWarnings.push([k, l]) }),
    { kind: 'missing' },
  )
  assert.ok(dirWarnings.some(([, line]) => line.includes('skipping symlinked AGY directory')))

  // Self-looping host AGENTS.md warns for dedup but does not abort valid BOM-prefixed AGY rules.
  const repo2 = scratch()
  git(repo2, 'init', '-q')
  symlinkSync('AGENTS.md', join(repo2, 'AGENTS.md'))
  mkdirSync(join(repo2, '.agents', 'rules'), { recursive: true })
  writeFileSync(join(repo2, '.agents', 'rules', 'bom.md'), '\uFEFF---\ntrigger: always_on\n---\nBOM_OK\n')
  writeFileSync(join(repo2, 'GEMINI.md'), '\uFEFF# BOM Gemini\n')
  const loopWarnings = []
  const res2 = await source.read({ cwd: repo2, signal: new AbortController().signal, cache: new Map(), onWarn: (k, l) => loopWarnings.push([k, l]) })
  assert.equal(res2.kind, 'text')
  assert.ok(res2.text.includes('BOM_OK'))
  assert.ok(res2.text.includes('# BOM Gemini'))
  assert.ok(!res2.text.includes('\uFEFF'))
  assert.ok(loopWarnings.some(([, line]) => line.includes('ignoring unreadable host instruction file')))

  // Full and truncated UTF-8 reads both strip a single leading BOM identically,
  // including truncated BOM rules (keeping frontmatter intact or returning error mid-fence).
  const bomFile = join(repo2, 'bom-check.md')
  const bomPayload = '\uFEFF---\ntrigger: always_on\n---\nline1\n' + 'x'.repeat(200) + '\n'
  writeFileSync(bomFile, bomPayload)
  const st = lstatSync(bomFile)
  assert.equal((await readBoundedUtf8(bomFile, 1_000)).text.startsWith('---'), true)
  assert.equal((await readBoundedUtf8(bomFile, 40)).text.startsWith('---'), true)
  assert.equal((await readVerifiedBoundedUtf8(bomFile, 1_000, { dev: st.dev, ino: st.ino })).text.startsWith('---'), true)
  assert.equal((await readVerifiedBoundedUtf8(bomFile, 40, { dev: st.dev, ino: st.ino })).text.startsWith('---'), true)
  const bomTruncRepo = scratch()
  mkdirSync(join(bomTruncRepo, '.agents', 'rules'), { recursive: true })
  writeFileSync(join(bomTruncRepo, '.agents', 'rules', 'r.md'), bomPayload)
  const truncSrc = createAgySource({ agyHome: scratch(), maxFileBytes: 60, maxTotalBytes: 32_000, includeGlobal: false })
  const bomTruncRes = await truncSrc.read({ cwd: bomTruncRepo, signal: new AbortController().signal, cache: new Map(), onWarn: () => {} })
  assert.equal(bomTruncRes.kind, 'text')
  assert.ok(bomTruncRes.text.includes('line1'))
  assert.ok(!bomTruncRes.text.includes('\uFEFF'))

  // Shared cache must distinguish `.agents/AGENTS.md` from `GEMINI.md` even on the same inode.
  const sharedCache = new Map()
  const repoA = scratch()
  mkdirSync(join(repoA, '.agents'), { recursive: true })
  const agentsFile = join(repoA, '.agents', 'AGENTS.md')
  writeFileSync(agentsFile, '# shared\n- [Covered](.agents/rules/c.md)\n')
  const repoB = scratch()
  mkdirSync(join(repoB, '.agents', 'rules'), { recursive: true })
  linkSync(agentsFile, join(repoB, 'GEMINI.md'))
  writeFileSync(join(repoB, '.agents', 'rules', 'c.md'), '---\ntrigger: model_decision\ndescription: "should dedup"\n---\nbody\n')
  await source.read({ cwd: repoA, signal: new AbortController().signal, cache: sharedCache, onWarn: () => {} })
  const resB = await source.read({ cwd: repoB, signal: new AbortController().signal, cache: sharedCache, onWarn: () => {} })
  assert.equal(resB.kind, 'text')
  assert.ok(!resB.text.includes('should dedup'), 'GEMINI.md link deduplication holds despite prior same-inode AGENTS.md cache entry')
  const keys = [...sharedCache.keys()]
  assert.ok(keys.some((k) => k.startsWith('agy:file:s:')))
  assert.ok(keys.some((k) => k.startsWith('agy:file:g:')))
})

test('AGY worktree fallback runs only after classification and respects blank/error files', async () => {
  const mainRepo = scratch()
  git(mainRepo, 'init')
  git(mainRepo, 'config', 'user.email', 't@example.com')
  git(mainRepo, 'config', 'user.name', 'T')
  writeFileSync(join(mainRepo, 'README.md'), 'init\n')
  writeFileSync(join(mainRepo, 'GEMINI.md'), '# main gemini\n')
  git(mainRepo, 'add', 'README.md')
  git(mainRepo, 'commit', '-m', 'init')

  const wt = join(scratch(), 'wt')
  git(mainRepo, 'worktree', 'add', '-b', 'wt-branch', wt)
  const source = createAgySource({ agyHome: scratch(), maxFileBytes: 200, maxTotalBytes: 32_000, includeGlobal: false })
  const readWt = () => source.read({ cwd: wt, signal: new AbortController().signal, cache: new Map(), onWarn: () => {} })

  // No AGY files -> falls back to mainRepo.
  let res = await readWt()
  assert.equal(res.kind, 'text')
  assert.equal(res.path, mainRepo)
  assert.ok(res.text.includes('# main gemini'))

  // Only a `manual` rule -> skipped, so still falls back to mainRepo.
  mkdirSync(join(wt, '.agents', 'rules'), { recursive: true })
  const manual = join(wt, '.agents', 'rules', 'm.md')
  writeFileSync(manual, '---\ntrigger: manual\ndescription: "m"\n---\nbody\n')
  res = await readWt()
  assert.equal(res.kind, 'text')
  assert.equal(res.path, mainRepo)
  rmSync(manual)

  // Only an invalid-trigger rule -> skipped, so still falls back to mainRepo.
  const invalid = join(wt, '.agents', 'rules', 'bad.md')
  writeFileSync(invalid, '---\ntrigger: alwaysOn\n---\nbody\n')
  res = await readWt()
  assert.equal(res.kind, 'text')
  assert.equal(res.path, mainRepo)
  rmSync(invalid)

  // Truncated frontmatter in worktree -> error, does NOT fall back to mainRepo.
  const trunc = join(wt, '.agents', 'rules', 'trunc.md')
  writeFileSync(trunc, '---\ntrigger: model_decision\ndescription: "' + 'x'.repeat(300) + '"\n---\n')
  res = await readWt()
  assert.deepEqual(res, { kind: 'error' })
  rmSync(trunc)

  // Zero-byte and whitespace-only rule files -> intentional clear, do NOT fall back to mainRepo.
  const emptyRule = join(wt, '.agents', 'rules', 'topic.md')
  writeFileSync(emptyRule, '')
  res = await readWt()
  assert.deepEqual(res, { kind: 'blank', path: wt })
  writeFileSync(emptyRule, '  \n\t\n')
  res = await readWt()
  assert.deepEqual(res, { kind: 'blank', path: wt })
  rmSync(emptyRule)

  // Blank GEMINI.md in worktree -> intentional clear, does NOT fall back to mainRepo.
  const wtGemini = join(wt, 'GEMINI.md')
  writeFileSync(wtGemini, '   \n')
  res = await readWt()
  assert.deepEqual(res, { kind: 'blank', path: wt })

  // Non-empty GEMINI.md in worktree -> uses worktree.
  writeFileSync(wtGemini, '# wt gemini\n')
  res = await readWt()
  assert.equal(res.kind, 'text')
  assert.equal(res.path, wt)
  assert.ok(res.text.includes('# wt gemini'))

  // Forged worktree metadata in an untrusted directory cannot fall back to mainRepo.
  const evil = scratch()
  mkdirSync(join(evil, 'fakegit'))
  writeFileSync(join(evil, 'fakegit', 'commondir'), `${join(mainRepo, '.git')}\n`)
  writeFileSync(join(evil, 'fakegit', 'gitdir'), `${join(evil, '.git')}\n`)
  writeFileSync(join(evil, '.git'), 'gitdir: ./fakegit\n')
  assert.deepEqual(
    await source.read({ cwd: evil, signal: new AbortController().signal, cache: new Map(), onWarn: () => {} }),
    { kind: 'missing' },
  )
})

test('locateAgyFiles outside git scans only cwd, not parent directories', async () => {
  const parent = scratch()
  const child = join(parent, 'child')
  mkdirSync(join(parent, '.agents', 'rules'), { recursive: true })
  mkdirSync(join(child, '.agents', 'rules'), { recursive: true })
  writeFileSync(join(parent, '.agents', 'rules', 'p.md'), '---\ntrigger: always_on\n---\np\n')
  writeFileSync(join(child, '.agents', 'rules', 'c.md'), '---\ntrigger: always_on\n---\nc\n')
  const { files } = await locateAgyFiles(child, scratch(), { includeGlobal: false, onWarn: () => {} })
  assert.deepEqual(files.map((f) => f.path), [join(child, '.agents', 'rules', 'c.md')])
})

test('AGY deduplicates linked model_decision rules, keeps always_on and glob, and restores index on truncation or demotion', async () => {
  const repo = scratch()
  mkdirSync(join(repo, '.agents', 'rules'), { recursive: true })
  writeFileSync(join(repo, '.agents', 'rules', 'always.md'), '---\ntrigger: always_on\ndescription: "Always rule"\n---\nKeep it short.\n')
  writeFileSync(join(repo, '.agents', 'rules', 'covered.md'), '---\ntrigger: model_decision\ndescription: "Covered topic"\n---\nbody\n')
  writeFileSync(join(repo, '.agents', 'rules', 'uncovered.md'), '---\ntrigger: model_decision\ndescription: "New /learn topic"\n---\nbody\n')
  writeFileSync(join(repo, '.agents', 'rules', 'pattern.md'), '---\ntrigger: glob\nglobs: "*.sql"\ndescription: "SQL checks"\n---\nbody\n')
  writeFileSync(join(repo, '.agents', 'rules', 'manual.md'), '---\ntrigger: manual\ndescription: "Manual only"\n---\nbody\n')
  writeFileSync(join(repo, '.agents', 'rules', 'invalid.md'), '---\ntrigger: alwaysOn\n---\nbody\n')
  writeFileSync(join(repo, 'GEMINI.md'), '# Index\n- [Always](.agents/rules/always.md)\n- [Covered](.agents/rules/covered.md)\n- [Pattern](.agents/rules/pattern.md)\n')

  const source = createAgySource({ agyHome: scratch(), maxFileBytes: 24_000, maxTotalBytes: 32_000, includeGlobal: false })
  const full = await source.read({ cwd: repo, signal: new AbortController().signal, cache: new Map(), onWarn: () => {} })
  assert.equal(full.kind, 'text')
  assert.ok(full.text.includes('complete current Antigravity rules snapshot'))
  assert.ok(full.text.includes('Keep it short.'))
  assert.ok(!full.text.includes('Covered topic'), 'already linked in GEMINI.md')
  assert.ok(full.text.includes('New /learn topic'), 'unlinked model_decision rule included')
  assert.ok(full.text.includes('globs: `*.sql`'), 'glob rule keeps its pattern')
  assert.ok(!full.text.includes('Manual only'))
  assert.ok(!full.text.includes('invalid.md'))

  // Truncated GEMINI.md restores dropped tail links.
  writeFileSync(join(repo, 'GEMINI.md'), '# Index\n' + 'x'.repeat(200) + '\n- [Covered](.agents/rules/covered.md)\n')
  const truncated = await createAgySource({ agyHome: scratch(), maxFileBytes: 120, maxTotalBytes: 32_000, includeGlobal: false })
    .read({ cwd: repo, signal: new AbortController().signal, cache: new Map(), onWarn: () => {} })
  assert.equal(truncated.kind, 'text')
  assert.ok(truncated.text.includes('This snapshot is partial'))
  assert.ok(truncated.text.includes('Covered topic'), 'link dropped by truncation is restored')

  // Demoted GEMINI.md restores linked rules while keeping smaller always_on inlined.
  writeFileSync(join(repo, 'GEMINI.md'), '# Index\n' + 'padding '.repeat(250) + '\n- [Covered](.agents/rules/covered.md)\n')
  const tight = 2_000
  const demoted = await createAgySource({ agyHome: scratch(), maxFileBytes: 24_000, maxTotalBytes: tight, includeGlobal: false })
    .read({ cwd: repo, signal: new AbortController().signal, cache: new Map(), onWarn: () => {} })
  assert.equal(demoted.kind, 'text')
  assert.ok(Buffer.byteLength(demoted.text, 'utf8') <= tight)
  assert.ok(demoted.text.includes('demoted to save budget'))
  assert.ok(demoted.text.includes('Covered topic'), 'linked rule reappears once GEMINI.md is demoted')
  assert.ok(demoted.text.includes('Keep it short.'), 'smaller always_on stays inlined while larger GEMINI.md is demoted')
})

test('renderAgySnapshot breaks equal-size ties by path, trims index lines, and refuses undersized budgets', () => {
  const body = 'a'.repeat(400)
  const items = [
    { path: '/r/b.md', realPath: '/r/b.md', entry: { kind: 'inline', description: 'B', body, truncated: false, bytes: 400, isGeminiMd: false } },
    { path: '/r/a.md', realPath: '/r/a.md', entry: { kind: 'inline', description: 'A', body, truncated: false, bytes: 400, isGeminiMd: false } },
  ]
  const out = renderAgySnapshot(items, 1_360)
  assert.ok(out !== null && Buffer.byteLength(out, 'utf8') <= 1_360)
  assert.ok(out.includes('`/r/a.md` (always_on, demoted to save budget)'))
  assert.ok(out.includes('### /r/b.md'))
  assert.equal(renderAgySnapshot([...items].reverse(), 1_360)?.includes('`/r/a.md` (always_on, demoted to save budget)'), true)

  // Budgets too small for wrapper or even one visible rule return null instead of broken tags.
  assert.equal(renderAgySnapshot(items, 16), null)
  assert.equal(renderAgySnapshot(items, 512), null)
  assert.equal(renderAgySnapshot(items, 750), null)

  const manyIndex = Array.from({ length: 30 }, (_, i) => ({
    path: `/r/${String(i).padStart(2, '0')}.md`,
    realPath: `/r/${String(i).padStart(2, '0')}.md`,
    entry: { kind: 'index', trigger: 'model_decision', description: 'description text here', globs: '' },
  }))
  const trimmed = renderAgySnapshot(manyIndex, 1_200)
  assert.ok(trimmed !== null && Buffer.byteLength(trimmed, 'utf8') <= 1_200)
  assert.ok(trimmed.includes('additional on-demand rule(s) omitted'))
  assert.ok(trimmed.endsWith('</system-reminder>'))

  // Withdrawal respects maxTotalBytes by dropping an over-long scopeLabel.
  const longScope = '/' + 'x'.repeat(1_000)
  const compact = renderAgyWithdrawn(longScope, 1_024)
  assert.ok(compact !== null && Buffer.byteLength(compact, 'utf8') <= 1_024)
  assert.ok(!compact.includes(longScope))
  assert.ok(compact.endsWith('</system-reminder>'))
  assert.equal(renderAgyWithdrawn(longScope, 50), null)
})

test('renderAgySnapshot skips inflating demotions, fits index-expanding GEMINI.md demotions, and skips oversized leading index lines', () => {
  // Rule A has a description far longer than its body; demoting A inflates the payload,
  // so A stays inline while B (no description) is demoted to fit the tight budget.
  const longDescItems = [
    { path: '/r/a.md', realPath: '/r/a.md', entry: { kind: 'inline', description: 'D'.repeat(1_000), body: 'A'.repeat(200), truncated: false, bytes: 200, isGeminiMd: false } },
    { path: '/r/b.md', realPath: '/r/b.md', entry: { kind: 'inline', description: '', body: 'B'.repeat(200), truncated: false, bytes: 200, isGeminiMd: false } },
  ]
  const fullBytes = Buffer.byteLength(renderAgySnapshot(longDescItems, 32_000), 'utf8')
  const tightBudget = fullBytes - 12
  const longDescOut = renderAgySnapshot(longDescItems, tightBudget)
  assert.ok(longDescOut !== null && Buffer.byteLength(longDescOut, 'utf8') <= tightBudget)
  assert.ok(longDescOut.includes('### /r/a.md'), 'rule A stays inline instead of inflating via its long description')
  assert.ok(longDescOut.includes('`/r/b.md` (always_on, demoted to save budget)'))

  // Even tighter (1024 B cannot hold A inline plus the partial header): demotes both
  // and skips A's oversized pointer so B's pointer still renders instead of returning null.
  const tighterOut = renderAgySnapshot(longDescItems, 1_024)
  assert.ok(tighterOut !== null && Buffer.byteLength(tighterOut, 'utf8') <= 1_024)
  assert.ok(tighterOut.includes('`/r/b.md` (always_on, demoted to save budget)'))
  assert.ok(!tighterOut.includes('/r/a.md'))

  // A GEMINI.md whose demotion temporarily expands total bytes via linked rules still fits
  // after Pass 2 demotes it and trims the resulting index lines.
  const linkedRules = Array.from({ length: 35 }, (_, i) => ({
    path: `/r/rule-${String(i).padStart(2, '0')}.md`,
    realPath: `/r/rule-${String(i).padStart(2, '0')}.md`,
    entry: { kind: 'index', trigger: 'model_decision', description: 'x'.repeat(150), globs: '' },
  }))
  const geminiBody = linkedRules.map((_, i) => `- [r](rule-${String(i).padStart(2, '0')}.md)`).join('\n')
  const geminiItems = [
    { path: '/r/GEMINI.md', realPath: '/r/GEMINI.md', entry: { kind: 'inline', description: '', body: geminiBody, truncated: false, bytes: Buffer.byteLength(geminiBody, 'utf8'), isGeminiMd: true } },
    ...linkedRules,
  ]
  const geminiBudget = 1_100
  assert.ok(Buffer.byteLength(renderAgySnapshot(geminiItems, 32_000), 'utf8') > geminiBudget)
  const geminiOut = renderAgySnapshot(geminiItems, geminiBudget)
  assert.ok(geminiOut !== null && Buffer.byteLength(geminiOut, 'utf8') <= geminiBudget)
  assert.ok(geminiOut.includes('`/r/GEMINI.md` (always_on, demoted to save budget)'))
  assert.ok(geminiOut.includes('additional on-demand rule(s) omitted'))

  // Leading and middle index lines exceeding remaining budget are skipped so shorter
  // following lines are still retained in order.
  const skewedIndex = [
    { path: '/r/00-huge.md', realPath: '/r/00-huge.md', entry: { kind: 'index', trigger: 'model_decision', description: 'H'.repeat(900), globs: '' } },
    { path: '/r/01-small.md', realPath: '/r/01-small.md', entry: { kind: 'index', trigger: 'model_decision', description: 'short', globs: '' } },
  ]
  const skewedOut = renderAgySnapshot(skewedIndex, 1_024)
  assert.ok(skewedOut !== null && Buffer.byteLength(skewedOut, 'utf8') <= 1_024)
  assert.ok(!skewedOut.includes('/r/00-huge.md'))
  assert.ok(skewedOut.includes('/r/01-small.md'))
  assert.ok(skewedOut.includes('1 additional on-demand rule(s) omitted'))

  const middleHuge = [
    { path: '/r/01.md', realPath: '/r/01.md', entry: { kind: 'index', trigger: 'model_decision', description: 'a'.repeat(10), globs: '' } },
    { path: '/r/02.md', realPath: '/r/02.md', entry: { kind: 'index', trigger: 'model_decision', description: 'b'.repeat(1_000), globs: '' } },
    { path: '/r/03.md', realPath: '/r/03.md', entry: { kind: 'index', trigger: 'model_decision', description: 'c'.repeat(10), globs: '' } },
  ]
  const middleOut = renderAgySnapshot(middleHuge, 1_024)
  assert.ok(middleOut !== null && Buffer.byteLength(middleOut, 'utf8') <= 1_024)
  assert.ok(middleOut.includes('/r/01.md'))
  assert.ok(!middleOut.includes('/r/02.md'))
  assert.ok(middleOut.includes('/r/03.md'))
  assert.ok(middleOut.includes('1 additional on-demand rule(s) omitted'))

  // Final single-inline fallback: two equal-sized rules whose demoted pointers both bloat;
  // Pass 2 demotes `a.md` first, leaving `project-guidelines.md` (too long for the budget),
  // so only the fallback keeping `a.md` alone fits. Also check when the shorter-path rule
  // sorts second (`z.md` after `00-project-guidelines.md`).
  const makeBloat = (path, ch, d) => ({
    path,
    realPath: path,
    entry: { kind: 'inline', description: d.repeat(1_000), body: ch.repeat(200), truncated: false, bytes: 200, isGeminiMd: false },
  })
  const makeHugeIdx = (path, d) => ({
    path,
    realPath: path,
    entry: { kind: 'index', trigger: 'model_decision', description: d.repeat(1_000), globs: '' },
  })
  const aBloat = makeBloat('/r/a.md', 'A', 'D')
  const bBloat = makeBloat('/r/project-guidelines.md', 'B', 'E')
  const aSolo = Buffer.byteLength(renderAgySnapshot([aBloat, makeHugeIdx('/r/project-guidelines.md', 'E')], 1_200), 'utf8')
  const bSolo = Buffer.byteLength(renderAgySnapshot([makeHugeIdx('/r/a.md', 'D'), bBloat], 1_200), 'utf8')
  const soloBudget = Math.floor((aSolo + bSolo) / 2)
  assert.ok(aSolo <= soloBudget && soloBudget < bSolo)
  const soloOut = renderAgySnapshot([aBloat, bBloat], soloBudget)
  assert.ok(soloOut !== null && Buffer.byteLength(soloOut, 'utf8') <= soloBudget)
  assert.ok(soloOut.includes('### /r/a.md'))
  assert.ok(!soloOut.includes('project-guidelines.md'))
  assert.ok(soloOut.includes('1 additional on-demand rule(s) omitted'))

  const longFirst = makeBloat('/r/00-project-guidelines.md', 'B', 'E')
  const shortSecond = makeBloat('/r/z.md', 'A', 'D')
  const secondSoloOut = renderAgySnapshot([longFirst, shortSecond], soloBudget)
  assert.ok(secondSoloOut !== null && Buffer.byteLength(secondSoloOut, 'utf8') <= soloBudget)
  assert.ok(secondSoloOut.includes('### /r/z.md'))
  assert.ok(!secondSoloOut.includes('00-project-guidelines.md'))
})

test('AGY distinguishes truncated frontmatter (error) from closed malformed frontmatter (skip) and truncated blank', async () => {
  const repo = scratch()
  mkdirSync(join(repo, '.agents', 'rules'), { recursive: true })
  const rule = join(repo, '.agents', 'rules', 'r.md')
  const source = createAgySource({ agyHome: scratch(), maxFileBytes: 80, maxTotalBytes: 32_000, includeGlobal: false })

  // Unclosed frontmatter cut by read cap -> error, not missing.
  writeFileSync(rule, '---\ntrigger: model_decision\ndescription: "' + 'x'.repeat(200) + '"\n---\n')
  const warnings = []
  assert.deepEqual(
    await source.read({ cwd: repo, signal: new AbortController().signal, cache: new Map(), onWarn: (k, l) => warnings.push([k, l]) }),
    { kind: 'error' },
  )
  assert.equal(warnings.length, 1)

  // Closed malformed frontmatter with long body -> genuinely malformed -> skipped (missing).
  writeFileSync(rule, '---\nnot a pair\n---\n' + 'y'.repeat(200) + '\n')
  assert.deepEqual(
    await source.read({ cwd: repo, signal: new AbortController().signal, cache: new Map(), onWarn: () => {} }),
    { kind: 'missing' },
  )
  rmSync(rule)

  // Truncated whitespace-only standalone file -> error, not blank.
  writeFileSync(join(repo, 'GEMINI.md'), ' '.repeat(200) + 'real content\n')
  assert.deepEqual(
    await source.read({ cwd: repo, signal: new AbortController().signal, cache: new Map(), onWarn: () => {} }),
    { kind: 'error' },
  )
})
