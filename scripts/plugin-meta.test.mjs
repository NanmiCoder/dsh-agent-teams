import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

const MAX_ICON_BYTES = 256 * 1024
const ICON_EXTENSIONS = new Set(['.svg', '.png', '.jpg', '.jpeg', '.webp'])
const LANGUAGE_ID = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

function isCoveredByFiles(relPath, files) {
  const normalized = relPath.replace(/^\.\//, '')
  return files.some((entry) => {
    const clean = entry.replace(/^\.\//, '').replace(/\/$/, '')
    if (clean === normalized) return true
    if (normalized.startsWith(`${clean}/`)) return true
    if (clean.endsWith('/*.json')) {
      const prefix = clean.slice(0, -'/*.json'.length)
      return normalized.startsWith(`${prefix}/`) && normalized.endsWith('.json') && !normalized.slice(prefix.length + 1).includes('/')
    }
    return false
  })
}

test('package.json icon follows DSH package-meta constraints and is published', () => {
  assert.equal(typeof PKG.icon, 'string', 'package.json must declare a top-level icon path')
  assert.ok(PKG.icon.trim().length > 0, 'package.json icon must be non-empty')
  assert.equal(isAbsolute(PKG.icon), false, 'package.json icon must be relative')
  assert.equal(/^[A-Za-z][A-Za-z\d+.-]*:/u.test(PKG.icon), false, 'package.json icon must not be a URL')

  const resolved = resolve(ROOT, PKG.icon)
  assert.ok(existsSync(resolved), `declared icon file does not exist: ${PKG.icon}`)
  const realIcon = realpathSync(resolved)
  const rel = relative(ROOT, realIcon)
  assert.ok(rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel), 'icon must stay inside package root')

  const ext = extname(realIcon).toLowerCase()
  assert.ok(ICON_EXTENSIONS.has(ext), `unsupported icon extension: ${ext}`)

  const stat = statSync(realIcon)
  assert.ok(stat.isFile(), 'icon must be a regular file')
  assert.ok(stat.size > 0 && stat.size <= MAX_ICON_BYTES, `icon size ${stat.size} must be between 1 and ${MAX_ICON_BYTES} bytes`)

  const bytes = readFileSync(realIcon)
  if (ext === '.png') {
    assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'icon.png must have a valid PNG signature')
  }

  assert.equal(PKG.exports?.['./package.json'], './package.json', 'package.json must be exported for DSH icon discovery')
  assert.ok(isCoveredByFiles(PKG.icon, PKG.files ?? []), `package.json files must include ${PKG.icon}`)
})

test('locale/*.json display metadata and detail documents conform to DSH contract', () => {
  assert.equal(PKG.exports?.['./locale/*.json'], './locale/*.json', 'package.json exports must expose ./locale/*.json')

  const localeDir = join(ROOT, 'locale')
  assert.ok(existsSync(join(localeDir, 'en.json')), 'locale/en.json must exist as the DSH discovery entry')
  assert.ok(existsSync(join(localeDir, 'zh.json')), 'locale/zh.json must exist for Chinese UI display')

  const entries = readdirSync(localeDir, { withFileTypes: true }).filter((entry) => entry.name.endsWith('.json'))
  assert.ok(entries.length >= 2, 'locale directory must contain at least en.json and zh.json')

  const seenIds = new Set()
  for (const entry of entries) {
    assert.ok(entry.isFile(), `locale/${entry.name} must be a regular file`)
    const lang = entry.name.slice(0, -5)
    assert.match(lang, LANGUAGE_ID, `invalid locale filename: ${entry.name}`)
    const lower = lang.toLowerCase()
    assert.equal(seenIds.has(lower), false, `duplicate locale id: ${lower}`)
    seenIds.add(lower)

    assert.ok(isCoveredByFiles(`locale/${entry.name}`, PKG.files ?? []), `package.json files must include locale/${entry.name}`)

    const parsed = JSON.parse(readFileSync(join(localeDir, entry.name), 'utf8'))
    assert.equal(typeof parsed, 'object')
    assert.ok(parsed !== null && !Array.isArray(parsed))
    assert.equal(typeof parsed.meta, 'object')
    assert.ok(parsed.meta !== null && !Array.isArray(parsed.meta))
    assert.equal(typeof parsed.meta.title, 'string')
    assert.ok(parsed.meta.title.trim().length > 0, `locale/${entry.name} meta.title must be non-empty`)
    assert.equal(typeof parsed.meta.description, 'string')
    assert.ok(parsed.meta.description.trim().length > 0, `locale/${entry.name} meta.description must be non-empty`)

    if (parsed.meta.detail !== undefined) {
      const detail = parsed.meta.detail
      assert.equal(typeof detail, 'string')
      assert.ok(detail.trim().length > 0)
      assert.equal(detail.includes('\\'), false, `locale/${entry.name} meta.detail must use / separators`)
      assert.equal(/^[A-Za-z][A-Za-z\d+.-]*:/u.test(detail), false, `locale/${entry.name} meta.detail must be relative`)
      assert.equal(detail.split('/').some((seg) => seg === '' || seg === '.' || seg === '..'), false, `locale/${entry.name} meta.detail must stay inside package root`)
      assert.match(detail, /\.(?:md|markdown)$/iu, `locale/${entry.name} meta.detail must point to a Markdown file`)
      assert.ok(existsSync(join(ROOT, detail)), `locale/${entry.name} meta.detail target missing: ${detail}`)
      assert.ok(isCoveredByFiles(detail, PKG.files ?? []), `package.json files must include meta.detail target ${detail}`)
    }
  }
})

test('package manifest remains eligible for DSH native registry online updates', () => {
  assert.match(PKG.version, SEMVER_PATTERN, 'version must be valid semver for DSH updateBundle')
  assert.equal(typeof PKG.dsh?.bundle?.patch, 'string', 'dsh.bundle.patch must be declared')
  assert.ok(existsSync(resolve(ROOT, PKG.dsh.bundle.patch)), 'dsh.bundle.patch file must exist')
  assert.ok(isCoveredByFiles(PKG.dsh.bundle.patch, PKG.files ?? []), 'package.json files must include dsh.bundle.patch')
  assert.equal(typeof PKG.engines?.dsh, 'string', 'engines.dsh must be declared for DSH compatibility evaluation')
})
