// node --test scripts/versions.test.mjs: the versions job against a stubbed fetch, one test per rule.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CHIPS, update } from './versions.mjs'

const NOW = new Date('2026-12-05T09:00:00Z')
const ANSWERS = {
  'registry.npmjs.org/@carbium%2fsdk': { 'dist-tags': { latest: '0.1.10' } },
  'pypi.org/pypi/carbium/json': { info: { version: '0.1.4' } },
  'crates.io/api/v1/crates/carbium': { crate: { max_stable_version: '0.1.3' } },
  'proxy.golang.org/github.com/carbium-sh/carbium-go/@latest': { Version: 'v0.1.4' },
  'registry.npmjs.org/carbium': { 'dist-tags': { latest: '0.1.7' } },
  'registry.npmjs.org/@carbium%2fmcp': { 'dist-tags': { latest: '0.1.6' } },
  'registry.npmjs.org/@carbium%2fai-sdk': { 'dist-tags': { latest: '0.1.3' } },
  'open-vsx.org/api/carbium/carbium': { version: '0.2.2' },
  'api.github.com/repos/carbium-sh/skills/releases/latest': { tag_name: 'v0.1.9' },
  'registry.npmjs.org/create-carbium-app': { 'dist-tags': { latest: '0.1.2' } },
}
const TODAY = { typescript: '0.1.10', python: '0.1.4', rust: '0.1.3', go: '0.1.4', cli: '0.1.7', mcp: '0.1.6', 'ai-sdk': '0.1.3', vscode: '0.2.2', claude: '0.1.9', cursor: '0.1.9', codex: '0.1.9', starters: '0.1.2' }

/** A fetch that answers from ANSWERS, with per-host overrides: a value to answer, a status number, or an Error to throw. */
function stub(overrides = {}) {
  const asked = []
  const fetcher = async (url, init) => {
    const key = url.replace('https://', '')
    asked.push({ key, headers: init.headers })
    const over = Object.entries(overrides).find(([k]) => key.startsWith(k))?.[1]
    if (over instanceof Error) throw over
    if (typeof over === 'number') return { ok: false, status: over, json: async () => ({}) }
    const body = over ?? ANSWERS[key]
    if (body === undefined) return { ok: false, status: 404, json: async () => ({ error: 'Not found' }) }
    return { ok: true, status: 200, json: async () => body }
  }
  return { fetcher, asked }
}
const file = (versions, changed = '2026-12-04T10:00:00Z') => JSON.stringify({ changed, versions }, null, 1) + '\n'

test('every registry answers: the file names each chip, the time it changed and nothing else', async () => {
  const { fetcher, asked } = stub()
  const { text, lines, stuck } = await update({ fetcher, now: NOW })
  const out = JSON.parse(text)
  assert.deepEqual(out, { changed: '2026-12-05T09:00:00Z', versions: TODAY })
  assert.deepEqual(Object.keys(out), ['changed', 'versions'])
  assert.deepEqual(Object.keys(out.versions), CHIPS)
  assert.equal(lines.length, CHIPS.length)
  assert.equal(stuck, false)
  assert.ok(asked.every((a) => a.headers['user-agent'] === 'carbium-versions'))
})

test('one registry down keeps its last good value, names it, the rest still move, and the run stays green', async () => {
  const { fetcher } = stub({ 'pypi.org': 503, 'crates.io': new TypeError('fetch failed'), 'proxy.golang.org': 429 })
  const { text, lines, stuck } = await update({ fetcher, now: NOW, previous: file({ ...TODAY, typescript: '0.1.9', python: '0.1.3', rust: '0.1.2' }) })
  const out = JSON.parse(text)
  assert.deepEqual([out.versions.python, out.versions.rust, out.versions.typescript], ['0.1.3', '0.1.2', '0.1.10'])
  assert.ok(lines.includes('python: kept 0.1.3, pypi.org gave HTTP 503'), lines.join('\n'))
  assert.ok(lines.some((l) => l.startsWith('rust: kept 0.1.2, crates.io gave no answer')), lines.join('\n'))
  assert.equal(stuck, false, 'a registry that is down mends by itself')
})

test('an answer that is not a version, or a package that is gone, keeps the last good value, is never written, and fails the run', async () => {
  const garbage = ['', 'latest', '0.1.4-rc.1', 'skills-v0.2.0', '0.1.09', '0.1.12345678901234567890', undefined]
  for (const answer of [...garbage.map((v) => ({ crate: { max_stable_version: v } })), '<html>busy</html>']) {
    const { fetcher } = stub({ 'crates.io': answer })
    const { text, lines, stuck } = await update({ fetcher, now: NOW, previous: file({ ...TODAY, typescript: '0.1.9' }) })
    assert.equal(JSON.parse(text).versions.rust, '0.1.3', JSON.stringify(answer))
    assert.ok(lines.includes('rust: kept 0.1.3, crates.io gave not a version'), lines.join('\n'))
    assert.equal(stuck, true, JSON.stringify(answer))
  }
  const gone = await update({ fetcher: stub({ 'proxy.golang.org': 404 }).fetcher, now: NOW, previous: file(TODAY) })
  assert.deepEqual([gone.text, gone.stuck], [null, true])
  assert.ok(gone.lines.includes('go: kept 0.1.4, proxy.golang.org gave HTTP 404'), gone.lines.join('\n'))
  // With nothing stored, nothing is written until every chip has a version: the file never lacks a chip.
  const { fetcher } = stub({ 'proxy.golang.org': { Version: 'v0.0.0-20261205090000-abcdef123456' } })
  assert.equal((await update({ fetcher, now: NOW })).text, null)
})

test('nothing changed: nothing is written and the time of the last change stays', async () => {
  const { fetcher } = stub()
  const { text, lines, stuck } = await update({ fetcher, now: NOW, previous: file(TODAY) })
  assert.equal(text, null)
  assert.equal(stuck, false)
  assert.ok(lines.includes('typescript: 0.1.10'))
})

test('a version lower than the stored one is refused and named, the stored one stays, and the run fails', async () => {
  const { fetcher } = stub({ 'registry.npmjs.org/carbium': { 'dist-tags': { latest: '0.1.6' } }, 'proxy.golang.org': { Version: 'v0.1.3' } })
  const { text, lines, stuck } = await update({ fetcher, now: NOW, previous: file({ ...TODAY, cli: '0.1.7' }) })
  assert.equal(text, null, 'a refused lower version is no change')
  assert.ok(lines.includes('cli: refused 0.1.6, lower than the stored 0.1.7'), lines.join('\n'))
  assert.ok(lines.includes('go: refused 0.1.3, lower than the stored 0.1.4'), lines.join('\n'))
  assert.equal(stuck, true, 'a withdrawn release never mends by itself: someone sets the chip by hand')
  // 0.1.10 is higher than 0.1.9: the comparison is by number, not by text.
  const raised = await update({ fetcher: stub().fetcher, now: NOW, previous: file({ ...TODAY, typescript: '0.1.9' }) })
  assert.equal(JSON.parse(raised.text).versions.typescript, '0.1.10')
  assert.equal(raised.stuck, false)
})

test('a stored file not in the shape this job writes stops the run before anything is written', async () => {
  const { starters, ...short } = TODAY
  for (const broken of [
    file(TODAY).replace(/\n}\n$/, ',\n}\n'), file({ ...TODAY, python: '0.1.4 ' }), file({ ...TODAY, go: 'v0.1.4' }), file(short),
    file({ ...TODAY, spec: '0.1.0' }), file({ starters, ...short }), file(TODAY, '2026-12-04T10:00:00.000Z'),
    JSON.stringify({ changed: '2026-12-04T10:00:00Z', versions: TODAY, note: 'x' }), '[]', 'null', '',
  ]) {
    await assert.rejects(update({ fetcher: stub().fetcher, now: NOW, previous: broken }), /not in the shape this job writes/, broken)
  }
})

test('the run writes what rose, then fails when a chip is stuck', () => {
  const dir = mkdtempSync(join(tmpdir(), 'versions-'))
  try {
    const path = join(dir, 'versions.json')
    writeFileSync(path, file({ ...TODAY, typescript: '0.1.9', rust: '0.1.4' }))
    const answers = JSON.stringify(ANSWERS)
    writeFileSync(join(dir, 'fetch.mjs'), `const a = ${answers}\nglobalThis.fetch = async (url) => ({ ok: true, status: 200, json: async () => a[url.replace('https://', '')] })\n`)
    const script = fileURLToPath(new URL('./versions.mjs', import.meta.url))
    const run = spawnSync(process.execPath, ['--import', pathToFileURL(join(dir, 'fetch.mjs')).href, script, path], { encoding: 'utf8' })
    assert.equal(run.status, 1, run.stdout + run.stderr)
    assert.ok(run.stdout.includes('rust: refused 0.1.3, lower than the stored 0.1.4'), run.stdout)
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).versions.typescript, '0.1.10')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
