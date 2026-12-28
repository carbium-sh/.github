#!/usr/bin/env node
// Keeps versions.json at the root of this repository in step with each package's own registry: one version per chip
// of the SDK page, read from npm, PyPI, crates.io, the Go proxy, Open VSX and GitHub releases.
// A source that does not answer, or answers something that is not a plain x.y.z version, keeps the last good value; a
// version lower than the stored one is refused (a registry glitch must not move a chip back). The file is written only
// when a version rose and every chip has one, with "changed" set to that moment; an unchanged run writes nothing. Each
// line of output names a chip and what happened to it. The run fails (exit 1), after writing what rose, when a chip will
// not move by itself: a lower version (a withdrawn release: set the chip by hand), an answer that is not a version, or a
// 4xx other than 408 and 429. A stored file not in the shape written here stops the run before any write.
// Node 24, no dependencies. Usage: node scripts/versions.mjs [path/to/versions.json]
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const npm = (name) => ({ url: `https://registry.npmjs.org/${name.replace('/', '%2f')}`, accept: 'application/vnd.npm.install-v1+json', pick: (j) => j?.['dist-tags']?.latest })

// Where each chip's version is read. The three plugin chips are one plugin, released from carbium-sh/skills.
// Left out: spec and cookbook, whose versions no registry or release names.
export const SOURCES = [
  { chips: ['typescript'], ...npm('@carbium/sdk') },
  { chips: ['python'], url: 'https://pypi.org/pypi/carbium/json', pick: (j) => j?.info?.version },
  { chips: ['rust'], url: 'https://crates.io/api/v1/crates/carbium', pick: (j) => j?.crate?.max_stable_version },
  { chips: ['go'], url: 'https://proxy.golang.org/github.com/carbium-sh/carbium-go/@latest', pick: (j) => j?.Version },
  { chips: ['cli'], ...npm('carbium') },
  { chips: ['mcp'], ...npm('@carbium/mcp') },
  { chips: ['ai-sdk'], ...npm('@carbium/ai-sdk') },
  { chips: ['vscode'], url: 'https://open-vsx.org/api/carbium/carbium', pick: (j) => j?.version },
  { chips: ['claude', 'cursor', 'codex'], url: 'https://api.github.com/repos/carbium-sh/skills/releases/latest', pick: (j) => j?.tag_name, github: true },
  { chips: ['starters'], ...npm('create-carbium-app') },
]
export const CHIPS = SOURCES.flatMap((s) => s.chips)

// x.y.z with no leading zero and at most 9 digits a part, so compare() is exact.
const VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/
const UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/

/** A plain x.y.z version from what a source answered (a leading v allowed), or null. */
export function version(raw) {
  if (typeof raw !== 'string') return null
  const v = raw.startsWith('v') ? raw.slice(1) : raw
  return VERSION.test(v) ? v : null
}

/** Negative, zero or positive as a is lower than, equal to or higher than b. */
export function compare(a, b) {
  const x = a.split('.').map(Number), y = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]
  return 0
}

/** The stored file's versions; no file is an empty start. Any file this job could not have written throws. */
export function stored(text) {
  if (text === null) return {}
  let file
  try {
    file = JSON.parse(text)
  } catch {}
  const v = file?.versions
  if (Object.keys(file ?? {}).join() !== 'changed,versions' || !UTC.test(file.changed) || Object.keys(v ?? {}).join() !== CHIPS.join() || !CHIPS.every((c) => version(v[c]) === v[c]))
    throw new Error('versions.json is not in the shape this job writes: mend it by hand, then run again')
  return v
}

async function read(source, fetcher, token) {
  const headers = { 'user-agent': 'carbium-versions', accept: source.accept ?? 'application/json' }
  if (source.github && token) headers.authorization = `Bearer ${token}`
  try {
    const res = await fetcher(source.url, { headers, signal: AbortSignal.timeout(20_000) })
    if (!res.ok) return { error: `HTTP ${res.status}`, lasting: res.status < 500 && res.status !== 408 && res.status !== 429 }
    const v = version(source.pick(await res.json()))
    return v ? { version: v } : { error: 'not a version', lasting: true }
  } catch (e) {
    return { error: e?.name === 'TimeoutError' ? 'no answer in 20 s' : `no answer (${e?.message ?? e})` }
  }
}

/**
 * Reads every source and decides the next versions. Returns the file text to write (null when nothing rose), one line
 * per chip, and stuck: true when a chip will not move by itself. Nothing here touches the disk, so the tests run it with
 * a stubbed fetch.
 */
export async function update({ fetcher = fetch, previous = null, now = new Date(), token } = {}) {
  const before = stored(previous)
  const next = { ...before }
  const lines = []
  let rose = false
  let stuck = false
  const reads = await Promise.all(SOURCES.map((s) => read(s, fetcher, token)))
  SOURCES.forEach((source, i) => {
    const got = reads[i]
    for (const chip of source.chips) {
      const had = before[chip]
      if (got.error) {
        lines.push(`${chip}: kept ${had ?? 'nothing'}, ${new URL(source.url).host} gave ${got.error}`)
        if (got.lasting) stuck = true
      } else if (had && compare(got.version, had) < 0) {
        lines.push(`${chip}: refused ${got.version}, lower than the stored ${had}`)
        stuck = true
      } else if (had === got.version) lines.push(`${chip}: ${had}`)
      else {
        next[chip] = got.version
        rose = true
        lines.push(`${chip}: ${had ?? 'nothing'} to ${got.version}`)
      }
    }
  })
  if (!rose || CHIPS.some((c) => next[c] === undefined)) return { text: null, lines, stuck }
  const versions = Object.fromEntries(CHIPS.map((c) => [c, next[c]]))
  const text = JSON.stringify({ changed: now.toISOString().replace(/\.\d{3}Z$/, 'Z'), versions }, null, 1) + '\n'
  stored(text) // never writes what the next run would refuse to read
  return { text, lines, stuck }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const path = process.argv[2] ?? fileURLToPath(new URL('../versions.json', import.meta.url))
  let previous = null
  try {
    previous = readFileSync(path, 'utf8')
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  const { text, lines, stuck } = await update({ previous, token: process.env.GITHUB_TOKEN })
  for (const line of lines) console.log(line)
  if (text === null) console.log('versions.json: unchanged, not written')
  else {
    writeFileSync(`${path}.tmp`, text)
    renameSync(`${path}.tmp`, path)
    console.log('versions.json: written')
  }
  if (stuck) {
    console.log('a chip will not move by itself (see above): the run fails')
    process.exitCode = 1
  }
}
