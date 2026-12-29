#!/usr/bin/env node
// Source and npm package preflight. No network requests, no project lifecycle scripts.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, posix } from 'node:path'
import { checkForbiddenTerms } from './check-hygiene.mjs'

const root = realpathSync(join(import.meta.dirname, '..'))
const fail = reason => { throw Error(reason) }
const sha = b => createHash('sha256').update(b).digest('hex')
const words = []
const privateList = process.env.FLOWBOARD_PRIVATE_TERMS_FILE
if (privateList) {
  const file = realpathSync(privateList)
  if (!isAbsolute(privateList) || file.replaceAll('\\', '/').startsWith(root.replaceAll('\\', '/') + '/')) fail('Keep policy outside the repository')
  words.push(...readFileSync(file, 'utf8').toLowerCase().split(/\r?\n/).map(x => x.trim()).filter(Boolean))
}
const approvals = new Map(readFileSync(join(root, 'docs/validation/approved.sha256'), 'utf8')
  .trim().split(/\r?\n/).map(line => {
    const [, digest, file] = /^([a-f0-9]{64})  ((?:archive\/[0-9]{2}|[a-z0-9-]+)\.png)$/.exec(line) ?? []
    if (!file) fail('Invalid image review record')
    return ['docs/validation/' + file, digest]
  }))

// A reviewed raster may only contain its dimensions, pixel data and end marker.
// Exclude text, EXIF, embedded profiles, animation frames and trailing data.
function checkRaster(data) {
  if (data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') fail('Expected PNG')
  let cursor = 8
  const chunks = []
  while (cursor + 12 <= data.length) {
    chunks.push(data.toString('latin1', cursor + 4, cursor + 8))
    cursor += data.readUInt32BE(cursor) + 12
  }
  if (cursor !== data.length || !/^IHDR(?:IDAT)+IEND$/.test(chunks.join(''))) fail('Unexpected image metadata')
}

const tree = new Map()
function walk(base = '') {
  for (const entry of readdirSync(join(root, base), { withFileTypes: true })) {
    const file = posix.join(base, entry.name)
    if (['.git', 'node_modules'].includes(file)) continue
    if (entry.isDirectory()) { walk(file); continue }
    if (!entry.isFile()) fail('Special files and symlinks require review')
    const data = readFileSync(join(root, file))
    tree.set(file, data)
    if (approvals.has(file)) {
      checkRaster(data)
      if (sha(data) !== approvals.get(file)) fail('Changed image needs manual review')
      continue
    }
    if (!/^(?:LICENSE|\.gitignore|[\w./-]+\.(?:m?js|md|yml|json|svg|sha256))$/.test(file) ||
        data.includes(0) || data.length > 4 * 1024 * 1024) fail('Unreviewed file type or size')
    const text = new TextDecoder('utf8', { fatal: true }).decode(data)
    const candidate = (file + '\n' + text).toLowerCase()
    if (words.some(w => candidate.includes(w))) fail('Private vocabulary detected')
    // HTTP examples and tests may use reserved placeholder hosts, never a live service address.
    for (const [, raw] of text.matchAll(/\bhttps?:\/\/(?:[^\/\s@]+@)?([a-z0-9.-]+)(?=[/:?#"'\x60\s,)>]|$)/gi)) {
      if (!/^(?:localhost|127(?:\.[0-9]{1,3}){3}|example\.com|[\w.-]+\.(?:test|invalid)|github\.com|www\.w3\.org|flowboard\.local)$/i.test(raw)) {
        fail('Unreviewed URL in ' + file)
      }
    }
    if (!file.startsWith('test/') && /\b(?!127\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b/.test(text)) fail('Network address in ' + file)
  }
}

function links(files) {
  let count = 0
  for (const [file, data] of files) {
    if (!file.endsWith('.md')) continue
    for (const [, link] of data.toString().matchAll(/\]\(<?([^>\s)]+)>?\)/g)) {
      if (/^https?:\/\//.test(link)) continue
      const [path, hash] = decodeURIComponent(link).split('#')
      const target = path ? posix.join(posix.dirname(file), path) : file
      if (!files.has(target)) fail('Missing local document target from ' + file)
      if (hash) {
        const anchors = [...files.get(target).toString().matchAll(/^#+ (.+)$/gm)]
          .map(([, s]) => s.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replaceAll(' ', '-'))
        if (!anchors.includes(hash)) fail('Missing local heading from ' + file)
      }
      count++
    }
  }
  return count
}

function check() {
  walk()
  if ([...approvals.keys()].some(p => !tree.has(p))) fail('Missing reviewed image')
  if (checkForbiddenTerms(root).length) fail('Sensitive patterns detected. Run check-hygiene.mjs for line numbers.')
  console.log('source files', tree.size, 'links', links(tree), 'reviewed images', approvals.size)
  const dir = mkdtempSync(join(tmpdir(), 'flowboard-release-'))
  const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    const [pack] = JSON.parse(run('npm', ['pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', dir]))
    const archive = join(dir, pack.filename)
    const paths = run('tar', ['-tzf', archive]).toString().trim().split(/\r?\n/)
    if (!paths.length || paths.length !== pack.files.length) fail('Archive listing mismatch')
    const files = new Map()
    for (const path of paths) {
      const file = path.slice('package/'.length)
      if (!path.startsWith('package/') || !tree.has(file) || files.has(file) ||
          !/^(?:LICENSE|package\.json|README\.md|cordis\.patch\.yml|index\.js|client\.js|icon\.svg|locale\/[\w-]+\.json|src\/lib\/[\w-]+\.js|flows\/(?:[\w-]+\.json|prompts\/[\w-]+\.md)|docs\/(?:adr\/)?[\w-]+\.md|skills\/flowboard-config\/(?:references\/)?[\w-]+\.md)$/.test(file)) {
        fail('Unexpected file in release package')
      }
      const bytes = run('tar', ['-xOzf', archive, path])
      if (!tree.get(file).equals(bytes)) fail('Packaged bytes differ from reviewed source: ' + file)
      files.set(file, bytes)
    }
    for (const required of ['index.js', 'client.js', 'src/lib/sdk.js', 'flows/verify-loop.json', 'skills/flowboard-config/SKILL.md']) {
      if (!files.has(required)) fail('Missing package entry: ' + required)
    }
    console.log('package files', files.size, 'links', links(files), 'PNG 0')
    console.log('tarball sha256', sha(readFileSync(archive)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

try { check() } catch (error) {
  console.error('Public preflight failed:', error.code || error.message)
  process.exitCode = 1
}
