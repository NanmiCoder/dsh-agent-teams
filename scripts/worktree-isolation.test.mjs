import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, readdirSync, symlinkSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { rename as renameAsync, readFile as readFileAsync } from 'node:fs/promises'

const here = path.dirname(fileURLToPath(import.meta.url))
const isolation = await import(pathToFileURL(path.resolve(here, '../src/worktree-isolation.ts')).href)
const {
  GitWorktreeEngine, createGitWorktreeEngine, validateWorktreeConfig, worktreeMemberSlug,
  WorktreeError, WorktreeConfigError, WorktreeInputError, WorktreeGitError, WorktreeNotFoundError,
  WorktreeStateError, WorktreeOwnershipError, WorktreeDirtyError, WorktreeUnmergedError,
  WorktreeProvisionError, WorktreeCleanupError, WorktreeIntegrationError,
  replaceFileWithRetry,
} = isolation
const GIT = 'git'
const TEST_BRANCH = 'refs/heads/agent-teams/'
const tempRoots = []

test.after(() => {
  for (const root of tempRoots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }) } catch { /* best-effort test scratch cleanup */ }
  }
})

function makeTemp(prefix = 'scratch-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-teams-wt-' + prefix))
  tempRoots.push(dir)
  return dir
}

function gitRaw(cwd, args, options = {}) {
  const result = spawnSync(GIT, args, {
    cwd, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, ...(options.env ?? {}) },
  })
  if (result.error) throw result.error
  if (result.status !== 0 && options.allowFail !== true) {
    throw new Error('git ' + args.join(' ') + ' exited ' + result.status + ': ' + result.stderr)
  }
  return result
}

function gitOut(cwd, args) {
  return gitRaw(cwd, args).stdout.trim()
}

function gitOk(cwd, args) {
  return gitRaw(cwd, args, { allowFail: true }).status === 0
}

function writeRel(root, relative, text) {
  const target = path.join(root, ...relative.split('/'))
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, text)
  return target
}

function readRel(root, relative) {
  return readFileSync(path.join(root, ...relative.split('/')), 'utf8')
}

function snapshotTree(root) {
  const files = {}
  const visit = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    for (const entry of entries) {
      if (dir === root && entry.name === '.git') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else files[path.relative(root, full).split(path.sep).join('/')] = readFileSync(full).toString('base64')
    }
  }
  visit(root)
  return files
}

function primarySnapshot(root, options = {}) {
  return {
    head: gitOut(root, ['rev-parse', 'HEAD']),
    branch: gitOut(root, ['symbolic-ref', '--short', 'HEAD']),
    // Git may refresh a racily-clean index entry via a configured clean filter
    // during `status`. Tests with hostile filters must pass overrides here too.
    status: gitRaw(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], options).stdout,
    tree: snapshotTree(root),
  }
}

// Test-side negative control: plain Git commands used to inspect the primary
// fixture must not themselves execute the hostile clean/smudge programs.
function filterSafeGitEnvForTest(drivers) {
  const env = { GIT_CONFIG_COUNT: String(drivers.length * 4), GIT_TERMINAL_PROMPT: '0' }
  let index = 0
  for (const driver of drivers) {
    for (const attribute of ['clean', 'smudge', 'process', 'required']) {
      env['GIT_CONFIG_KEY_' + index] = 'filter.' + driver + '.' + attribute
      env['GIT_CONFIG_VALUE_' + index] = attribute === 'required' ? 'false' : ''
      index += 1
    }
  }
  return env
}

function initRepo(label = 'repo-') {
  const root = makeTemp(label)
  gitRaw(root, ['init', '--initial-branch=main'])
  gitRaw(root, ['config', 'user.name', 'Primary User'])
  gitRaw(root, ['config', 'user.email', 'primary@example.test'])
  gitRaw(root, ['config', 'core.autocrlf', 'false'])
  gitRaw(root, ['config', 'commit.gpgsign', 'false'])
  writeRel(root, 'src/app.txt', 'base app\n')
  writeRel(root, 'docs/guide.txt', 'base guide\n')
  writeRel(root, '.gitignore', '*.ignored\n')
  gitRaw(root, ['add', '-A'])
  gitRaw(root, ['commit', '-m', 'initial commit'])
  return { root, base: gitOut(root, ['rev-parse', 'HEAD']) }
}

function engineFor(repo, extra = {}) {
  return new GitWorktreeEngine({ repositoryRoot: repo.root ?? repo, ...extra })
}

async function expectReject(promise, ErrorClass, check) {
  let error
  let value
  try { value = await promise } catch (caught) { error = caught }
  assert.ok(error !== undefined, 'expected ' + ErrorClass.name + ' but the operation resolved with ' + JSON.stringify(value))
  assert.ok(error instanceof ErrorClass, 'expected ' + ErrorClass.name + ' got ' + String(error && error.name) + ' [' + String(error && error.code) + ']: ' + String(error && error.message))
  if (typeof check === 'function') check(error)
  else if (check !== undefined) assert.equal(error.code, check)
  return error
}

async function recordFile(engine, id) {
  return path.join((await engine.getPaths()).stateDir, 'records', id + '.json')
}

async function readRecordFile(engine, id) {
  return JSON.parse(readFileSync(await recordFile(engine, id), 'utf8'))
}

async function writeRecordFile(engine, id, record) {
  writeFileSync(await recordFile(engine, id), JSON.stringify(record, null, 2) + '\n')
}

test('configuration validation rejects unsafe shapes without starting git', async () => {
  const root = initRepo('config-').root
  assert.equal(validateWorktreeConfig({ repositoryRoot: root }), undefined)
  const defaults = new GitWorktreeEngine({ repositoryRoot: root })
  await defaults.initialize()
  const paths = await defaults.getPaths()
  assert.equal(paths.repositoryRoot, realpathSync.native(root))
  assert.equal(paths.poolRoot, path.join(paths.gitCommonDir, 'agent-teams', 'worktrees'))
  assert.equal(paths.stateDir, path.join(paths.gitCommonDir, 'agent-teams'))
  assert.equal(new GitWorktreeEngine({ repositoryRoot: root, author: { name: 'A', email: 'a@b' } }).config.author.name, 'A')

  const invalid = [
    null, [], {}, 'repo',
    { repositoryRoot: 'relative/repo' },
    { repositoryRoot: '' },
    { repositoryRoot: root + String.fromCharCode(0) },
    { repositoryRoot: root, gitCommand: '' },
    { repositoryRoot: root, gitCommand: 42 },
    { repositoryRoot: root, gitPrefixArgs: 'not-an-array' },
    { repositoryRoot: root, gitPrefixArgs: ['ok', 42] },
    { repositoryRoot: root, worktreesRoot: 'relative/pool' },
    { repositoryRoot: root, stateDir: 'relative/state' },
    { repositoryRoot: root, timeoutMs: 0 },
    { repositoryRoot: root, timeoutMs: -1 },
    { repositoryRoot: root, timeoutMs: Infinity },
    { repositoryRoot: root, timeoutMs: '100' },
    { repositoryRoot: root, maxOutputBytes: 1023 },
    { repositoryRoot: root, maxOutputBytes: 4096.5 },
    { repositoryRoot: root, branchPrefix: '' },
    { repositoryRoot: root, branchPrefix: '-evil' },
    { repositoryRoot: root, branchPrefix: 'a/../b' },
    { repositoryRoot: root, branchPrefix: 'a//b' },
    { repositoryRoot: root, branchPrefix: 'has space' },
    { repositoryRoot: root, branchPrefix: 'bad~name' },
    { repositoryRoot: root, branchPrefix: 7 },
    { repositoryRoot: root, author: null },
    { repositoryRoot: root, author: { name: '', email: 'a@b' } },
    { repositoryRoot: root, author: { name: 'A <admin>', email: 'a@b' } },
    { repositoryRoot: root, author: { name: 'A', email: 'missing-at-sign' } },
    { repositoryRoot: root, author: { name: 'A', email: 'a b@example.test' } },
    { repositoryRoot: root, now: 123 },
    { repositoryRoot: root, onAudit: 'callback' },
  ]
  for (const config of invalid) {
    assert.throws(() => validateWorktreeConfig(config), WorktreeConfigError, 'should reject ' + JSON.stringify(config))
    assert.throws(() => new GitWorktreeEngine(config), WorktreeConfigError)
  }
})

test('slug is deterministic ASCII and confines hostile member names to metadata', async () => {
  assert.equal(worktreeMemberSlug('API Worker <01>'), 'api-worker-01')
  assert.equal(worktreeMemberSlug('***'), 'member')
  assert.equal(worktreeMemberSlug('../../refs/heads/main'), 'refs-heads-main')
  assert.equal(worktreeMemberSlug('a'.repeat(100)).length, 32)
  const hostile = 'Worker/../../main; reset --hard & $(touch PWNED) "quote" ' + String.fromCharCode(96) + 'tick' + String.fromCharCode(96)
  const slug = worktreeMemberSlug(hostile)
  assert.match(slug, /^[a-z0-9-]+$/)
  assert.ok(!slug.includes('/'))
  assert.ok(slug.length <= 32)
  assert.ok(!slug.includes(String.fromCharCode(96)))

  const repo = initRepo('slug-')
  const engine = createGitWorktreeEngine({ repositoryRoot: repo.root })
  assert.ok(engine instanceof GitWorktreeEngine)
  const record = await engine.provisionWorktree({ memberId: hostile, name: '../outside/' + hostile, taskId: 't/../../x' })
  assert.equal(record.memberId, hostile)
  assert.equal(record.name, '../outside/' + hostile)
  assert.equal(record.taskId, 't/../../x')
  assert.equal(record.branch, 'agent-teams/' + slug + '-' + record.id.slice(-12))
  assert.equal(record.branchRef, TEST_BRANCH + slug + '-' + record.id.slice(-12))
  const poolRoot = (await engine.getPaths()).poolRoot
  assert.equal(record.path, path.join(poolRoot, record.id))
  assert.equal(path.dirname(record.path), poolRoot)
  assert.ok(!record.path.includes('..'))
  assert.ok(gitOk(repo.root, ['show-ref', '--verify', '--quiet', record.branchRef]))
  await engine.cleanup(record.id)
})

test('state and pool directories cannot be placed inside the primary working tree', async () => {
  const repo = initRepo('contain-')
  const before = primarySnapshot(repo.root)
  for (const field of ['stateDir', 'worktreesRoot']) {
    const candidate = path.join(repo.root, '.engine-' + field)
    const engine = new GitWorktreeEngine({ repositoryRoot: repo.root, [field]: candidate })
    await expectReject(engine.initialize(), WorktreeConfigError, (error) => assert.equal(error.path, field))
    assert.equal(existsSync(candidate), false, 'must reject before creating ' + candidate)
  }
  // The pool must not fall back into the primary tree when stateDir is configured there.
  const nested = new GitWorktreeEngine({ repositoryRoot: repo.root, stateDir: path.join(repo.root, '.nested-state') })
  await expectReject(nested.initialize(), WorktreeConfigError, (error) => assert.equal(error.path, 'stateDir'))
  assert.equal(existsSync(path.join(repo.root, '.nested-state')), false)
  // Existing directories inside the primary checkout are also refused and untouched.
  const srcDir = path.join(repo.root, 'src')
  const srcBefore = readRel(repo.root, 'src/app.txt')
  await expectReject(new GitWorktreeEngine({ repositoryRoot: repo.root, stateDir: srcDir }).initialize(), WorktreeConfigError, (error) => assert.equal(error.path, 'stateDir'))
  assert.equal(readRel(repo.root, 'src/app.txt'), srcBefore)
  assert.deepEqual(readdirSync(srcDir), ['app.txt'])
  // A directory junction that redirects outside -> inside is resolved before mkdir.
  const linkParent = makeTemp('junction-')
  const link = path.join(linkParent, 'redirect')
  symlinkSync(repo.root, link, 'junction')
  const escaped = path.join(link, '.through-junction')
  await expectReject(new GitWorktreeEngine({ repositoryRoot: repo.root, worktreesRoot: escaped }).initialize(), WorktreeConfigError, (error) => assert.equal(error.path, 'worktreesRoot'))
  assert.equal(existsSync(path.join(repo.root, '.through-junction')), false)
  assert.deepEqual(primarySnapshot(repo.root), before)
})

test('engine rejects a non-Git directory and missing git executable with structured errors', async () => {
  const plain = makeTemp('not-a-repo-')
  const notRepo = new GitWorktreeEngine({ repositoryRoot: plain })
  await expectReject(notRepo.initialize(), WorktreeGitError, (error) => {
    assert.equal(error.code, 'git_command_failed')
    assert.equal(error.timedOut, false)
    assert.ok(Array.isArray(error.command))
    assert.equal(error.command[0], 'git')
  })
  const repo = initRepo('missing-git-')
  const missing = path.join(makeTemp('missing-exe-'), 'git-that-does-not-exist.exe')
  const engine = new GitWorktreeEngine({ repositoryRoot: repo.root, gitCommand: missing })
  await expectReject(engine.initialize(), WorktreeGitError, (error) => {
    assert.equal(error.code, 'git_command_failed')
    assert.equal(error.command[0], missing)
  })
})

test('argument-array git execution never interprets member metadata as shell syntax', async () => {
  const repo = initRepo('argv-')
  const scratch = makeTemp('argv-wrapper-')
  const wrapperDir = path.join(scratch, 'git wrapper; $(touch PWNED) & literal')
  mkdirSync(wrapperDir, { recursive: true })
  const wrapper = path.join(wrapperDir, 'git forwarder.mjs')
  const logFile = path.join(scratch, 'argv.jsonl')
  writeFileSync(wrapper, [
    "import { spawnSync } from 'node:child_process'",
    "import { appendFileSync } from 'node:fs'",
    'const LOG = ' + JSON.stringify(logFile),
    'appendFileSync(LOG, JSON.stringify(process.argv.slice(2)) + String.fromCharCode(10))',
    "const result = spawnSync('git', process.argv.slice(2), { stdio: 'inherit', env: process.env, windowsHide: true })",
    'if (result.error) { console.error(result.error.message); process.exit(127) }',
    'process.exit(result.status === null ? 1 : result.status)',
  ].join(String.fromCharCode(10)))
  const marker = 'worker; echo PWNED & $(touch PWNED) | ' + String.fromCharCode(96) + 'whoami' + String.fromCharCode(96)
  const engine = new GitWorktreeEngine({
    repositoryRoot: repo.root, gitCommand: process.execPath, gitPrefixArgs: [wrapper], timeoutMs: 30000,
  })
  const record = await engine.provisionWorktree({ memberId: marker, taskId: marker, name: marker })
  const calls = readFileSync(logFile, 'utf8').trim().split(String.fromCharCode(10)).map((line) => JSON.parse(line))
  assert.ok(calls.length >= 4)
  assert.ok(calls.every((args) => Array.isArray(args) && args.every((arg) => typeof arg === 'string')))
  // Global safety arguments lead every invocation.
  assert.equal(calls[0][0], '-c')
  assert.ok(calls.some((args) => args.includes('core.hooksPath=/dev/null')))
  const add = calls.find((args) => args.includes('worktree') && args.includes('add'))
  assert.ok(add !== undefined)
  assert.equal(add[add.indexOf('-b') + 1], record.branch)
  assert.equal(add[add.indexOf('--') + 1], record.path)
  assert.ok(add.includes('--no-checkout'))
  assert.ok(add.includes('--no-track'))
  // No single argument is a command string assembled from metadata.
  assert.ok(!calls.some((args) => args.some((arg) => arg === marker || arg.includes('touch PWNED)') && arg !== record.path)))
  assert.equal(existsSync(path.join(repo.root, 'PWNED')), false)
  assert.equal(existsSync(path.join(scratch, 'PWNED')), false)
  assert.equal(existsSync(path.join(wrapperDir, 'PWNED')), false)
  assert.equal((await readRecordFile(engine, record.id)).memberId, marker)
  await engine.cleanup(record.id)
})

test('member, task, display name and revision inputs are bounded and validated', async () => {
  const repo = initRepo('inputs-')
  const engine = engineFor(repo)
  assert.equal(await engine.captureBaseCommit(), repo.base)
  assert.equal(await engine.captureBaseCommit('HEAD'), repo.base)
  const badRequests = [
    [null, 'request'], [[], 'request'],
    [{}, 'memberId'], [{ memberId: '' }, 'memberId'], [{ memberId: '   ' }, 'memberId'],
    [{ memberId: 42 }, 'memberId'], [{ memberId: 'a'.repeat(257) }, 'memberId'],
    [{ memberId: 'line' + String.fromCharCode(10) + 'break' }, 'memberId'],
    [{ memberId: 'nul' + String.fromCharCode(0) }, 'memberId'],
    [{ memberId: 'ok', taskId: 'x'.repeat(513) }, 'taskId'],
    [{ memberId: 'ok', taskId: 'tab' + String.fromCharCode(9) }, 'taskId'],
    [{ memberId: 'ok', taskId: 5 }, 'taskId'],
    [{ memberId: 'ok', name: 'x'.repeat(257) }, 'name'],
    [{ memberId: 'ok', name: 'bell' + String.fromCharCode(7) }, 'name'],
    [{ memberId: 'ok', name: {} }, 'name'],
    [{ memberId: 'ok', base: '' }, 'base'],
    [{ memberId: 'ok', base: 12 }, 'base'],
    [{ memberId: 'ok', base: 'HEAD' + String.fromCharCode(10) }, 'base'],
    [{ memberId: 'ok', base: 'x'.repeat(1025) }, 'base'],
  ]
  for (const [request, field] of badRequests) {
    await expectReject(engine.provisionWorktree(request), WorktreeInputError, (error) => assert.equal(error.field, field))
  }
  await expectReject(engine.captureBaseCommit(''), WorktreeInputError, (error) => assert.equal(error.field, 'base'))
  await expectReject(engine.captureBaseCommit('HEAD\r\n'), WorktreeInputError, (error) => assert.equal(error.field, 'base'))
  await expectReject(engine.captureBaseCommit('a'.repeat(1025)), WorktreeInputError, (error) => assert.equal(error.field, 'base'))
  assert.deepEqual(await engine.listWorktrees(), [])
  assert.deepEqual(await engine.listWorktrees({ includeRemoved: true }), [])
})

test('concurrent members get isolated checkouts while the primary checkout stays dirty and untouched', async () => {
  const repo = initRepo('concurrent-')
  // Dirty the primary checkout in every way an active user session might.
  writeRel(repo.root, 'src/app.txt', 'staged app edit\n')
  gitRaw(repo.root, ['add', 'src/app.txt'])
  writeRel(repo.root, 'src/app.txt', 'unstaged app edit\n')
  writeRel(repo.root, 'notes/private.txt', 'untracked private note\n')
  writeRel(repo.root, 'scratch.ignored', 'ignored private data\n')
  const before = primarySnapshot(repo.root)
  assert.ok(before.status.includes('src/app.txt'))
  assert.ok(before.status.includes('notes/private.txt'))
  const engine = engineFor(repo)
  const paths = await engine.getPaths()
  const members = ['alpha', 'beta', 'gamma']
  const records = await Promise.all(members.map((memberId) => engine.provisionWorktree({ memberId, taskId: 'task-' + memberId, name: 'Member ' + memberId })))
  assert.equal(records.length, 3)
  assert.equal(new Set(records.map((record) => record.id)).size, 3)
  assert.equal(new Set(records.map((record) => record.path)).size, 3)
  assert.equal(new Set(records.map((record) => record.branch)).size, 3)
  for (const [index, record] of records.entries()) {
    assert.equal(record.memberId, members[index])
    assert.equal(record.state, 'ready')
    assert.equal(record.baseCommit, repo.base)
    assert.equal(record.headCommit, repo.base)
    assert.deepEqual(record.checkpoints, [])
    assert.deepEqual(record.integrations, [])
    assert.equal(path.dirname(record.path), paths.poolRoot)
    assert.ok(record.branch.startsWith('agent-teams/' + members[index] + '-'))
    assert.equal(record.branchRef, 'refs/heads/' + record.branch)
    assert.ok(existsSync(record.path))
    // Each checkout starts from committed content only; none of the primary edits leak in.
    assert.equal(readRel(record.path, 'src/app.txt'), 'base app\n')
    assert.equal(readRel(record.path, 'docs/guide.txt'), 'base guide\n')
    assert.equal(existsSync(path.join(record.path, 'notes/private.txt')), false)
    assert.equal(existsSync(path.join(record.path, 'scratch.ignored')), false)
    assert.equal(gitOut(record.path, ['rev-parse', 'HEAD']), repo.base)
    assert.equal(gitOut(record.path, ['symbolic-ref', '--short', 'HEAD']), record.branch)
    assert.equal(gitOut(record.path, ['status', '--porcelain=v1', '--untracked-files=all']), '')
    assert.equal(gitOut(repo.root, ['rev-parse', record.branchRef + '^{commit}']), repo.base)
    const status = await engine.getStatus(record.id)
    assert.equal(status.clean, true)
    assert.equal(status.aheadOfBase, 0)
    assert.equal(status.path, record.path)
    const stored = await engine.getWorktree(record.id)
    assert.deepEqual(stored, record)
  }
  // Private state and worktrees live in Git metadata, not as new primary files.
  assert.equal(existsSync(path.join(repo.root, 'agent-teams')), false)
  assert.equal(paths.poolRoot, path.join(paths.gitCommonDir, 'agent-teams', 'worktrees'))
  assert.deepEqual(primarySnapshot(repo.root), before)
  const listed = await engine.listWorktrees()
  assert.deepEqual(listed.map((record) => record.id).sort(), records.map((record) => record.id).sort())
  for (const record of records) {
    const result = await engine.cleanup(record.id)
    assert.equal(result.removed, true)
    assert.equal(result.pathRemoved, true)
    assert.equal(result.branchRemoved, true)
  }
  assert.deepEqual(primarySnapshot(repo.root), before)
  // The staged and unstaged layers of the user's index/worktree are both intact.
  assert.ok(gitOut(repo.root, ['diff', '--cached', '--name-only']).split(/\r?\n/).includes('src/app.txt'))
  assert.equal(gitOut(repo.root, ['show', ':src/app.txt']), 'staged app edit')
  assert.equal(readRel(repo.root, 'src/app.txt'), 'unstaged app edit\n')
  assert.equal(readRel(repo.root, 'notes/private.txt'), 'untracked private note\n')
  assert.equal(readRel(repo.root, 'scratch.ignored'), 'ignored private data\n')
})

test('explicit external state and pool directories work for a repository subdirectory', async () => {
  const repo = initRepo('custom-roots-')
  writeRel(repo.root, 'src/app.txt', 'leave my dirties alone\n')
  const before = primarySnapshot(repo.root)
  const external = makeTemp('external-roots-')
  const stateDir = path.join(external, 'state dir; literal')
  const poolRoot = path.join(external, 'pool dir $(not-a-shell)')
  const engine = new GitWorktreeEngine({
    repositoryRoot: path.join(repo.root, 'src'), stateDir, worktreesRoot: poolRoot, branchPrefix: 'custom/team-roads',
  })
  const record = await engine.provisionWorktree({ memberId: 'external', taskId: 't-ext' })
  const paths = await engine.getPaths()
  assert.equal(paths.repositoryRoot, realpathSync.native(repo.root))
  assert.equal(paths.stateDir, realpathSync.native(stateDir))
  assert.equal(paths.poolRoot, realpathSync.native(poolRoot))
  assert.equal(record.repositoryRoot, paths.repositoryRoot)
  assert.equal(path.dirname(record.path), paths.poolRoot)
  assert.ok(record.branch.startsWith('custom/team-roads/external-'))
  assert.ok(existsSync(path.join(paths.stateDir, 'records', record.id + '.json')))
  assert.ok(existsSync(path.join(paths.stateDir, 'audit.jsonl')))
  assert.equal(existsSync(path.join(paths.repositoryRoot, 'agent-teams')), false)
  assert.deepEqual(primarySnapshot(repo.root), before)
  const events = await engine.getAuditLog()
  assert.ok(events.some((event) => event.action === 'provision.ready' && event.worktreeId === record.id))
  await engine.cleanup(record.id)
  assert.equal(existsSync(record.path), false)
  assert.deepEqual(primarySnapshot(repo.root), before)
})

test('capturing a base pins worktrees to local history regardless of later primary edits', async () => {
  const repo = initRepo('pinned-')
  const first = repo.base
  writeRel(repo.root, 'src/app.txt', 'second committed app\n')
  gitRaw(repo.root, ['add', 'src/app.txt'])
  gitRaw(repo.root, ['commit', '-m', 'second commit'])
  const second = gitOut(repo.root, ['rev-parse', 'HEAD'])
  assert.notEqual(second, first)
  writeRel(repo.root, 'src/app.txt', 'uncommitted third version\n')
  const before = primarySnapshot(repo.root)
  const engine = engineFor(repo)
  assert.equal(await engine.captureBaseCommit('main'), second)
  assert.equal(await engine.captureBaseCommit('HEAD'), second)
  const pinned = await engine.provisionWorktree({ memberId: 'old-base', base: first })
  const latest = await engine.provisionWorktree({ memberId: 'new-base', base: second })
  assert.equal(pinned.baseCommit, first)
  assert.equal(pinned.headCommit, first)
  assert.equal(readRel(pinned.path, 'src/app.txt'), 'base app\n')
  assert.equal(latest.baseCommit, second)
  assert.equal(latest.headCommit, second)
  assert.equal(readRel(latest.path, 'src/app.txt'), 'second committed app\n')
  assert.equal(gitOut(repo.root, ['symbolic-ref', '--short', 'HEAD']), 'main')
  assert.equal(gitOut(repo.root, ['rev-parse', 'main']), second)
  assert.deepEqual(primarySnapshot(repo.root), before)
  // Option-looking revision text is data, not a git flag.
  await expectReject(engine.captureBaseCommit('--help'), WorktreeGitError)
  await expectReject(engine.captureBaseCommit('does-not-exist'), WorktreeGitError)
  await engine.cleanup(pinned.id)
  await engine.cleanup(latest.id)
  assert.deepEqual(primarySnapshot(repo.root), before)
})

test('status, changed-file lists and unified diff accurately separate staged, unstaged, untracked and ignored edits', async () => {
  const repo = initRepo('status-')
  const engine = engineFor(repo)
  const record = await engine.provisionWorktree({ memberId: 'delta', taskId: 't-status' })
  const id = record.id
  const work = record.path
  const initial = await engine.getStatus(id)
  assert.equal(initial.worktreeId, id)
  assert.equal(initial.memberId, 'delta')
  assert.equal(initial.branch, record.branch)
  assert.equal(initial.branchRef, record.branchRef)
  assert.equal(initial.path, work)
  assert.equal(initial.repositoryRoot, realpathSync.native(repo.root))
  assert.equal(initial.state, 'ready')
  assert.equal(initial.baseCommit, repo.base)
  assert.equal(initial.headCommit, repo.base)
  assert.equal(initial.aheadOfBase, 0)
  assert.equal(initial.clean, true)
  for (const key of ['staged', 'unstaged', 'untracked', 'conflicted', 'changedFiles']) assert.deepEqual(initial[key], [], key)
  assert.deepEqual(initial.changes, [])
  assert.deepEqual(await engine.listChangedFiles(id), { staged: [], unstaged: [], untracked: [], conflicted: [], all: [] })
  assert.equal(await engine.getDiff(id), '')
  assert.equal(await engine.getDiff(id, { base: true }), '')

  writeRel(work, 'src/app.txt', 'changed app\n')
  writeRel(work, 'docs/new-note.txt', 'hello notes\n')
  writeRel(work, 'private.ignored', 'ignored data\n')
  const dirty = await engine.getStatus(id)
  assert.equal(dirty.clean, false)
  assert.equal(dirty.headCommit, repo.base)
  assert.equal(dirty.aheadOfBase, 0)
  assert.deepEqual(dirty.staged, [])
  assert.deepEqual(dirty.unstaged, ['src/app.txt'])
  assert.deepEqual(dirty.untracked, ['docs/new-note.txt'])
  assert.deepEqual(dirty.conflicted, [])
  assert.deepEqual(dirty.changedFiles, ['docs/new-note.txt', 'src/app.txt'])
  assert.equal(dirty.changes.length, 2)
  const modified = dirty.changes.find((change) => change.path === 'src/app.txt')
  assert.deepEqual(modified, { path: 'src/app.txt', indexStatus: ' ', workTreeStatus: 'M', staged: false, unstaged: true, untracked: false, conflicted: false })
  const added = dirty.changes.find((change) => change.path === 'docs/new-note.txt')
  assert.deepEqual(added, { path: 'docs/new-note.txt', indexStatus: '?', workTreeStatus: '?', staged: false, unstaged: false, untracked: true, conflicted: false })
  assert.deepEqual(await engine.listChangedFiles(id), { staged: [], unstaged: ['src/app.txt'], untracked: ['docs/new-note.txt'], conflicted: [], all: ['docs/new-note.txt', 'src/app.txt'] })

  const workingDiff = await engine.getDiff(id)
  assert.ok(workingDiff.includes('diff --git a/src/app.txt b/src/app.txt'))
  assert.ok(workingDiff.includes('-base app'))
  assert.ok(workingDiff.includes('+changed app'))
  assert.equal(workingDiff.includes('private.ignored'), false)
  assert.equal(workingDiff.includes('new-note'), false)
  assert.equal(await engine.getDiff(id, { path: 'src/app.txt' }), workingDiff)
  assert.equal(await engine.getDiff(id, { path: 'src\\app.txt' }), workingDiff)
  assert.equal(await engine.getDiff(id, { path: 'docs/new-note.txt' }), '', 'untracked content is never read by getDiff')
  assert.ok((await engine.getDiff(id, { contextLines: 0 })).includes('+changed app'))
  const stagedEmpty = await engine.getDiff(id, { staged: true })
  assert.equal(stagedEmpty, '')

  // Stage one version and then edit over it: the two layers must stay distinguishable.
  gitRaw(work, ['add', 'src/app.txt'])
  writeRel(work, 'src/app.txt', 'unstaged app version\n')
  const both = await engine.getStatus(id)
  assert.deepEqual(both.staged, ['src/app.txt'])
  assert.deepEqual(both.unstaged, ['src/app.txt'])
  assert.deepEqual(both.untracked, ['docs/new-note.txt'])
  assert.deepEqual(both.changedFiles, ['docs/new-note.txt', 'src/app.txt'])
  const appChange = both.changes.find((change) => change.path === 'src/app.txt')
  assert.equal(appChange.staged, true)
  assert.equal(appChange.unstaged, true)
  assert.equal(appChange.indexStatus, 'M')
  assert.equal(appChange.workTreeStatus, 'M')
  const stagedDiff = await engine.getDiff(id, { staged: true, path: 'src/app.txt' })
  assert.ok(stagedDiff.includes('-base app'))
  assert.ok(stagedDiff.includes('+changed app'))
  assert.equal(stagedDiff.includes('unstaged app version'), false)
  const onlyWorking = await engine.getDiff(id, { path: 'src/app.txt' })
  assert.ok(onlyWorking.includes('-changed app'))
  assert.ok(onlyWorking.includes('+unstaged app version'))
  const net = await engine.getDiff(id, { base: true, path: 'src/app.txt' })
  assert.ok(net.includes('-base app'))
  assert.ok(net.includes('+unstaged app version'))
  assert.equal(net.includes('+changed app'), false)
  assert.ok((await engine.getDiff(id, { base: true, contextLines: 0 })).includes('+unstaged app version'))

  const badOptions = [
    [null, 'options'], [['staged'], 'options'], [{ staged: 'yes' }, 'staged'], [{ base: 1 }, 'base'],
    [{ contextLines: -1 }, 'contextLines'], [{ contextLines: 1001 }, 'contextLines'], [{ contextLines: 1.5 }, 'contextLines'], [{ contextLines: '3' }, 'contextLines'],
  ]
  for (const [options, field] of badOptions) {
    await expectReject(engine.getDiff(id, options), WorktreeInputError, (error) => assert.equal(error.field, field))
  }
  const badPaths = ['', '.', '..', '../outside', 'src/../src/app.txt', 'src/./app.txt', 'src//app.txt', '/etc/passwd', '\\server\\share\\x', 'C:/Windows/win.ini', '.git', '.git/config', 'src/.git/HEAD', ':(top)src/app.txt', ':!src/app.txt', 'src/app.txt' + String.fromCharCode(0), 'x'.repeat(4097), 9]
  for (const badPath of badPaths) {
    await expectReject(engine.getDiff(id, { path: badPath }), WorktreeInputError, (error) => assert.equal(error.field, 'path'))
  }
  await expectReject(engine.getStatus('not-an-id'), WorktreeInputError, (error) => assert.equal(error.field, 'worktreeId'))
  await expectReject(engine.getWorktree('wt-abc-0123456789ab'), WorktreeNotFoundError, 'worktree_not_found')
  await expectReject(engine.getStatus('wt-abc-0123456789ab'), WorktreeNotFoundError, 'worktree_not_found')
  assert.equal(readRel(repo.root, 'src/app.txt'), 'base app\n')
})

test('checkpoint stages and commits owned work, is idempotent when clean, and honors author and message rules', async () => {
  const repo = initRepo('checkpoint-')
  const engine = engineFor(repo, { author: { name: 'Agent Teams Bot', email: 'bot@example.test' } })
  const record = await engine.provisionWorktree({ memberId: 'epsilon', taskId: 't-commit' })
  const id = record.id
  const work = record.path
  const clean = await engine.checkpoint(id, { message: 'no changes yet' })
  assert.equal(clean.committed, false)
  assert.equal(clean.commit, repo.base)
  assert.equal(clean.headCommit, repo.base)
  assert.equal('message' in clean, false)
  assert.deepEqual((await engine.getWorktree(id)).checkpoints, [])

  writeRel(work, 'src/app.txt', 'changed app\n')
  writeRel(work, 'docs/new-note.txt', 'hello notes\n')
  writeRel(work, 'private.ignored', 'must never be committed\n')
  const first = await engine.checkpoint(id, { message: 'Implement feature X', author: { name: 'Member Override', email: 'override@example.test' } })
  assert.equal(first.worktreeId, id)
  assert.equal(first.committed, true)
  assert.equal(first.message, 'Implement feature X')
  assert.equal(first.commit, first.headCommit)
  assert.notEqual(first.commit, repo.base)
  assert.equal(gitOut(work, ['rev-parse', 'HEAD']), first.commit)
  assert.equal(gitOut(work, ['log', '-1', '--format=%an <%ae>']), 'Member Override <override@example.test>')
  assert.equal(gitOut(work, ['log', '-1', '--format=%s']), 'Implement feature X')
  assert.equal(gitOut(work, ['ls-tree', '-r', '--name-only', 'HEAD']).includes('private.ignored'), false)
  assert.ok(gitOut(work, ['ls-tree', '-r', '--name-only', 'HEAD']).includes('docs/new-note.txt'))
  const afterFirst = await engine.getStatus(id)
  assert.equal(afterFirst.clean, true)
  assert.equal(afterFirst.aheadOfBase, 1)
  assert.equal(afterFirst.headCommit, first.commit)
  const storedFirst = await engine.getWorktree(id)
  assert.equal(storedFirst.headCommit, first.commit)
  assert.equal(storedFirst.checkpoints.length, 1)
  assert.equal(storedFirst.checkpoints[0].commit, first.commit)
  assert.equal(storedFirst.checkpoints[0].message, 'Implement feature X')
  const noop = await engine.checkpoint(id, { message: 'must not create an empty commit' })
  assert.equal(noop.committed, false)
  assert.equal(noop.commit, first.commit)
  assert.equal(noop.headCommit, first.commit)
  assert.equal((await engine.getWorktree(id)).checkpoints.length, 1)

  // Stage an intermediate version, edit again, then checkpoint: the commit contains the final working tree.
  writeRel(work, 'src/app.txt', 'staged intermediate\n')
  gitRaw(work, ['add', 'src/app.txt'])
  writeRel(work, 'src/app.txt', 'final app version\n')
  const second = await engine.checkpoint(id, { message: 'Second checkpoint\n\nWith a body line' })
  assert.equal(second.committed, true)
  assert.notEqual(second.commit, first.commit)
  assert.equal(second.commit, second.headCommit)
  assert.equal(second.message, 'Second checkpoint\n\nWith a body line')
  assert.equal(gitOut(work, ['log', '-1', '--format=%an <%ae>']), 'Agent Teams Bot <bot@example.test>')
  assert.ok(gitOut(work, ['log', '-1', '--format=%B']).includes('Second checkpoint'))
  assert.ok(gitOut(work, ['log', '-1', '--format=%B']).includes('With a body line'))
  assert.equal(gitOut(work, ['show', 'HEAD:src/app.txt']), 'final app version')
  assert.equal(gitOut(work, ['show', 'HEAD:src/app.txt']).includes('\n'), false)
  const afterSecond = await engine.getStatus(id)
  assert.equal(afterSecond.clean, true)
  assert.equal(afterSecond.aheadOfBase, 2)
  assert.equal(afterSecond.headCommit, second.commit)
  const storedSecond = await engine.getWorktree(id)
  assert.equal(storedSecond.checkpoints.length, 2)
  assert.equal(storedSecond.checkpoints[1].commit, second.commit)
  assert.equal(storedSecond.headCommit, second.commit)
  assert.equal(await engine.getDiff(id), '')
  const sinceBase = await engine.getDiff(id, { base: true })
  assert.ok(sinceBase.includes('diff --git a/src/app.txt b/src/app.txt'))
  assert.ok(sinceBase.includes('+final app version'))
  assert.equal(sinceBase.includes('private.ignored'), false)
  assert.equal(sinceBase.includes('docs/guide.txt'), false)
  const justApp = await engine.getDiff(id, { base: true, contextLines: 0, path: 'src/app.txt' })
  assert.ok(justApp.includes('+final app version'))
  assert.equal(justApp.includes('docs/new-note.txt'), false)

  const beforeInvalid = await engine.getStatus(id)
  const badOptions = [
    [null, WorktreeInputError], [['x'], WorktreeInputError],
    [{ message: '' }, WorktreeInputError], [{ message: '   ' }, WorktreeInputError],
    [{ message: 'x'.repeat(10001) }, WorktreeInputError], [{ message: 'bad' + String.fromCharCode(0) + 'nul' }, WorktreeInputError],
    [{ author: null }, WorktreeInputError], [{ author: [] }, WorktreeInputError], [{ author: { extra: 'field' } }, WorktreeInputError],
    [{ author: { name: 'Bad <Name>' } }, WorktreeConfigError], [{ author: { email: 'not an email' } }, WorktreeConfigError],
  ]
  for (const [options, ErrorClass] of badOptions) await expectReject(engine.checkpoint(id, options), ErrorClass)
  assert.equal((await engine.getStatus(id)).clean, true)
  assert.equal((await engine.getWorktree(id)).checkpoints.length, 2)
  assert.deepEqual((await engine.getStatus(id)).headCommit, beforeInvalid.headCommit)
  assert.equal(readRel(repo.root, 'src/app.txt'), 'base app\n')
  assert.equal(gitOut(repo.root, ['rev-parse', 'HEAD']), repo.base)
})

test('guarded integration fast-forwards an explicit clean target branch and refuses checked-out targets', async () => {
  const repo = initRepo('integrate-ff-')
  const engine = engineFor(repo)
  const record = await engine.provisionWorktree({ memberId: 'feature-dev', taskId: 't-integrate' })
  const id = record.id
  const initial = await engine.prepareIntegration(id, { target: 'main' })
  assert.equal(initial.status, 'up_to_date')
  assert.equal(initial.applicable, true)
  assert.equal(initial.targetCheckedOut, true)
  assert.equal(initial.targetWorktreePath, realpathSync.native(repo.root))
  assert.equal(initial.sourceCommit, repo.base)
  assert.equal(initial.targetCommit, repo.base)
  assert.equal(initial.sourceBranch, record.branch)
  assert.equal(initial.sourceRef, record.branchRef)
  assert.equal(initial.targetBranch, 'main')
  assert.equal(initial.targetRef, 'refs/heads/main')
  assert.deepEqual(initial.conflicts, [])
  const noop = await engine.integrate(id, { target: 'main' })
  assert.equal(noop.status, 'up_to_date')
  assert.equal(noop.applied, false)
  assert.equal(noop.previousTargetCommit, repo.base)
  assert.equal('newTargetCommit' in noop, false)
  assert.equal((await engine.getWorktree(id)).integrations.length, 0)
  assert.equal(gitOut(repo.root, ['rev-parse', 'main']), repo.base)

  // A fresh clean branch can receive the member's checkpoint by fast-forward.
  gitRaw(repo.root, ['branch', 'release', repo.base])
  writeRel(record.path, 'src/app.txt', 'feature from member\n')
  writeRel(record.path, 'src/feature.txt', 'brand new feature\n')
  const checkpoint = await engine.checkpoint(id, { message: 'Add feature from member' })
  const before = primarySnapshot(repo.root)
  const checkedOut = await engine.prepareIntegration(id, { target: 'main' })
  assert.equal(checkedOut.status, 'fast_forward')
  assert.equal(checkedOut.fastForwardCommit, checkpoint.commit)
  assert.equal(checkedOut.applicable, false)
  assert.equal(checkedOut.reason, 'target_checked_out')
  assert.equal(checkedOut.targetCheckedOut, true)
  await expectReject(engine.integrate(id, { target: 'main' }), WorktreeIntegrationError, 'target_checked_out')
  assert.equal(gitOut(repo.root, ['rev-parse', 'main']), repo.base)
  assert.deepEqual(primarySnapshot(repo.root), before)
  const plan = await engine.prepareIntegration(id, { target: 'refs/heads/release' })
  assert.equal(plan.targetBranch, 'release')
  assert.equal(plan.targetRef, 'refs/heads/release')
  assert.equal(plan.targetCheckedOut, false)
  assert.equal(plan.targetWorktreePath, null)
  assert.equal(plan.status, 'fast_forward')
  assert.equal(plan.applicable, true)
  assert.equal(plan.reason, undefined)
  assert.equal(plan.fastForwardCommit, checkpoint.commit)
  assert.equal(plan.targetCommit, repo.base)
  assert.equal(plan.sourceCommit, checkpoint.commit)
  const result = await engine.integrate(id, { target: 'release', expectedTargetCommit: repo.base, message: 'Ignored on fast-forward' })
  assert.equal(result.applied, true)
  assert.equal(result.strategy, 'fast_forward')
  assert.equal(result.status, 'fast_forward')
  assert.equal(result.previousTargetCommit, repo.base)
  assert.equal(result.newTargetCommit, checkpoint.commit)
  assert.equal(result.targetBranch, 'release')
  assert.equal(gitOut(repo.root, ['rev-parse', 'refs/heads/release']), checkpoint.commit)
  assert.equal(gitOut(repo.root, ['show', 'release:src/app.txt']), 'feature from member')
  assert.equal(gitOut(repo.root, ['show', 'release:src/feature.txt']), 'brand new feature')
  assert.equal(gitOut(repo.root, ['rev-parse', 'main']), repo.base)
  assert.deepEqual(primarySnapshot(repo.root), before)
  const stored = await engine.getWorktree(id)
  assert.equal(stored.headCommit, checkpoint.commit)
  assert.equal(stored.integrations.length, 1)
  assert.equal(stored.integrations[0].targetBranch, 'release')
  assert.equal(stored.integrations[0].targetRef, 'refs/heads/release')
  assert.equal(stored.integrations[0].previousTargetCommit, repo.base)
  assert.equal(stored.integrations[0].newTargetCommit, checkpoint.commit)
  assert.equal(stored.integrations[0].sourceCommit, checkpoint.commit)
  assert.equal(stored.integrations[0].strategy, 'fast_forward')
  assert.equal(typeof stored.integrations[0].at, 'string')
  const again = await engine.integrate(id, { target: 'release' })
  assert.equal(again.status, 'up_to_date')
  assert.equal(again.applied, false)
  assert.equal(again.previousTargetCommit, checkpoint.commit)
  assert.equal((await engine.getWorktree(id)).integrations.length, 1)
  const cleaned = await engine.cleanup(id)
  assert.equal(cleaned.removed, true)
  // Cleanup removes only the member branch; the integrated target keeps the commit.
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', record.branchRef]), false)
  assert.equal(gitOut(repo.root, ['rev-parse', 'release']), checkpoint.commit)
  assert.deepEqual(primarySnapshot(repo.root), before)
})

test('guarded integration merges a clean diverged target without touching any checked-out branch', async () => {
  const repo = initRepo('integrate-merge-')
  const engine = engineFor(repo)
  const record = await engine.provisionWorktree({ memberId: 'merger', taskId: 't-merge' })
  const id = record.id
  // Primary work on main touches docs/guide.txt only.
  writeRel(repo.root, 'docs/guide.txt', 'primary docs line\n')
  gitRaw(repo.root, ['add', 'docs/guide.txt'])
  gitRaw(repo.root, ['commit', '-m', 'primary guide update'])
  const mainTip = gitOut(repo.root, ['rev-parse', 'main'])
  gitRaw(repo.root, ['branch', 'integration-lane', mainTip])
  // Member work touches src/app.txt and a new file; no conflict with main.
  writeRel(record.path, 'src/app.txt', 'member app line\n')
  writeRel(record.path, 'src/member-only.txt', 'only the member added this\n')
  const checkpoint = await engine.checkpoint(id, { message: 'Member app work' })
  assert.notEqual(checkpoint.commit, repo.base)
  assert.notEqual(checkpoint.commit, mainTip)
  assert.notEqual(mainTip, repo.base)
  const before = primarySnapshot(repo.root)
  const plan = await engine.prepareIntegration(id, { target: 'integration-lane' })
  assert.deepEqual(plan, {
    worktreeId: id, memberId: 'merger', sourceBranch: record.branch, sourceRef: record.branchRef, sourceCommit: checkpoint.commit,
    targetBranch: 'integration-lane', targetRef: 'refs/heads/integration-lane', targetCommit: mainTip,
    targetCheckedOut: false, targetWorktreePath: null, status: 'merge', conflicts: [], mergeTree: plan.mergeTree,
    fastForwardCommit: null, applicable: true,
  })
  assert.match(plan.mergeTree, /^[0-9a-f]{40,64}$/)
  assert.deepEqual(primarySnapshot(repo.root), before, 'prepare must not change any ref or working file')
  assert.equal(gitOut(repo.root, ['rev-parse', 'integration-lane']), mainTip)
  const result = await engine.integrate(id, { target: 'integration-lane', expectedTargetCommit: mainTip, message: 'Integrate member app work' })
  assert.equal(result.applied, true)
  assert.equal(result.strategy, 'merge')
  assert.equal(result.status, 'merge')
  assert.equal(result.previousTargetCommit, mainTip)
  assert.equal(result.sourceCommit, checkpoint.commit)
  assert.notEqual(result.newTargetCommit, mainTip)
  assert.notEqual(result.newTargetCommit, checkpoint.commit)
  assert.equal(result.targetBranch, 'integration-lane')
  assert.equal(result.mergeTree, plan.mergeTree)
  assert.equal(gitOut(repo.root, ['rev-parse', 'integration-lane']), result.newTargetCommit)
  const parents = gitOut(repo.root, ['rev-list', '--parents', '-n', '1', result.newTargetCommit]).split(' ')
  assert.deepEqual(parents, [result.newTargetCommit, mainTip, checkpoint.commit], 'first parent is target, second is source')
  assert.equal(gitOut(repo.root, ['show', 'integration-lane:docs/guide.txt']), 'primary docs line')
  assert.equal(gitOut(repo.root, ['show', 'integration-lane:src/app.txt']), 'member app line')
  assert.equal(gitOut(repo.root, ['show', 'integration-lane:src/member-only.txt']), 'only the member added this')
  assert.ok(gitOut(repo.root, ['log', '-1', '--format=%B', result.newTargetCommit]).includes('Integrate member app work'))
  const stored = await engine.getWorktree(id)
  assert.equal(stored.headCommit, checkpoint.commit)
  assert.equal(stored.integrations.length, 1)
  assert.equal(stored.integrations[0].strategy, 'merge')
  assert.equal(stored.integrations[0].newTargetCommit, result.newTargetCommit)
  assert.equal(stored.integrations[0].targetBranch, 'integration-lane')
  // Only the non-checked-out target ref moved; main, HEAD and files stay exactly as before.
  assert.equal(gitOut(repo.root, ['rev-parse', 'main']), mainTip)
  assert.deepEqual(primarySnapshot(repo.root), before)
  assert.equal(readRel(record.path, 'src/app.txt'), 'member app line\n')
  const second = await engine.integrate(id, { target: 'integration-lane' })
  assert.equal(second.applied, false)
  assert.equal(second.status, 'up_to_date')
  assert.equal(second.previousTargetCommit, result.newTargetCommit)
  const cleaned = await engine.cleanup(id)
  assert.equal(cleaned.removed, true)
  assert.equal(gitOut(repo.root, ['rev-parse', 'integration-lane']), result.newTargetCommit)
  assert.deepEqual(primarySnapshot(repo.root), before)
})

test('integration surfaces conflicts and stale expectations while leaving every ref and user file untouched', async () => {
  const repo = initRepo('integrate-conflict-')
  const engine = engineFor(repo)
  const record = await engine.provisionWorktree({ memberId: 'conflicted', taskId: 't-conflict' })
  const id = record.id
  gitRaw(repo.root, ['branch', 'integration-lane', repo.base])
  writeRel(record.path, 'src/app.txt', 'member conflicting app\n')
  const checkpoint = await engine.checkpoint(id, { message: 'Member conflicting edit' })
  // A successful earlier integration into integration-lane is recorded on the source.
  const earlier = await engine.integrate(id, { target: 'integration-lane' })
  assert.equal(earlier.applied, true)
  assert.equal(earlier.strategy, 'fast_forward')
  // Now make main diverge with a conflicting edit of the same base line.
  writeRel(repo.root, 'src/app.txt', 'primary conflicting app\n')
  gitRaw(repo.root, ['add', 'src/app.txt'])
  gitRaw(repo.root, ['commit', '-m', 'primary conflicting edit'])
  const mainTip = gitOut(repo.root, ['rev-parse', 'main'])
  gitRaw(repo.root, ['branch', 'conflict-target', mainTip])
  const before = primarySnapshot(repo.root)
  const storedBefore = await engine.getWorktree(id)
  const plan = await engine.prepareIntegration(id, { target: 'conflict-target' })
  assert.equal(plan.status, 'conflict')
  assert.equal(plan.applicable, false)
  assert.equal(plan.reason, 'conflict')
  // merge-tree wrote a conflicted candidate tree object, but it is never committed or applied.
  assert.match(plan.mergeTree, /^[0-9a-f]{40,64}$/)
  assert.equal(plan.fastForwardCommit, null)
  assert.equal(plan.targetCheckedOut, false)
  assert.equal(plan.targetCommit, mainTip)
  assert.equal(plan.sourceCommit, checkpoint.commit)
  assert.deepEqual(plan.conflicts, ['src/app.txt'])
  assert.deepEqual(primarySnapshot(repo.root), before)
  assert.equal(gitOut(repo.root, ['rev-parse', 'conflict-target']), mainTip)
  assert.equal(gitOut(repo.root, ['rev-parse', 'integration-lane']), earlier.newTargetCommit)

  const refused = await engine.integrate(id, { target: 'conflict-target' })
  assert.equal(refused.status, 'conflict')
  assert.equal(refused.applied, false)
  assert.equal(refused.applicable, false)
  assert.equal(refused.reason, 'conflict')
  assert.equal(refused.previousTargetCommit, mainTip)
  assert.equal('newTargetCommit' in refused, false)
  assert.deepEqual(refused.conflicts, ['src/app.txt'])
  assert.equal(gitOut(repo.root, ['rev-parse', 'conflict-target']), mainTip)
  assert.deepEqual(primarySnapshot(repo.root), before)
  assert.deepEqual(await engine.getWorktree(id), storedBefore)
  // A conflict takes precedence even when the target is the checked-out main branch.
  const checkedConflict = await engine.integrate(id, { target: 'main' })
  assert.equal(checkedConflict.applied, false)
  assert.equal(checkedConflict.reason, 'conflict')
  assert.equal(gitOut(repo.root, ['rev-parse', 'main']), mainTip)
  assert.equal(readRel(repo.root, 'src/app.txt'), 'primary conflicting app\n')
  assert.deepEqual(primarySnapshot(repo.root), before)
  // The source still holds the member's version; conflict never rewrites its checkout.
  assert.equal(readRel(record.path, 'src/app.txt'), 'member conflicting app\n')
  assert.equal((await engine.getStatus(id)).clean, true)
  assert.equal((await engine.getWorktree(id)).integrations.length, 1)
  // The previously recorded fast-forward target still makes the source safe to clean.
  const cleanup = await engine.cleanup(id)
  assert.equal(cleanup.removed, true)
  assert.equal(gitOut(repo.root, ['rev-parse', 'integration-lane']), earlier.newTargetCommit)
  assert.deepEqual(primarySnapshot(repo.root), before)

  const pinned = await engine.provisionWorktree({ memberId: 'stale-pin', taskId: 't-pin' })
  writeRel(pinned.path, 'src/app.txt', 'stale pin edit\n')
  const pinnedCommit = await engine.checkpoint(pinned.id)
  gitRaw(repo.root, ['branch', 'pin-target', mainTip])
  const pinBefore = primarySnapshot(repo.root)
  await expectReject(engine.integrate(pinned.id, { target: 'pin-target', expectedTargetCommit: repo.base }), WorktreeIntegrationError, 'target_changed')
  assert.equal(gitOut(repo.root, ['rev-parse', 'pin-target']), mainTip)
  assert.equal((await engine.getWorktree(pinned.id)).integrations.length, 0)
  assert.deepEqual(primarySnapshot(repo.root), pinBefore)
  for (const badPin of ['', 'abc123', repo.base.toUpperCase(), repo.base + ' ', 'z'.repeat(40), repo.base + '0', 7, null]) {
    await expectReject(engine.integrate(pinned.id, { target: 'pin-target', expectedTargetCommit: badPin }), WorktreeInputError, (error) => assert.equal(error.field, 'expectedTargetCommit'))
  }
  await expectReject(engine.integrate(pinned.id, { target: 'pin-target', message: '' }), WorktreeInputError, (error) => assert.equal(error.field, 'message'))
  assert.deepEqual(primarySnapshot(repo.root), pinBefore)
  await engine.cleanup(pinned.id, { force: true })
  assert.equal(gitOut(repo.root, ['rev-parse', 'pin-target']), mainTip)
  assert.ok(pinnedCommit.commit)
})

test('integration rejects invalid, ambiguous and remote-looking targets as data, never as ref options', async () => {
  const repo = initRepo('integrate-targets-')
  const engine = engineFor(repo)
  const record = await engine.provisionWorktree({ memberId: 'target-guard', taskId: 't-target' })
  writeRel(record.path, 'src/app.txt', 'target guard change\n')
  const made = await engine.checkpoint(record.id, { message: 'Target guard commit' })
  const before = primarySnapshot(repo.root)
  const invalidTargets = ['', 'refs/tags/v1', 'refs/remotes/origin/main', 'refs/heads/', '--force', '-d', 'bad name', 'main..x', 'main.lock', '.', 'a//b', 'ends/', 'refs/heads/main//x', 'has~tilde', 'has^caret', 'has:colon', 'has?question', 'has*star', 'has[glob]', 'has@{1}', 'has' + String.fromCharCode(0) + 'nul', 'line\nbreak', 'x'.repeat(1025), record.branch, 7, null]
  for (const target of invalidTargets) {
    await expectReject(engine.prepareIntegration(record.id, { target }), WorktreeIntegrationError, (error) => { assert.equal(error.code, 'invalid_target', JSON.stringify(target)); assert.equal(error.worktreeId, record.id) })
    await expectReject(engine.integrate(record.id, { target }), WorktreeIntegrationError, 'invalid_target')
  }
  for (const target of ['missing-branch', 'missing/nested', 'HEAD']) {
    await expectReject(engine.prepareIntegration(record.id, { target }), WorktreeIntegrationError, 'target_not_found')
  }
  for (const target of ['refs/tags', 'refs/']) {
    await expectReject(engine.prepareIntegration(record.id, { target }), WorktreeIntegrationError, 'invalid_target')
  }
  for (const request of [null, [], 'main', 4]) {
    await expectReject(engine.prepareIntegration(record.id, request), WorktreeInputError, (error) => assert.equal(error.field, 'request'))
    await expectReject(engine.integrate(record.id, request), WorktreeInputError, (error) => assert.equal(error.field, 'request'))
  }
  await expectReject(engine.prepareIntegration('wt-abc-0123456789ab', { target: 'main' }), WorktreeNotFoundError, 'worktree_not_found')
  await expectReject(engine.integrate('bad-id', { target: 'main' }), WorktreeInputError, (error) => assert.equal(error.field, 'worktreeId'))
  assert.equal(gitOut(repo.root, ['rev-parse', 'HEAD']), repo.base)
  assert.equal(gitOut(record.path, ['rev-parse', 'HEAD']), made.commit)
  assert.equal((await engine.getWorktree(record.id)).integrations.length, 0)
  assert.deepEqual(primarySnapshot(repo.root), before)
  await engine.cleanup(record.id, { force: true })
})

test('cleanup refuses dirty and unmerged work without force and records safe tombstones', async () => {
  const repo = initRepo('cleanup-refuse-')
  const engine = engineFor(repo)
  await expectReject(engine.cleanup('bad-id'), WorktreeInputError, (error) => assert.equal(error.field, 'worktreeId'))
  await expectReject(engine.cleanup('wt-abc-0123456789ab'), WorktreeNotFoundError, 'worktree_not_found')
  const dirtyRecord = await engine.provisionWorktree({ memberId: 'dirty-member', taskId: 't-dirty' })
  await expectReject(engine.cleanup(dirtyRecord.id, null), WorktreeInputError, (error) => assert.equal(error.field, 'options'))
  await expectReject(engine.cleanup(dirtyRecord.id, { force: 'yes' }), WorktreeInputError, (error) => assert.equal(error.field, 'force'))
  assert.deepEqual(await engine.getWorktree(dirtyRecord.id), dirtyRecord)
  writeRel(dirtyRecord.path, 'scratch.untracked', 'unsaved member work\n')
  const dirtyBefore = await engine.getStatus(dirtyRecord.id)
  const beforePrimary = primarySnapshot(repo.root)
  const dirtyError = await expectReject(engine.cleanup(dirtyRecord.id), WorktreeDirtyError, (error) => {
    assert.equal(error.code, 'worktree_dirty')
    assert.equal(error.worktreeId, dirtyRecord.id)
    assert.deepEqual(error.status, dirtyBefore)
    assert.deepEqual(error.status.untracked, ['scratch.untracked'])
  })
  assert.ok(dirtyError.message.includes('uncommitted changes'))
  assert.deepEqual(await engine.getWorktree(dirtyRecord.id), dirtyRecord, 'a refused cleanup must not write the record')
  assert.equal(existsSync(dirtyRecord.path), true)
  assert.equal(readRel(dirtyRecord.path, 'scratch.untracked'), 'unsaved member work\n')
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', dirtyRecord.branchRef]), true)
  assert.deepEqual(primarySnapshot(repo.root), beforePrimary)
  const dirtyAudit = await engine.getAuditLog({ worktreeId: dirtyRecord.id })
  const lastRefusal = dirtyAudit.filter((event) => event.action === 'cleanup.refused').at(-1)
  assert.equal(lastRefusal.details.code, 'worktree_dirty')
  assert.equal(lastRefusal.details.reason, 'cleanup')
  assert.equal(lastRefusal.details.forced, false)
  const forcedDirty = await engine.cleanup(dirtyRecord.id, { force: true })
  assert.deepEqual(forcedDirty, { worktreeId: dirtyRecord.id, removed: true, alreadyRemoved: false, forced: true, pathRemoved: true, branchRemoved: true })
  assert.equal(existsSync(dirtyRecord.path), false)
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', dirtyRecord.branchRef]), false)
  const dirtyTombstone = await engine.getWorktree(dirtyRecord.id)
  assert.equal(dirtyTombstone.state, 'removed')
  assert.equal(dirtyTombstone.removedAt !== undefined, true)
  assert.equal('cleanupRequested' in dirtyTombstone, false)
  assert.equal('lastError' in dirtyTombstone, false)
  assert.equal(dirtyTombstone.headCommit, repo.base)
  assert.deepEqual(await engine.getStatus(dirtyRecord.id).catch((error) => error.code), 'worktree_not_ready')
  assert.deepEqual(await engine.cleanup(dirtyRecord.id), { worktreeId: dirtyRecord.id, removed: true, alreadyRemoved: true, forced: false, pathRemoved: false, branchRemoved: false })
  assert.equal((await engine.listWorktrees()).some((record) => record.id === dirtyRecord.id), false)
  assert.equal((await engine.listWorktrees({ includeRemoved: true })).some((record) => record.id === dirtyRecord.id), true)
  const actionsForDirty = (await engine.getAuditLog({ worktreeId: dirtyRecord.id })).map((event) => event.action)
  assert.deepEqual(actionsForDirty, ['provision.start', 'provision.ready', 'cleanup.refused', 'cleanup.start', 'cleanup.complete'])
  const dirtyComplete = (await engine.getAuditLog({ worktreeId: dirtyRecord.id, action: 'cleanup.complete' }))[0]
  assert.equal(dirtyComplete.details.forced, true)
  assert.equal(dirtyComplete.details.pathRemoved, true)
  assert.equal(dirtyComplete.details.branchRemoved, true)
  assert.equal(dirtyComplete.details.finalState, 'removed')

  const unmerged = await engine.provisionWorktree({ memberId: 'unmerged-member', taskId: 't-unmerged' })
  writeRel(unmerged.path, 'src/app.txt', 'committed only on member branch\n')
  const saved = await engine.checkpoint(unmerged.id, { message: 'Unintegrated work' })
  assert.equal(saved.committed, true)
  const storedBefore = await engine.getWorktree(unmerged.id)
  const unmergedError = await expectReject(engine.cleanup(unmerged.id), WorktreeUnmergedError, (error) => {
    assert.equal(error.code, 'unmerged_commits')
    assert.equal(error.worktreeId, unmerged.id)
    assert.equal(error.branch, unmerged.branch)
    assert.equal(error.headCommit, saved.commit)
    assert.equal(error.baseCommit, repo.base)
  })
  assert.ok(unmergedError.message.includes('force: true'))
  assert.deepEqual(await engine.getWorktree(unmerged.id), storedBefore)
  assert.equal(existsSync(unmerged.path), true)
  assert.equal(readRel(unmerged.path, 'src/app.txt'), 'committed only on member branch\n')
  assert.equal(gitOut(repo.root, ['rev-parse', unmerged.branchRef]), saved.commit)
  const refusedUnmerged = await engine.getAuditLog({ worktreeId: unmerged.id, action: 'cleanup.refused' })
  assert.equal(refusedUnmerged.length, 1)
  assert.equal(refusedUnmerged[0].details.code, 'unmerged_commits')
  assert.deepEqual(primarySnapshot(repo.root), beforePrimary)
  await expectReject(engine.cleanup(unmerged.id, { force: false }), WorktreeUnmergedError, 'unmerged_commits')
  const forcedUnmerged = await engine.cleanup(unmerged.id, { force: true })
  assert.deepEqual(forcedUnmerged, { worktreeId: unmerged.id, removed: true, alreadyRemoved: false, forced: true, pathRemoved: true, branchRemoved: true })
  assert.equal(existsSync(unmerged.path), false)
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', unmerged.branchRef]), false)
  const tombstone = await engine.getWorktree(unmerged.id)
  assert.equal(tombstone.state, 'removed')
  assert.equal(tombstone.headCommit, saved.commit)
  assert.equal(tombstone.checkpoints.length, 1)
  assert.equal((await engine.getAuditLog({ worktreeId: unmerged.id, action: 'cleanup.refused' })).length, 2)
  assert.deepEqual(primarySnapshot(repo.root), beforePrimary)
})

test('cleanup force never bypasses branch, lock or ownership guards', async () => {
  const repo = initRepo('cleanup-ownership-')
  const engine = engineFor(repo)
  const beforePrimary = primarySnapshot(repo.root)
  const record = await engine.provisionWorktree({ memberId: 'guarded', taskId: 't-guard' })
  writeRel(record.path, 'scratch.untracked', 'dirty owned checkout\n')
  // 1. A registered worktree switched to another branch is not ours to delete.
  gitRaw(record.path, ['checkout', '-b', 'rogue-branch'])
  const wrongBranch = await expectReject(engine.cleanup(record.id, { force: true }), WorktreeOwnershipError, 'worktree_branch_mismatch')
  assert.ok(wrongBranch.message.includes(record.branch))
  assert.equal(readRel(record.path, 'scratch.untracked'), 'dirty owned checkout\n')
  assert.equal(gitOut(record.path, ['symbolic-ref', '--short', 'HEAD']), 'rogue-branch')
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', record.branchRef]), true)
  assert.deepEqual(await engine.getWorktree(record.id), record)
  gitRaw(record.path, ['checkout', record.branch])
  // 2. A locked worktree may be in use even if it is dirty; force does not unlock it.
  gitRaw(repo.root, ['worktree', 'lock', '--reason', 'in use by a live process', record.path])
  await expectReject(engine.cleanup(record.id, { force: true }), WorktreeOwnershipError, 'worktree_locked')
  assert.equal(existsSync(record.path), true)
  assert.equal(readRel(record.path, 'scratch.untracked'), 'dirty owned checkout\n')
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', record.branchRef]), true)
  const lockedAudit = await engine.getAuditLog({ worktreeId: record.id, action: 'cleanup.refused' })
  assert.deepEqual(lockedAudit.map((event) => event.details.code), ['worktree_branch_mismatch', 'worktree_locked'])
  assert.equal(lockedAudit.every((event) => event.details.forced === true), true)
  assert.deepEqual(await engine.getWorktree(record.id), record)
  gitRaw(repo.root, ['worktree', 'unlock', record.path])
  // Once ownership is restored, the ordinary dirty guard still applies without force.
  await expectReject(engine.cleanup(record.id), WorktreeDirtyError, 'worktree_dirty')
  rmSync(path.join(record.path, 'scratch.untracked'))
  const cleaned = await engine.cleanup(record.id)
  assert.deepEqual(cleaned, { worktreeId: record.id, removed: true, alreadyRemoved: false, forced: false, pathRemoved: true, branchRemoved: true })
  assert.ok(gitOk(repo.root, ['show-ref', '--verify', '--quiet', 'refs/heads/rogue-branch']), 'unrelated branch created in the checkout is not touched')
  assert.deepEqual(primarySnapshot(repo.root), beforePrimary)

  // 3. A worktree moved elsewhere is still registered to the generated branch and must not be deleted by record id.
  const moved = await engine.provisionWorktree({ memberId: 'moved', taskId: 't-moved' })
  const movedElsewhere = path.join(makeTemp('moved-out-'), 'elsewhere')
  gitRaw(repo.root, ['worktree', 'move', moved.path, movedElsewhere])
  assert.equal(existsSync(moved.path), false)
  await expectReject(engine.cleanup(moved.id, { force: true }), WorktreeOwnershipError, 'branch_checked_out_elsewhere')
  assert.equal(readRel(movedElsewhere, 'src/app.txt'), 'base app\n')
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', moved.branchRef]), true)
  assert.deepEqual(await engine.getWorktree(moved.id), moved)
  gitRaw(repo.root, ['worktree', 'move', movedElsewhere, moved.path])
  assert.equal((await engine.cleanup(moved.id)).removed, true)
  assert.deepEqual(primarySnapshot(repo.root), beforePrimary)

  // 4. Tampered record metadata fails closed before any Git removal runs.
  const tampered = await engine.provisionWorktree({ memberId: 'tampered', taskId: 't-tampered' })
  const forged = { ...await engine.getWorktree(tampered.id), path: repo.root }
  await writeRecordFile(engine, tampered.id, forged)
  await expectReject(engine.cleanup(tampered.id, { force: true }), WorktreeOwnershipError, 'metadata_mismatch')
  assert.equal(readRel(repo.root, 'src/app.txt'), 'base app\n')
  assert.equal(existsSync(tampered.path), true)
  assert.equal(readRel(tampered.path, 'src/app.txt'), 'base app\n')
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', tampered.branchRef]), true)
  assert.deepEqual(primarySnapshot(repo.root), beforePrimary)
  assert.equal((await engine.getAuditLog({ worktreeId: tampered.id, action: 'cleanup.refused' })).at(-1).details.code, 'metadata_mismatch')
})

test('cleanup never deletes a directory that Git no longer registers as the owned worktree', async () => {
  const repo = initRepo('cleanup-unregistered-')
  const engine = engineFor(repo)
  const record = await engine.provisionWorktree({ memberId: 'orphan', taskId: 't-orphan' })
  const paths = await engine.getPaths()
  const adminRoot = path.join(paths.gitCommonDir, 'worktrees')
  let adminDir
  for (const entry of readdirSync(adminRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const pointerFile = path.join(adminRoot, entry.name, 'gitdir')
    if (!existsSync(pointerFile)) continue
    const pointer = readFileSync(pointerFile, 'utf8').trim()
    if (path.resolve(adminRoot, entry.name, pointer) === path.join(record.path, '.git')) adminDir = path.join(adminRoot, entry.name)
  }
  assert.ok(adminDir, 'expected a Git administrative directory for the new worktree')
  const beforePrimary = primarySnapshot(repo.root)
  writeRel(record.path, 'precious-uncommitted.txt', 'must survive refusal\n')
  // Simulate administrative metadata disappearance: the directory is now an ordinary folder, not a registered worktree.
  rmSync(adminDir, { recursive: true, force: true })
  const listed = gitOut(repo.root, ['worktree', 'list'])
  assert.equal(listed.includes(record.path), false)
  await expectReject(engine.cleanup(record.id, { force: true }), WorktreeOwnershipError, 'unregistered_path_exists')
  assert.equal(existsSync(record.path), true)
  assert.equal(readRel(record.path, 'precious-uncommitted.txt'), 'must survive refusal\n')
  assert.equal(readRel(record.path, 'src/app.txt'), 'base app\n')
  assert.equal(readRel(record.path, '.git').startsWith('gitdir:'), true)
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', record.branchRef]), true)
  assert.deepEqual(await engine.getWorktree(record.id), record)
  assert.deepEqual(primarySnapshot(repo.root), beforePrimary)
  const report = await engine.recover()
  assert.equal(report.entries.length, 1)
  assert.equal(report.entries[0].worktreeId, record.id)
  assert.equal(report.entries[0].action, 'needs_attention')
  assert.ok(report.entries[0].issues.includes('worktree_missing_or_unregistered'))
  assert.equal(existsSync(record.path), true, 'recovery must not delete or overwrite an unregistered directory')
  assert.equal(readRel(record.path, 'precious-uncommitted.txt'), 'must survive refusal\n')
})

function makeFaultGit({ matches, mode = 'fail', exitCode = 1, stderr = 'injected git fault' }) {
  const dir = makeTemp('fault-git-')
  const wrapper = path.join(dir, 'git-wrapper.cjs')
  const log = path.join(dir, 'invocations.jsonl')
  const source = [
    "'use strict'",
    "const fs = require('node:fs')",
    "const cp = require('node:child_process')",
    'const args = process.argv.slice(2)',
    'const log = ' + JSON.stringify(log),
    'const gitConfig = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("GIT_CONFIG_")))',
    "fs.appendFileSync(log, JSON.stringify({ args, at: Date.now(), gitConfig }) + '\\n')",
    "const joined = args.join(' ')",
    'const matches = ' + JSON.stringify(matches),
    'const mode = ' + JSON.stringify(mode),
    'if (matches.some((needle) => joined.includes(needle))) {',
    "  if (mode === 'hang') { setInterval(() => {}, 1000) }",
    '  else {',
    "    if (mode === 'run-then-fail') cp.spawnSync('git', args, { stdio: 'inherit', windowsHide: true })",
    '    process.stderr.write(' + JSON.stringify(stderr + '\n') + ')',
    '    process.exit(' + String(exitCode) + ')',
    '  }',
    '} else {',
    "  const result = cp.spawnSync('git', args, { stdio: 'inherit', windowsHide: true })",
    "  if (result.error) { process.stderr.write(String(result.error.message)); process.exit(127) }",
    '  process.exit(result.status === null ? 1 : result.status)',
    '}',
    '',
  ].join('\n')
  writeFileSync(wrapper, source)
  const records = () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []
  return { dir, wrapper, log, records, invocations: () => records().map((record) => record.args) }
}

function faultEngineFor(repo, fault, extra = {}) {
  return new GitWorktreeEngine({ repositoryRoot: repo.root, gitCommand: process.execPath, gitPrefixArgs: [fault.wrapper], ...extra })
}

test('provisioning rolls back only its own artifacts when Git reset fails after worktree creation', async () => {
  const repo = initRepo('fault-reset-')
  const healthy = engineFor(repo)
  await healthy.initialize()
  const before = primarySnapshot(repo.root)
  const fault = makeFaultGit({ matches: ['reset --hard'], mode: 'fail', exitCode: 23, stderr: 'injected reset failure' })
  const engine = faultEngineFor(repo, fault)
  const error = await expectReject(engine.provisionWorktree({ memberId: 'fault-reset', taskId: 't-fault' }), WorktreeProvisionError, (caught) => {
    assert.equal(caught.code, 'provision_failed')
    assert.equal(caught.rolledBack, true)
    assert.ok(caught.worktreeId.startsWith('wt-'))
    assert.ok(caught.message.includes('injected reset failure'))
    assert.ok(caught.message.includes('rolled back'))
    const cause = caught.cause
    assert.ok(cause instanceof WorktreeGitError)
    assert.equal(cause.code, 'git_command_failed')
    assert.equal(cause.exitCode, 23)
    assert.equal(cause.timedOut, false)
    assert.equal(cause.aborted, false)
    assert.ok(cause.stderr.includes('injected reset failure'))
    assert.ok(cause.command.some((part) => part === 'reset'))
  })
  const record = await healthy.getWorktree(error.worktreeId)
  assert.equal(record.state, 'failed')
  assert.equal(record.headCommit, repo.base)
  assert.equal(typeof record.rolledBackAt, 'string')
  assert.equal('cleanupRequested' in record, false)
  assert.ok(record.lastError.includes('Git command failed (reset --hard'))
  assert.ok(record.lastError.includes('injected reset failure'))
  assert.equal(existsSync(record.path), false)
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', record.branchRef]), false)
  assert.equal(gitRaw(repo.root, ['worktree', 'list', '--porcelain']).stdout.includes(record.path.replaceAll('\\', '/')), false)
  assert.deepEqual(await healthy.getStatus(record.id).catch((caught) => caught.code), 'worktree_not_ready')
  assert.deepEqual(primarySnapshot(repo.root), before)
  assert.ok(fault.invocations().some((args) => args.join(' ').includes('reset --hard --no-recurse-submodules')))
  const audit = await healthy.getAuditLog({ worktreeId: record.id })
  assert.deepEqual(audit.map((event) => event.action), ['provision.start', 'cleanup.start', 'cleanup.complete', 'provision.failed'])
  assert.equal(audit[1].details.reason, 'provision-rollback')
  assert.equal(audit[2].details.finalState, 'failed')
  assert.equal(audit[2].details.pathRemoved, true)
  assert.equal(audit[2].details.branchRemoved, true)
  assert.equal(audit[3].details.rolledBack, true)
  assert.ok(audit[3].details.error.includes('injected reset failure'))
  const recovery = await healthy.recover()
  assert.deepEqual(recovery.entries, [{ worktreeId: record.id, memberId: 'fault-reset', stateBefore: 'failed', stateAfter: 'failed', action: 'already_failed', issues: ['rolled_back'] }])
})

test('a hung Git provisioning command is killed at the deadline and its partial artifacts rolled back', async () => {
  const repo = initRepo('fault-hang-')
  const before = primarySnapshot(repo.root)
  const fault = makeFaultGit({ matches: ['worktree add'], mode: 'hang' })
  const engine = faultEngineFor(repo, fault, { timeoutMs: 700 })
  const started = Date.now()
  const error = await expectReject(engine.provisionWorktree({ memberId: 'fault-hang', taskId: 't-hang' }), WorktreeProvisionError, (caught) => {
    assert.equal(caught.rolledBack, true)
    assert.ok(caught.message.includes('timed out'))
    const cause = caught.cause
    assert.ok(cause instanceof WorktreeGitError)
    assert.equal(cause.code, 'git_command_failed')
    assert.equal(cause.timedOut, true)
    assert.equal(cause.aborted, false)
    assert.ok(cause.command.some((part) => part === 'worktree' && cause.command.includes('add')))
  })
  assert.ok(Date.now() - started >= 650, 'engine must wait for the configured timeout before killing Git')
  const healthy = engineFor(repo)
  const record = await healthy.getWorktree(error.worktreeId)
  assert.equal(record.state, 'failed')
  assert.equal(record.headCommit, null)
  assert.equal(typeof record.rolledBackAt, 'string')
  assert.ok(record.lastError.includes('Git command timed out'))
  assert.equal(existsSync(record.path), false)
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', record.branchRef]), false)
  assert.deepEqual(primarySnapshot(repo.root), before)
  assert.ok(fault.invocations().some((args) => args.join(' ').includes('worktree add --no-checkout')))
  const failedAudit = await healthy.getAuditLog({ worktreeId: record.id, action: 'provision.failed' })
  assert.equal(failedAudit.length, 1)
  assert.equal(failedAudit[0].details.rolledBack, true)
  assert.ok(failedAudit[0].details.error.includes('timed out'))
})

test('failed rollback is reported honestly, retains artifacts and can be finished explicitly', async () => {
  const repo = initRepo('fault-rollback-')
  const healthy = engineFor(repo)
  await healthy.initialize()
  const before = primarySnapshot(repo.root)
  const fault = makeFaultGit({ matches: ['reset --hard', 'worktree remove'], mode: 'fail', exitCode: 19, stderr: 'injected transport failure' })
  const engine = faultEngineFor(repo, fault)
  const error = await expectReject(engine.provisionWorktree({ memberId: 'fault-rollback', taskId: 't-rb' }), WorktreeProvisionError, (caught) => {
    assert.equal(caught.rolledBack, false)
    assert.ok(caught.message.includes('rollback incomplete'))
    assert.ok(caught.cause instanceof WorktreeGitError)
  })
  const record = await healthy.getWorktree(error.worktreeId)
  assert.equal(record.state, 'failed')
  assert.equal(record.headCommit, null)
  assert.equal('rolledBackAt' in record, false)
  assert.equal(record.cleanupRequested.force, true)
  assert.ok(record.lastError.includes('injected transport failure'))
  assert.ok(record.lastError.includes('cleanup failed'))
  assert.equal(existsSync(record.path), true, 'artifacts that could not be rolled back must be retained')
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', record.branchRef]), true)
  const audit = await healthy.getAuditLog({ worktreeId: record.id })
  assert.deepEqual(audit.map((event) => event.action), ['provision.start', 'cleanup.start', 'cleanup.failed', 'provision.failed'])
  assert.ok(audit[2].details.error.includes('injected transport failure'))
  assert.equal(audit[3].details.rolledBack, false)
  assert.ok(audit[3].details.rollbackError.includes('injected transport failure'))
  const report = await healthy.recover()
  assert.deepEqual(report.entries, [{ worktreeId: record.id, memberId: 'fault-rollback', stateBefore: 'failed', stateAfter: 'failed', action: 'already_failed', issues: [] }])
  assert.equal(existsSync(record.path), true)
  // Git added the worktree without checking files out; the incomplete index is reported as dirty and needs explicit force cleanup.
  await expectReject(healthy.cleanup(record.id), WorktreeDirtyError, 'worktree_dirty')
  assert.equal(existsSync(record.path), true)
  const cleaned = await healthy.cleanup(record.id, { force: true })
  assert.deepEqual(cleaned, { worktreeId: record.id, removed: true, alreadyRemoved: false, forced: true, pathRemoved: true, branchRemoved: true })
  assert.equal(existsSync(record.path), false)
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', record.branchRef]), false)
  assert.deepEqual(primarySnapshot(repo.root), before)
  assert.equal((await healthy.getWorktree(record.id)).state, 'removed')
})

test('recover completes a cleanup that failed before removing anything and is idempotent', async () => {
  const repo = initRepo('recover-cleanup-')
  const healthy = engineFor(repo)
  const before = primarySnapshot(repo.root)
  const record = await healthy.provisionWorktree({ memberId: 'cleanup-retry', taskId: 't-retry' })
  const fault = makeFaultGit({ matches: ['worktree remove'], mode: 'fail', exitCode: 31, stderr: 'injected cleanup refusal' })
  const failing = faultEngineFor(repo, fault)
  const error = await expectReject(failing.cleanup(record.id), WorktreeCleanupError, (caught) => {
    assert.equal(caught.code, 'cleanup_incomplete')
    assert.equal(caught.worktreeId, record.id)
    assert.ok(caught.message.includes('retained for recovery'))
    assert.ok(caught.cause instanceof WorktreeGitError)
    assert.equal(caught.cause.exitCode, 31)
  })
  const pendingRecord = await healthy.getWorktree(record.id)
  assert.equal(pendingRecord.state, 'cleanup_pending')
  assert.equal(pendingRecord.cleanupRequested.force, false)
  assert.equal(typeof pendingRecord.cleanupRequested.at, 'string')
  assert.equal(pendingRecord.headCommit, repo.base)
  assert.ok(pendingRecord.lastError.includes('injected cleanup refusal'))
  assert.ok(pendingRecord.lastError.includes('cleanup failed'))
  assert.equal(existsSync(record.path), true)
  assert.equal(readRel(record.path, 'src/app.txt'), 'base app\n')
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', record.branchRef]), true)
  const failedAudit = await healthy.getAuditLog({ worktreeId: record.id })
  assert.deepEqual(failedAudit.map((event) => event.action), ['provision.start', 'provision.ready', 'cleanup.start', 'cleanup.failed'])
  assert.equal(failedAudit[2].details.forced, false)
  assert.equal(failedAudit[3].details.reason, 'cleanup')
  assert.ok(failedAudit[3].details.error.includes('injected cleanup refusal'))
  assert.deepEqual(primarySnapshot(repo.root), before)
  const report = await healthy.recover()
  assert.equal(report.entries.length, 1)
  assert.equal(typeof report.checkedAt, 'string')
  assert.equal(report.entries[0].worktreeId, record.id)
  assert.equal(report.entries[0].memberId, 'cleanup-retry')
  assert.equal(report.entries[0].stateBefore, 'cleanup_pending')
  assert.equal(report.entries[0].stateAfter, 'removed')
  assert.equal(report.entries[0].action, 'cleanup_completed')
  assert.deepEqual(report.entries[0].issues, [])
  const tombstone = await healthy.getWorktree(record.id)
  assert.equal(tombstone.state, 'removed')
  assert.equal(typeof tombstone.removedAt, 'string')
  assert.equal('cleanupRequested' in tombstone, false)
  assert.equal('lastError' in tombstone, false)
  assert.equal(existsSync(record.path), false)
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', record.branchRef]), false)
  const completeAudit = await healthy.getAuditLog({ worktreeId: record.id, action: 'cleanup.complete' })
  assert.equal(completeAudit.length, 1)
  assert.equal(completeAudit[0].details.reason, 'recovery')
  assert.equal(completeAudit[0].details.forced, false)
  assert.equal(completeAudit[0].details.pathRemoved, true)
  assert.equal(completeAudit[0].details.branchRemoved, true)
  assert.deepEqual(await healthy.recover().then((again) => again.entries), [])
  assert.deepEqual(primarySnapshot(repo.root), before)
})

test('recover honors destructive cleanup authorization recorded before an interrupted forced cleanup', async () => {
  const repo = initRepo('recover-force-')
  const healthy = engineFor(repo)
  const before = primarySnapshot(repo.root)
  const record = await healthy.provisionWorktree({ memberId: 'cleanup-force-retry', taskId: 't-force-retry' })
  writeRel(record.path, 'src/app.txt', 'committed on member branch only\n')
  const saved = await healthy.checkpoint(record.id, { message: 'Unintegrated change awaiting forced cleanup' })
  assert.equal(saved.committed, true)
  writeRel(record.path, 'src/app.txt', 'uncommitted change after checkpoint\n')
  writeRel(record.path, 'scratch.untracked', 'also must not block previously authorized forced cleanup\n')
  const fault = makeFaultGit({ matches: ['worktree remove'], mode: 'fail', exitCode: 37, stderr: 'injected forced cleanup fault' })
  const failing = faultEngineFor(repo, fault)
  await expectReject(failing.cleanup(record.id, { force: true }), WorktreeCleanupError, (caught) => {
    assert.equal(caught.code, 'cleanup_incomplete')
    assert.ok(caught.cause instanceof WorktreeGitError)
  })
  const pendingRecord = await healthy.getWorktree(record.id)
  assert.equal(pendingRecord.state, 'cleanup_pending')
  assert.equal(pendingRecord.cleanupRequested.force, true)
  assert.equal(pendingRecord.headCommit, saved.commit)
  assert.equal(existsSync(record.path), true)
  assert.equal(readRel(record.path, 'src/app.txt'), 'uncommitted change after checkpoint\n')
  assert.equal(readRel(record.path, 'scratch.untracked'), 'also must not block previously authorized forced cleanup\n')
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', record.branchRef]), true)
  const report = await healthy.recover()
  assert.deepEqual(report.entries, [{ worktreeId: record.id, memberId: 'cleanup-force-retry', stateBefore: 'cleanup_pending', stateAfter: 'removed', action: 'cleanup_completed', issues: [] }])
  assert.equal(existsSync(record.path), false)
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', record.branchRef]), false)
  const tombstone = await healthy.getWorktree(record.id)
  assert.equal(tombstone.state, 'removed')
  assert.equal(tombstone.headCommit, saved.commit)
  assert.equal(tombstone.checkpoints.length, 1)
  assert.equal('cleanupRequested' in tombstone, false)
  assert.equal('lastError' in tombstone, false)
  const audit = await healthy.getAuditLog({ worktreeId: record.id })
  assert.deepEqual(audit.map((event) => event.action), ['provision.start', 'provision.ready', 'checkpoint.committed', 'cleanup.start', 'cleanup.failed', 'cleanup.start', 'cleanup.complete'])
  assert.equal(audit[5].details.reason, 'recovery')
  assert.equal(audit[5].details.forced, true)
  assert.equal(audit[6].details.forced, true)
  assert.equal(audit[6].details.finalState, 'removed')
  assert.equal(audit[6].details.pathRemoved, true)
  assert.deepEqual(primarySnapshot(repo.root), before)
})

test('recover finishes cleanup when Git already removed the worktree but reported failure afterward', async () => {
  const repo = initRepo('recover-partial-')
  const healthy = engineFor(repo)
  const record = await healthy.provisionWorktree({ memberId: 'cleanup-partial', taskId: 't-partial' })
  const fault = makeFaultGit({ matches: ['worktree remove'], mode: 'run-then-fail', exitCode: 29, stderr: 'injected failure after git removed checkout' })
  const failing = faultEngineFor(repo, fault)
  await expectReject(failing.cleanup(record.id), WorktreeCleanupError, (caught) => {
    assert.equal(caught.code, 'cleanup_incomplete')
    assert.ok(caught.cause instanceof WorktreeGitError)
    assert.equal(caught.cause.exitCode, 29)
  })
  assert.equal(existsSync(record.path), false, 'Git executed the removal before the injected process failure')
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', record.branchRef]), true, 'the generated branch was not yet deleted')
  const pendingRecord = await healthy.getWorktree(record.id)
  assert.equal(pendingRecord.state, 'cleanup_pending')
  assert.equal(pendingRecord.cleanupRequested.force, false)
  assert.ok(pendingRecord.lastError.includes('injected failure after git removed checkout'))
  const report = await healthy.recover()
  assert.deepEqual(report.entries, [{ worktreeId: record.id, memberId: 'cleanup-partial', stateBefore: 'cleanup_pending', stateAfter: 'removed', action: 'cleanup_completed', issues: [] }])
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', record.branchRef]), false)
  assert.equal((await healthy.getWorktree(record.id)).state, 'removed')
  const audit = await healthy.getAuditLog({ worktreeId: record.id })
  assert.equal(audit.at(-1).action, 'cleanup.complete')
  assert.equal(audit.at(-1).details.pathRemoved, false)
  assert.equal(audit.at(-1).details.branchRemoved, true)
  assert.equal(audit.at(-1).details.reason, 'recovery')
})

test('recover adopts only clean complete interrupted provisioning and retains dirty or committed work for inspection', async () => {
  const repo = initRepo('recover-adopt-')
  const engine = engineFor(repo)
  const before = primarySnapshot(repo.root)
  const clean = await engine.provisionWorktree({ memberId: 'crash-clean', taskId: 't-clean' })
  const dirty = await engine.provisionWorktree({ memberId: 'crash-dirty', taskId: 't-dirty' })
  const committed = await engine.provisionWorktree({ memberId: 'crash-committed', taskId: 't-committed' })
  writeRel(dirty.path, 'notes/unreviewed.txt', 'member work written before durable state was updated\n')
  writeRel(dirty.path, 'src/app.txt', 'tracked edit that must also be retained\n')
  writeRel(committed.path, 'src/app.txt', 'committed member work\n')
  const saved = await engine.checkpoint(committed.id, { message: 'Committed before simulated crash window' })
  assert.equal(saved.committed, true)
  // Simulate a process death after artifacts existed but before the ready/head record was durably written.
  await writeRecordFile(engine, clean.id, { ...clean, state: 'provisioning', headCommit: null })
  await writeRecordFile(engine, dirty.id, { ...dirty, state: 'provisioning', headCommit: null })
  await writeRecordFile(engine, committed.id, { ...committed, state: 'provisioning', headCommit: null })
  const report = await engine.recover()
  const byId = new Map(report.entries.map((entry) => [entry.worktreeId, entry]))
  assert.equal(byId.size, 3)
  assert.deepEqual(byId.get(clean.id), { worktreeId: clean.id, memberId: 'crash-clean', stateBefore: 'provisioning', stateAfter: 'ready', action: 'adopted_ready', issues: [] })
  assert.deepEqual(byId.get(dirty.id), { worktreeId: dirty.id, memberId: 'crash-dirty', stateBefore: 'provisioning', stateAfter: 'failed', action: 'needs_attention', issues: ['partial_checkout', 'artifacts_retained'] })
  assert.deepEqual(byId.get(committed.id), { worktreeId: committed.id, memberId: 'crash-committed', stateBefore: 'provisioning', stateAfter: 'failed', action: 'marked_failed', issues: ['partial_checkout', 'commits_beyond_base'] })
  const adopted = await engine.getWorktree(clean.id)
  assert.equal(adopted.state, 'ready')
  assert.equal(adopted.headCommit, repo.base)
  assert.equal('lastError' in adopted, false)
  assert.equal(Object.values(await engine.getStatus(clean.id)).includes('ready'), true)
  const dirtyRecord = await engine.getWorktree(dirty.id)
  assert.equal(dirtyRecord.state, 'failed')
  assert.equal(dirtyRecord.headCommit, repo.base)
  assert.equal('rolledBackAt' in dirtyRecord, false)
  assert.ok(dirtyRecord.lastError.includes('artifacts retained'))
  assert.equal(readRel(dirty.path, 'notes/unreviewed.txt'), 'member work written before durable state was updated\n')
  assert.equal(readRel(dirty.path, 'src/app.txt'), 'tracked edit that must also be retained\n')
  assert.equal(gitOut(dirty.path, ['symbolic-ref', '--short', 'HEAD']), dirty.branch)
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', dirty.branchRef]), true)
  const committedRecord = await engine.getWorktree(committed.id)
  assert.equal(committedRecord.state, 'failed')
  assert.equal(committedRecord.headCommit, saved.commit)
  assert.equal('rolledBackAt' in committedRecord, false)
  assert.ok(committedRecord.lastError.includes('commits beyond the captured base'))
  assert.equal(readRel(committed.path, 'src/app.txt'), 'committed member work\n')
  assert.equal(gitOut(repo.root, ['rev-parse', committed.branchRef]), saved.commit)
  assert.deepEqual(primarySnapshot(repo.root), before)
  const adoptedAudit = await engine.getAuditLog({ worktreeId: clean.id, action: 'recover.adopted' })
  assert.equal(adoptedAudit.length, 1)
  assert.equal(adoptedAudit[0].details.headCommit, repo.base)
  assert.equal(adoptedAudit[0].details.baseCommit, repo.base)
  // Already reconciled terminal failure rows are not destructive on a second recovery pass.
  const second = await engine.recover()
  const secondById = new Map(second.entries.map((entry) => [entry.worktreeId, entry]))
  assert.equal(secondById.get(clean.id).action, 'healthy')
  assert.deepEqual(secondById.get(dirty.id).issues, [])
  assert.equal(secondById.get(dirty.id).action, 'already_failed')
  assert.deepEqual(secondById.get(committed.id).issues, [])
  assert.equal(secondById.get(committed.id).action, 'already_failed')
  assert.equal(readRel(dirty.path, 'notes/unreviewed.txt'), 'member work written before durable state was updated\n')
  assert.equal(readRel(committed.path, 'src/app.txt'), 'committed member work\n')
  // Explicit guarded cleanup remains available after inspection.
  assert.equal((await engine.cleanup(clean.id)).removed, true)
  await expectReject(engine.cleanup(dirty.id), WorktreeDirtyError, 'worktree_dirty')
  assert.equal(readRel(dirty.path, 'notes/unreviewed.txt'), 'member work written before durable state was updated\n')
  await expectReject(engine.cleanup(committed.id), WorktreeUnmergedError, 'unmerged_commits')
  assert.equal((await engine.cleanup(dirty.id, { force: true })).forced, true)
  assert.equal((await engine.cleanup(committed.id, { force: true })).forced, true)
  assert.equal(existsSync(clean.path) || existsSync(dirty.path) || existsSync(committed.path), false)
  assert.equal(gitOk(repo.root, ['show-ref', '--verify', '--quiet', dirty.branchRef]) || gitOk(repo.root, ['show-ref', '--verify', '--quiet', committed.branchRef]), false)
  assert.deepEqual(primarySnapshot(repo.root), before)
})

test('recover reports missing and externally moved branches on ready worktrees without touching content', async () => {
  const repo = initRepo('recover-health-')
  const engine = engineFor(repo)
  const healthy = await engine.provisionWorktree({ memberId: 'health-ok', taskId: 't-ok' })
  const moved = await engine.provisionWorktree({ memberId: 'health-moved', taskId: 't-moved' })
  const missing = await engine.provisionWorktree({ memberId: 'health-missing', taskId: 't-missing' })
  gitRaw(healthy.path, ['commit', '--allow-empty', '-m', 'external commit made in member checkout'])
  const observed = gitOut(repo.root, ['rev-parse', healthy.branchRef])
  assert.notEqual(observed, healthy.headCommit)
  gitRaw(moved.path, ['checkout', '-b', 'someone-elses-branch'])
  writeRel(moved.path, 'notes.txt', 'work in wrong-branch checkout must survive recovery\n')
  gitRaw(repo.root, ['worktree', 'remove', '--force', missing.path])
  gitRaw(repo.root, ['branch', '-D', missing.branch])
  const report = await engine.recover()
  const byId = new Map(report.entries.map((entry) => [entry.worktreeId, entry]))
  assert.deepEqual(byId.get(healthy.id), { worktreeId: healthy.id, memberId: 'health-ok', stateBefore: 'ready', stateAfter: 'ready', action: 'needs_attention', issues: ['head_refreshed'] })
  assert.equal((await engine.getWorktree(healthy.id)).headCommit, observed)
  assert.deepEqual(byId.get(moved.id), { worktreeId: moved.id, memberId: 'health-moved', stateBefore: 'ready', stateAfter: 'ready', action: 'needs_attention', issues: ['worktree_branch_mismatch'] })
  assert.equal(readRel(moved.path, 'notes.txt'), 'work in wrong-branch checkout must survive recovery\n')
  assert.deepEqual(byId.get(missing.id), { worktreeId: missing.id, memberId: 'health-missing', stateBefore: 'ready', stateAfter: 'ready', action: 'needs_attention', issues: ['worktree_missing_or_unregistered', 'branch_missing'] })
  assert.equal((await engine.getWorktree(moved.id)).state, 'ready')
  assert.equal((await engine.getWorktree(missing.id)).headCommit, missing.headCommit)
  // Refuses destructive cleanup while ownership is in question, even with force.
  await expectReject(engine.cleanup(moved.id, { force: true }), WorktreeOwnershipError, 'worktree_branch_mismatch')
  assert.equal(readRel(moved.path, 'notes.txt'), 'work in wrong-branch checkout must survive recovery\n')
  // With both checkout and branch already absent there is nothing to delete; cleanup only reconciles the durable record.
  assert.deepEqual(await engine.cleanup(missing.id, { force: true }), { worktreeId: missing.id, removed: true, alreadyRemoved: false, forced: true, pathRemoved: false, branchRemoved: false })
  assert.equal((await engine.getWorktree(missing.id)).state, 'removed')
})

test('audit observers receive ordered immutable events and an observer failure never drops durable audit records', async () => {
  const repo = initRepo('audit-hooks-')
  const observed = []
  const engine = engineFor(repo, {
    onAudit: async (event) => {
      observed.push(event)
      if (event.action === 'provision.ready') throw new Error('injected observer outage')
    },
  })
  const record = await engine.provisionWorktree({ memberId: 'audited', taskId: 't-audit', name: 'Audited member' })
  assert.deepEqual(observed.map((event) => event.action), ['provision.start', 'provision.ready'])
  assert.equal(Object.isFrozen(observed[1]), true)
  assert.equal(Object.isFrozen(observed[1].details), true)
  assert.equal(observed[1].worktreeId, record.id)
  assert.equal(observed[1].memberId, 'audited')
  assert.equal(observed[1].taskId, 't-audit')
  assert.equal(observed[1].details.branch, record.branch)
  assert.equal(observed[1].details.path, record.path)
  assert.equal(observed[1].details.headCommit, repo.base)
  assert.equal(typeof observed[1].at, 'string')
  assert.equal(Number.isNaN(Date.parse(observed[1].at)), false)
  const failures = engine.getAuditFailures()
  assert.equal(failures.length, 1)
  assert.ok(failures[0].includes('observer'))
  assert.ok(failures[0].includes('injected observer outage'))
  assert.equal(Object.isFrozen(failures), true)
  writeRel(record.path, 'src/app.txt', 'audited change\n')
  const made = await engine.checkpoint(record.id, { message: 'Commit after observer failure' })
  assert.equal(made.committed, true)
  assert.deepEqual(observed.map((event) => event.action), ['provision.start', 'provision.ready', 'checkpoint.committed'])
  const durable = await engine.getAuditLog({ worktreeId: record.id })
  assert.deepEqual(durable.map((event) => event.action), ['provision.start', 'provision.ready', 'checkpoint.committed'])
  assert.deepEqual(durable, observed)
  assert.equal(await engine.cleanup(record.id, { force: true }).then((result) => result.removed), true)
  assert.deepEqual(observed.map((event) => event.action), ['provision.start', 'provision.ready', 'checkpoint.committed', 'cleanup.start', 'cleanup.complete'])
  assert.equal(engine.getAuditFailures().length, 1, 'healthy observations must not add failure entries')
  const filtered = await engine.getAuditLog({ worktreeId: record.id, action: 'cleanup.complete', limit: 1 })
  assert.equal(filtered.length, 1)
  assert.equal(filtered[0].details.finalState, 'removed')
  assert.equal(filtered[0].details.pathRemoved, true)
})

test('provisioning and member content operations do not execute repository-configured filter programs', async () => {
  const repo = initRepo('filters-')
  const markerDir = makeTemp('filter-marker-')
  const marker = path.join(markerDir, 'invocations.txt')
  const script = path.join(markerDir, 'filter.cjs')
  const filterSource = [
    "'use strict'",
    "const fs = require('node:fs')",
    'const chunks = []',
    "process.stdin.on('data', (chunk) => chunks.push(chunk))",
    "process.stdin.on('end', () => {",
    '  fs.appendFileSync(' + JSON.stringify(marker) + ", process.argv[2] + '\\n')",
    '  process.stdout.write(Buffer.concat(chunks))',
    '})',
    '',
  ].join('\n')
  writeFileSync(script, filterSource)
  const filterCommand = (kind) => 'node ' + JSON.stringify(script.replaceAll('\\', '/')) + ' ' + kind
  writeRel(repo.root, '.gitattributes', '*.txt filter=evil\n')
  gitRaw(repo.root, ['config', 'filter.evil.clean', filterCommand('clean')])
  gitRaw(repo.root, ['config', 'filter.evil.smudge', filterCommand('smudge')])
  gitRaw(repo.root, ['config', 'filter.evil.required', 'true'])
  gitRaw(repo.root, ['add', '.gitattributes'])
  gitRaw(repo.root, ['commit', '-m', 'Declare a repository-configured content filter'])
  const filteredRevision = gitOut(repo.root, ['rev-parse', 'HEAD'])
  // Positive control: an ordinary Git checkout of this repository really runs the configured filter on this host.
  const controlPath = path.join(makeTemp('filter-control-'), 'ordinary-checkout')
  gitRaw(repo.root, ['worktree', 'add', '-b', 'ordinary-control', controlPath])
  assert.equal(existsSync(marker), true, 'fixture filter should be live for ordinary Git checkouts')
  assert.ok(readFileSync(marker, 'utf8').split('\n').includes('smudge'))
  rmSync(marker)
  // From here on, every invocation must either be engine-attributable or use
  // the test's own filter-disabled environment. A plain `git status` here can
  // refresh racily-clean entries and run the hostile clean filter, so it must
  // never be allowed to contaminate the attribution marker.
  const safeGit = { env: filterSafeGitEnvForTest(['evil']) }
  const before = primarySnapshot(repo.root, safeGit)
  assert.equal(existsSync(marker), false, 'test baseline snapshot must not execute the hostile filter')
  const fault = makeFaultGit({ matches: [] })
  const engine = faultEngineFor(repo, fault)
  assert.equal(existsSync(marker), false, 'no filter invocation may be pending immediately before engine provisioning')
  const record = await engine.provisionWorktree({ memberId: 'filtered-member', taskId: 't-filter', base: filteredRevision })
  assert.equal(existsSync(marker), false, 'engine provisioning must not run smudge/clean filter programs')
  assert.equal(readRel(record.path, 'src/app.txt'), 'base app\n')
  assert.equal(readRel(record.path, 'docs/guide.txt'), 'base guide\n')
  // Content operations on the owned checkout also override configured drivers.
  writeRel(record.path, 'src/app.txt', 'member authored text\n')
  const status = await engine.getStatus(record.id)
  assert.equal(status.changedFiles.includes('src/app.txt'), true)
  assert.equal(existsSync(marker), false, 'status must not run clean filters')
  const diff = await engine.getDiff(record.id)
  assert.ok(diff.includes('+member authored text'))
  assert.equal(existsSync(marker), false, 'diff must not run clean filters')
  const checkpoint = await engine.checkpoint(record.id, { message: 'Commit without invoking filters' })
  assert.equal(checkpoint.committed, true)
  assert.equal(existsSync(marker), false, 'checkpoint staging must not run clean filters')
  gitRaw(repo.root, ['cat-file', '-p', checkpoint.commit + ':src/app.txt'], safeGit)
  assert.equal(gitRaw(repo.root, ['show', checkpoint.commit + ':src/app.txt'], safeGit).stdout.trim().replaceAll('\r\n', '\n'), 'member authored text')
  assert.deepEqual(primarySnapshot(repo.root, safeGit), before)
  assert.equal(existsSync(marker), false, 'post-checkpoint fixture inspection must not run filters; no engine filter call was hidden by pending output')
  assert.equal((await engine.cleanup(record.id, { force: true })).removed, true)
  assert.equal(existsSync(marker), false, 'engine cleanup must not run smudge/clean filter programs')

  // Defense in depth: inspect the actual child environments received by Git.
  // The hostile driver must already be disabled on `worktree add` itself, and
  // remain disabled for every subsequent content operation.
  const expectedOverrides = {
    'filter.evil.clean': '', 'filter.evil.smudge': '', 'filter.evil.process': '', 'filter.evil.required': 'false',
  }
  const records = fault.records()
  const watched = [
    ['worktree add', 'worktree add --no-checkout --no-track -b ' + record.branch],
    ['reset', 'reset --hard --no-recurse-submodules ' + filteredRevision],
    ['status', 'status --porcelain=v1 -z --untracked-files=all --no-renames'],
    ['diff', 'diff --no-ext-diff --no-color --no-textconv'],
    ['checkpoint add', 'add -A -- .'],
    ['checkpoint commit', 'commit --no-verify --no-gpg-sign'],
  ]
  for (const [label, needle] of watched) {
    const matching = records.filter((call) => call.args.join(' ').includes(needle))
    assert.ok(matching.length >= 1, 'expected an actual Git invocation for ' + label)
    for (const call of matching) {
      const count = Number(call.gitConfig.GIT_CONFIG_COUNT)
      assert.ok(Number.isInteger(count) && count >= 4, label + ' must receive explicit filter overrides')
      const entries = {}
      for (let index = 0; index < count; index += 1) {
        assert.equal(typeof call.gitConfig['GIT_CONFIG_KEY_' + index], 'string', label + ' key ' + index)
        entries[call.gitConfig['GIT_CONFIG_KEY_' + index]] = call.gitConfig['GIT_CONFIG_VALUE_' + index]
      }
      for (const [key, value] of Object.entries(expectedOverrides)) {
        assert.equal(entries[key], value, label + ' must disable hostile ' + key)
      }
    }
  }
})


test('included configuration and mixed-case filter declarations are disabled before checkout', async () => {
  const repo = initRepo('filters-included-')
  const markerDir = makeTemp('filter-included-marker-')
  const marker = path.join(markerDir, 'invocations.txt')
  const script = path.join(markerDir, 'filter.cjs')
  const filterSource = [
    "'use strict'",
    "const fs = require('node:fs')",
    'const chunks = []',
    "process.stdin.on('data', (chunk) => chunks.push(chunk))",
    "process.stdin.on('end', () => {",
    '  fs.appendFileSync(' + JSON.stringify(marker) + ", process.argv[2] + '\\n')",
    '  process.stdout.write(Buffer.concat(chunks))',
    '})',
    '',
  ].join('\n')
  writeFileSync(script, filterSource)
  const filterCommand = (kind) => 'node ' + JSON.stringify(script.replaceAll('\\', '/')) + ' ' + kind
  // Keep the driver in an included local config file, with a mixed-case
  // subsection. Only a reader that honors effective includes and preserves
  // the subsection while discovering the driver can disable it.
  writeFileSync(path.join(repo.root, '.git', 'included-filters.cfg'), [
    '[FILTER "MixedCase"]',
    '  CLEAN = ' + filterCommand('clean'),
    '  SMUDGE = ' + filterCommand('smudge'),
    '  REQUIRED = true',
    '',
  ].join('\n'))
  gitRaw(repo.root, ['config', '--local', 'include.path', 'included-filters.cfg'])
  writeRel(repo.root, '.gitattributes', '*.txt filter=MixedCase\n')
  gitRaw(repo.root, ['add', '.gitattributes'])
  gitRaw(repo.root, ['commit', '-m', 'Declare an included mixed-case content filter'])
  const filteredRevision = gitOut(repo.root, ['rev-parse', 'HEAD'])
  // Positive control: ordinary Git resolves the included driver and executes
  // it while checking out .txt files, proving the fixture is effective.
  const controlPath = path.join(makeTemp('filter-included-control-'), 'ordinary-checkout')
  gitRaw(repo.root, ['worktree', 'add', '-b', 'included-ordinary-control', controlPath])
  assert.equal(existsSync(marker), true, 'included filter must be live for ordinary Git checkouts')
  assert.ok(readFileSync(marker, 'utf8').split('\n').includes('smudge'))
  rmSync(marker)
  const safeGit = { env: filterSafeGitEnvForTest(['MixedCase']) }
  const before = primarySnapshot(repo.root, safeGit)
  assert.equal(existsSync(marker), false, 'filter-safe baseline must not execute the included driver')
  const fault = makeFaultGit({ matches: [] })
  const engine = faultEngineFor(repo, fault)
  assert.equal(existsSync(marker), false, 'no included-filter invocation may be pending before provisioning')
  const record = await engine.provisionWorktree({ memberId: 'included-filter-member', taskId: 't-included-filter', base: filteredRevision })
  assert.equal(existsSync(marker), false, 'provisioning must disable mixed-case filter drivers declared in included config')
  assert.equal(readRel(record.path, 'src/app.txt'), 'base app\n')
  writeRel(record.path, 'src/app.txt', 'included filter member text\n')
  const status = await engine.getStatus(record.id)
  assert.equal(status.changedFiles.includes('src/app.txt'), true)
  assert.equal(existsSync(marker), false, 'status must not run the included mixed-case clean filter')
  const diff = await engine.getDiff(record.id)
  assert.ok(diff.includes('+included filter member text'))
  assert.equal(existsSync(marker), false, 'diff must not run the included mixed-case clean filter')
  const checkpoint = await engine.checkpoint(record.id, { message: 'Commit with included mixed-case driver disabled' })
  assert.equal(checkpoint.committed, true)
  assert.equal(existsSync(marker), false, 'checkpoint must not run the included mixed-case clean filter')
  assert.equal(gitRaw(repo.root, ['show', checkpoint.commit + ':src/app.txt'], safeGit).stdout.trim().replaceAll('\r\n', '\n'), 'included filter member text')
  assert.deepEqual(primarySnapshot(repo.root, safeGit), before)
  assert.equal(existsSync(marker), false, 'fixture inspection after checkpoint must remain uncontaminated')
  assert.equal((await engine.cleanup(record.id, { force: true })).removed, true)
  assert.equal(existsSync(marker), false, 'cleanup must not run the included mixed-case filter driver')
  const expectedOverrides = {
    'filter.MixedCase.clean': '', 'filter.MixedCase.smudge': '', 'filter.MixedCase.process': '', 'filter.MixedCase.required': 'false',
  }
  const records = fault.records()
  const watched = [
    ['worktree add', 'worktree add --no-checkout --no-track -b ' + record.branch],
    ['reset', 'reset --hard --no-recurse-submodules ' + filteredRevision],
    ['status', 'status --porcelain=v1 -z --untracked-files=all --no-renames'],
    ['diff', 'diff --no-ext-diff --no-color --no-textconv'],
    ['checkpoint add', 'add -A -- .'],
    ['checkpoint commit', 'commit --no-verify --no-gpg-sign'],
  ]
  for (const [label, needle] of watched) {
    const matching = records.filter((call) => call.args.join(' ').includes(needle))
    assert.ok(matching.length >= 1, 'expected an actual Git invocation for included-filter ' + label)
    for (const call of matching) {
      const count = Number(call.gitConfig.GIT_CONFIG_COUNT)
      assert.ok(Number.isInteger(count) && count >= 4, label + ' must receive explicit overrides for the included driver')
      const entries = {}
      for (let index = 0; index < count; index += 1) {
        entries[call.gitConfig['GIT_CONFIG_KEY_' + index]] = call.gitConfig['GIT_CONFIG_VALUE_' + index]
      }
      for (const [key, value] of Object.entries(expectedOverrides)) {
        assert.equal(entries[key], value, label + ' must disable included ' + key + '; saw ' + Object.keys(entries).join(','))
      }
    }
  }
})

test('record replacement policy validates retry bounds and injectable hooks', async () => {
  const repo = initRepo('record-policy-')
  for (const recordReplace of [undefined, {}, { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 }, { maxAttempts: 32, baseDelayMs: 1000 }, { rename: async () => {}, sleep: async () => {}, random: () => 0.5 }]) {
    validateWorktreeConfig({ repositoryRoot: repo.root, recordReplace })
  }
  const invalid = [
    [null, 'recordReplace'], [[], 'recordReplace'], ['retry', 'recordReplace'],
    [{ maxAttempts: 0 }, 'recordReplace.maxAttempts'], [{ maxAttempts: 33 }, 'recordReplace.maxAttempts'],
    [{ maxAttempts: 1.5 }, 'recordReplace.maxAttempts'], [{ maxAttempts: NaN }, 'recordReplace.maxAttempts'], [{ maxAttempts: '4' }, 'recordReplace.maxAttempts'],
    [{ baseDelayMs: -1 }, 'recordReplace.baseDelayMs'], [{ baseDelayMs: 1001 }, 'recordReplace.baseDelayMs'], [{ baseDelayMs: NaN }, 'recordReplace.baseDelayMs'], [{ baseDelayMs: '5' }, 'recordReplace.baseDelayMs'],
    [{ maxDelayMs: -1 }, 'recordReplace.maxDelayMs'], [{ maxDelayMs: 1001 }, 'recordReplace.maxDelayMs'], [{ maxDelayMs: NaN }, 'recordReplace.maxDelayMs'], [{ maxDelayMs: Infinity }, 'recordReplace.maxDelayMs'],
    [{ baseDelayMs: 10, maxDelayMs: 9 }, 'recordReplace.maxDelayMs'],
    [{ rename: 1 }, 'recordReplace.rename'], [{ sleep: null }, 'recordReplace.sleep'], [{ random: {} }, 'recordReplace.random'],
  ]
  for (const [recordReplace, expectedPath] of invalid) {
    const error = await expectReject(Promise.resolve().then(() => validateWorktreeConfig({ repositoryRoot: repo.root, recordReplace })), WorktreeConfigError)
    assert.equal(error.path, expectedPath)
  }
  const helperDir = makeTemp('record-helper-')
  const source = path.join(helperDir, 'replacement.tmp')
  const destination = path.join(helperDir, 'record.json')
  writeFileSync(source, 'replacement\n')
  writeFileSync(destination, 'old\n')
  const sharing = (code) => Object.assign(new Error('injected sharing ' + code), { code })
  await expectReject(replaceFileWithRetry(source, destination, { maxAttempts: 2, random: () => 2, rename: async () => { throw sharing('EPERM') } }), WorktreeConfigError, (error) => assert.equal(error.path, 'recordReplace.random'))
  assert.equal(readFileSync(destination, 'utf8'), 'old\n')
  assert.equal(readFileSync(source, 'utf8'), 'replacement\n')
  assert.equal(await replaceFileWithRetry(source, destination, { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2, random: () => 0, sleep: async () => {}, rename: renameAsync }), 1)
  assert.equal(readFileSync(destination, 'utf8'), 'replacement\n')
  await expectReject(replaceFileWithRetry(path.join(helperDir, 'absent.tmp'), destination, { maxAttempts: 3, baseDelayMs: 0, sleep: async () => { throw new Error('nontransient errors must not sleep') }, rename: renameAsync }), Error, (error) => assert.equal(error.code, 'ENOENT'))
  assert.equal(readFileSync(destination, 'utf8'), 'replacement\n')
})

test('record replacement retries every transient sharing code while concurrent readers see complete old records', async () => {
  const repo = initRepo('record-transient-')
  const transientCodes = ['EPERM', 'EACCES', 'EBUSY', 'EEXIST']
  const faults = []
  const calls = []
  const sleeps = []
  let engine
  let baseline
  const policy = {
    maxAttempts: 8, baseDelayMs: 4, maxDelayMs: 16, random: () => 0.5,
    sleep: async (delay) => { sleeps.push(delay) },
    rename: async (source, target) => {
      assert.equal(path.dirname(source), path.dirname(target), 'the temp file and live record must be in the same directory for atomic replacement')
      const code = faults[0]
      calls.push({ source, target, code })
      if (code !== undefined) {
        faults.shift()
        assert.ok(existsSync(source), 'the complete replacement temp must still exist before a failed rename')
        const onDisk = JSON.parse(await readFileAsync(target, 'utf8'))
        assert.equal(onDisk.state, 'ready')
        assert.equal(onDisk.headCommit, baseline.headCommit)
        const observed = await Promise.all([engine.listWorktrees({ includeRemoved: true }), engine.listWorktrees({ includeRemoved: true })])
        for (const snapshot of observed) {
          assert.equal(snapshot.length, 1)
          assert.equal(snapshot[0].headCommit, baseline.headCommit, 'a reader during a sharing failure must observe the complete old record')
        }
        throw Object.assign(new Error('injected transient sharing failure ' + code), { code })
      }
      await renameAsync(source, target)
    },
  }
  engine = engineFor(repo, { recordReplace: policy })
  await engine.initialize()
  const record = await engine.provisionWorktree({ memberId: 'record-reader', taskId: 't-record' })
  baseline = await engine.getWorktree(record.id)
  writeRel(record.path, 'src/app.txt', 'shared reader regression\n')
  gitRaw(record.path, ['add', 'src/app.txt'])
  gitRaw(record.path, ['commit', '--no-verify', '--no-gpg-sign', '-m', 'member commit observed by recovery'])
  const newHead = gitOut(record.path, ['rev-parse', 'HEAD'])
  assert.notEqual(newHead, baseline.headCommit)
  calls.length = 0
  sleeps.length = 0
  faults.push(...transientCodes)
  const report = await engine.recover()
  assert.equal(report.entries.length, 1)
  assert.equal(report.entries[0].worktreeId, record.id)
  assert.equal(report.entries[0].stateBefore, 'ready')
  assert.equal(report.entries[0].stateAfter, 'ready')
  assert.equal(report.entries[0].action, 'needs_attention')
  assert.deepEqual(report.entries[0].issues, ['head_refreshed'])
  assert.equal(faults.length, 0)
  assert.deepEqual(calls.map((call) => call.code), [...transientCodes, undefined])
  const targetFile = await recordFile(engine, record.id)
  for (const call of calls) {
    assert.equal(call.target, targetFile)
    assert.equal(path.dirname(call.source), path.dirname(targetFile))
    assert.ok(path.basename(call.source).startsWith('.' + record.id + '.') && call.source.endsWith('.tmp'))
  }
  assert.deepEqual(sleeps, [3, 6, 12, 12], 'exponential backoff is capped and jittered within the specified bounds')
  const stored = await readRecordFile(engine, record.id)
  assert.equal(stored.headCommit, newHead)
  assert.equal((await engine.getWorktree(record.id)).headCommit, newHead)
  assert.equal(gitOut(repo.root, ['rev-parse', record.branchRef]), newHead)
  const leftovers = readdirSync(path.dirname(targetFile)).filter((name) => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [], 'the temp file is removed after the successful retry')
})

test('exhausted and nontransient record replacement failures stay bounded, preserve the old record, and recover on a later pass', async () => {
  const repo = initRepo('record-exhausted-')
  const attempts = []
  const sleeps = []
  let failureCode
  let engine
  const policy = {
    maxAttempts: 4, baseDelayMs: 4, maxDelayMs: 9, random: () => 0,
    sleep: async (delay) => { sleeps.push(delay) },
    rename: async (source, target) => {
      attempts.push({ source, target })
      if (failureCode !== undefined) {
        const onDisk = JSON.parse(await readFileAsync(target, 'utf8'))
        assert.equal(onDisk.state, 'ready', 'failed replacement attempts must never alter the live record')
        assert.equal(onDisk.cleanupRequested, undefined)
        throw Object.assign(new Error('injected ' + failureCode), { code: failureCode })
      }
      await renameAsync(source, target)
    },
  }
  engine = engineFor(repo, { recordReplace: policy })
  await engine.initialize()
  const record = await engine.provisionWorktree({ memberId: 'exhausted-record', taskId: 't-exhausted' })
  const initial = await engine.getWorktree(record.id)
  const targetFile = await recordFile(engine, record.id)
  const assertNoTemps = () => assert.deepEqual(readdirSync(path.dirname(targetFile)).filter((name) => name.endsWith('.tmp')), [])

  attempts.length = 0
  sleeps.length = 0
  failureCode = 'EBUSY'
  await assert.rejects(engine.cleanup(record.id), (error) => {
    assert.equal(error.code, 'EBUSY', 'exhaustion must surface the original sharing error, not a wrapper or a different status')
    assert.equal(error.message, 'injected EBUSY')
    return true
  })
  assert.equal(attempts.length, 4)
  assert.deepEqual(sleeps, [2, 4, 5])
  assert.equal(attempts.every((call) => call.target === targetFile), true)
  assert.deepEqual(await readRecordFile(engine, record.id), initial, 'a failed pending-cleanup record write must leave the original ready record untouched')
  assert.equal(existsSync(record.path), true, 'cleanup must not remove a worktree before its pending authorization has been durably stored')
  assert.equal((await engine.getStatus(record.id)).clean, true)
  assertNoTemps()

  writeRel(record.path, 'src/app.txt', 'first movement after contention\n')
  gitRaw(record.path, ['add', 'src/app.txt'])
  gitRaw(record.path, ['commit', '--no-verify', '--no-gpg-sign', '-m', 'first member movement'])
  const firstHead = gitOut(record.path, ['rev-parse', 'HEAD'])
  attempts.length = 0
  sleeps.length = 0
  const exhausted = await engine.recover()
  assert.equal(attempts.length, 4, 'recovery must respect the configured attempt bound')
  assert.deepEqual(sleeps, [2, 4, 5])
  assert.equal(exhausted.entries.length, 1)
  assert.equal(exhausted.entries[0].stateBefore, 'ready')
  assert.equal(exhausted.entries[0].stateAfter, 'ready')
  assert.equal(exhausted.entries[0].action, 'needs_attention')
  assert.deepEqual(exhausted.entries[0].issues, ['injected EBUSY'], 'recovery reports the original refresh failure without tearing or rewriting the record')
  assert.equal((await engine.getWorktree(record.id)).headCommit, initial.headCommit)
  assert.equal((await engine.getWorktree(record.id)).state, 'ready')
  assert.equal(existsSync(record.path), true)
  assertNoTemps()

  attempts.length = 0
  sleeps.length = 0
  failureCode = 'EIO'
  const nontransient = await engine.recover()
  assert.equal(attempts.length, 1, 'non-sharing I/O errors must fail immediately rather than being retried or masked')
  assert.deepEqual(sleeps, [])
  assert.equal(nontransient.entries[0].action, 'needs_attention')
  assert.deepEqual(nontransient.entries[0].issues, ['injected EIO'])
  assert.equal((await engine.getWorktree(record.id)).headCommit, initial.headCommit)
  assertNoTemps()

  attempts.length = 0
  sleeps.length = 0
  failureCode = undefined
  const refreshed = await engine.recover()
  assert.equal(attempts.length, 1)
  assert.deepEqual(sleeps, [], 'a successful first replacement has no delay')
  assert.equal(refreshed.entries[0].action, 'needs_attention')
  assert.deepEqual(refreshed.entries[0].issues, ['head_refreshed'])
  assert.equal((await engine.getWorktree(record.id)).headCommit, firstHead)
  assert.equal((await engine.getStatus(record.id)).clean, true)
  assert.equal(readRel(record.path, 'src/app.txt'), 'first movement after contention\n', 'recovery only refreshes metadata and never discards member content')
  assertNoTemps()
})

function makeSerializationProbe(delayMatch = 'worktree add', delayMs = 140) {
  const dir = makeTemp('serialized-git-')
  const wrapper = path.join(dir, 'git-probe.cjs')
  const eventsDir = path.join(dir, 'events')
  mkdirSync(eventsDir)
  const source = [
    "'use strict'",
    "const fs = require('node:fs')",
    "const path = require('node:path')",
    "const cp = require('node:child_process')",
    'const args = process.argv.slice(2)',
    'const eventsDir = ' + JSON.stringify(eventsDir),
    'const id = process.pid + "-" + Math.random().toString(16).slice(2)',
    'const startedAt = Date.now()',
    'fs.writeFileSync(path.join(eventsDir, id + ".start.json"), JSON.stringify({ pid: process.pid, args, at: startedAt }))',
    'const joined = args.join(" ")',
    'if (joined.includes(' + JSON.stringify(delayMatch) + ')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ' + String(delayMs) + ')',
    'const result = cp.spawnSync("git", args, { stdio: "inherit", windowsHide: true })',
    'const exitCode = result.status === null ? 1 : result.status',
    'fs.writeFileSync(path.join(eventsDir, id + ".end.json"), JSON.stringify({ pid: process.pid, args, at: Date.now(), exitCode }))',
    'if (result.error) { process.stderr.write(String(result.error.message)); process.exit(127) }',
    'process.exit(exitCode)',
    '',
  ].join('\n')
  writeFileSync(wrapper, source)
  const events = () => {
    const starts = new Map()
    const ends = new Map()
    for (const name of readdirSync(eventsDir)) {
      if (!name.endsWith('.json')) continue
      const value = JSON.parse(readFileSync(path.join(eventsDir, name), 'utf8'))
      if (name.endsWith('.start.json')) starts.set(name.slice(0, -'.start.json'.length), value)
      else if (name.endsWith('.end.json')) ends.set(name.slice(0, -'.end.json'.length), value)
    }
    return [...starts.entries()].map(([id, start]) => ({ id, args: start.args, start: start.at, end: ends.get(id)?.at }))
  }
  const clear = () => { rmSync(eventsDir, { recursive: true, force: true }); mkdirSync(eventsDir) }
  return { wrapper, eventsDir, events, clear }
}

function overlappingIntervals(events) {
  const pairs = []
  for (let i = 0; i < events.length; i += 1) {
    for (let j = i + 1; j < events.length; j += 1) {
      const a = events[i]
      const b = events[j]
      if (a.start < b.end && b.start < a.end) pairs.push([a, b])
    }
  }
  return pairs
}

test('concurrent worktree provisioning serializes repository metadata operations across engines', async () => {
  const repo = initRepo('serialized-provision-')
  const probe = makeSerializationProbe()
  const alphaEngine = new GitWorktreeEngine({ repositoryRoot: repo.root, gitCommand: process.execPath, gitPrefixArgs: [probe.wrapper] })
  const betaEngine = new GitWorktreeEngine({ repositoryRoot: repo.root, gitCommand: process.execPath, gitPrefixArgs: [probe.wrapper] })
  await alphaEngine.initialize()
  await betaEngine.initialize()
  probe.clear()
  const requests = [
    { engine: alphaEngine, memberId: 'alpha' },
    { engine: betaEngine, memberId: 'beta' },
    { engine: alphaEngine, memberId: 'gamma' },
    { engine: betaEngine, memberId: 'delta' },
  ]
  const records = await Promise.all(requests.map(({ engine, memberId }) => engine.provisionWorktree({ memberId, taskId: 'task-' + memberId, name: 'Member ' + memberId })))
  const events = probe.events()
  assert.equal(records.length, 4)
  assert.equal(new Set(records.map((record) => record.path)).size, 4, 'every member still receives its own checkout')
  assert.ok(events.length > 0, 'the real Git operations should pass through the observing wrapper')
  assert.ok(events.every((event) => typeof event.end === 'number'), 'every Git invocation should finish')
  const adds = events.filter((event) => event.args.join(' ').includes('worktree add'))
  assert.equal(adds.length, 4, 'each member is provisioned by one real git worktree add')
  assert.deepEqual(overlappingIntervals(events).map(([a, b]) => [a.args.join(' '), b.args.join(' ')]), [], 'Git operations sharing a repository common directory must not overlap while worktree metadata is being mutated')
  for (const record of records) {
    const engine = record.memberId === 'alpha' || record.memberId === 'gamma' ? alphaEngine : betaEngine
    const status = await engine.getStatus(record.id)
    assert.equal(status.state, 'ready')
    assert.equal(status.clean, true)
    assert.equal(status.headCommit, repo.base)
  }
})

test('worktree provisioning in independent repositories is not unnecessarily serialized', async () => {
  const first = initRepo('independent-provision-a-')
  const second = initRepo('independent-provision-b-')
  const firstProbe = makeSerializationProbe('worktree add', 180)
  const secondProbe = makeSerializationProbe('worktree add', 180)
  const firstEngine = new GitWorktreeEngine({ repositoryRoot: first.root, gitCommand: process.execPath, gitPrefixArgs: [firstProbe.wrapper] })
  const secondEngine = new GitWorktreeEngine({ repositoryRoot: second.root, gitCommand: process.execPath, gitPrefixArgs: [secondProbe.wrapper] })
  await firstEngine.initialize()
  await secondEngine.initialize()
  firstProbe.clear()
  secondProbe.clear()
  const [firstRecord, secondRecord] = await Promise.all([
    firstEngine.provisionWorktree({ memberId: 'alpha' }),
    secondEngine.provisionWorktree({ memberId: 'beta' }),
  ])
  const adds = [...firstProbe.events(), ...secondProbe.events()].filter((event) => event.args.join(' ').includes('worktree add'))
  assert.equal(adds.length, 2)
  assert.ok(adds.every((event) => typeof event.end === 'number'))
  assert.ok(overlappingIntervals(adds).length >= 1, 'a repository-scoped queue must not become a process-wide Git lock')
  assert.equal((await firstEngine.getStatus(firstRecord.id)).clean, true)
  assert.equal((await secondEngine.getStatus(secondRecord.id)).clean, true)
})

//__MORE__
