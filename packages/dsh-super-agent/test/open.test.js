import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, test } from 'node:test'
import {
  createFileOpener, defaultOpenRoots, launchInvocation, resolveOpenTarget,
} from '../lib/open.js'

const dirs = []
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop(), { recursive: true, force: true })
})

/** One temporary tree: `root` holds `inside.txt`, `outside` holds `secret.txt`. */
async function tree() {
  const base = await mkdtemp(join(tmpdir(), 'dsh-super-agent-open-'))
  dirs.push(base)
  const root = join(base, 'root')
  const outside = join(base, 'outside')
  await mkdir(root, { recursive: true })
  await mkdir(outside, { recursive: true })
  const inside = join(root, 'inside.txt')
  const secret = join(outside, 'secret.txt')
  await writeFile(inside, 'inside\n')
  await writeFile(secret, 'secret\n')
  return { base, root, outside, inside, secret }
}

test('a file inside an allowed root resolves to its real path', async () => {
  const { root, inside } = await tree()
  const target = await resolveOpenTarget(inside, { roots: [root] })
  assert.equal(target.ok, true)
  assert.equal(target.path, await realpath(inside))

  const directory = await resolveOpenTarget(root, { roots: [root] })
  assert.equal(directory.ok, true, 'the root itself is openable')
})

test('a relative, empty, or NUL-carrying request is refused before any filesystem work', async () => {
  const { root } = await tree()
  for (const [value, code] of [['relative/report.txt', 'not-absolute'], ['.', 'not-absolute']]) {
    const target = await resolveOpenTarget(value, { roots: [root] })
    assert.equal(target.ok, false)
    assert.equal(target.code, code, value)
  }
  for (const [value, code] of [['', 'bad-request'], [undefined, 'bad-request'], [42, 'bad-request'],
    [`${root}\u0000.txt`, 'bad-request']]) {
    const target = await resolveOpenTarget(value, { roots: [root] })
    assert.equal(target.ok, false, String(value))
    assert.equal(target.code, code, String(value))
  }
})

test('a missing file is not-found, never a launch', async () => {
  const { root } = await tree()
  const target = await resolveOpenTarget(join(root, 'nope.txt'), { roots: [root] })
  assert.equal(target.ok, false)
  assert.equal(target.code, 'not-found')
})

test('a `..` traversal out of the root is refused even when the target exists', async () => {
  const { root, secret } = await tree()
  const escape = join(root, '..', 'outside', 'secret.txt')
  const target = await resolveOpenTarget(escape, { roots: [root] })
  assert.equal(target.ok, false)
  assert.equal(target.code, 'outside-roots')
  assert.match(target.message, /outside the directories/)

  const deeper = join(root, 'nested', '..', '..', 'outside', 'secret.txt')
  assert.equal((await resolveOpenTarget(deeper, { roots: [root] })).ok, false)
  assert.equal((await resolveOpenTarget(secret, { roots: [root] })).code, 'outside-roots',
    'the sibling directory is outside the root')
})

test('a symlink inside the root that points outside it cannot escape the whitelist', async () => {
  const { root, secret } = await tree()
  const link = join(root, 'link.txt')
  await symlink(secret, link)
  const target = await resolveOpenTarget(link, { roots: [root] })
  assert.equal(target.ok, false, 'realpath resolves the link before the containment check')
  assert.equal(target.code, 'outside-roots')

  const innerLink = join(root, 'inner-link.txt')
  await symlink(join(root, 'inside.txt'), innerLink)
  const allowed = await resolveOpenTarget(innerLink, { roots: [root] })
  assert.equal(allowed.ok, true, 'a link that stays inside the root still opens')
})

test('a symlinked root matches by realpath, which is how /tmp is allowed on macOS', async () => {
  const { base, root, inside } = await tree()
  const linkedRoot = join(base, 'linked-root')
  await symlink(root, linkedRoot)
  const target = await resolveOpenTarget(join(linkedRoot, 'inside.txt'), { roots: [linkedRoot] })
  assert.equal(target.ok, true)
  assert.equal(target.path, await realpath(inside))
})

test('a root that does not exist contains nothing', async () => {
  const { inside, base } = await tree()
  const target = await resolveOpenTarget(inside, { roots: [join(base, 'absent')] })
  assert.equal(target.ok, false)
  assert.equal(target.code, 'outside-roots')
})

test('default roots cover the project tree, the Harness state, /tmp, and live workspaces', () => {
  const roots = defaultOpenRoots({
    home: '/Users/example',
    workspaces: ['/data/jobs', '/data/jobs', 'relative/ignored', ''],
    extra: ['/extra'],
  })
  assert.deepEqual(roots, ['/Users/example/Project', '/Users/example/.dsh/state', '/tmp', '/data/jobs', '/extra'])
})

test('the launch is one argv array per action and platform', () => {
  assert.deepEqual(launchInvocation('darwin', 'open', '/a/b.xlsx'), { command: 'open', args: ['/a/b.xlsx'] })
  assert.deepEqual(launchInvocation('darwin', 'reveal', '/a/b.xlsx'), { command: 'open', args: ['-R', '/a/b.xlsx'] })
  assert.deepEqual(launchInvocation('linux', 'open', '/a/b.xlsx'), { command: 'xdg-open', args: ['/a/b.xlsx'] })
  assert.deepEqual(launchInvocation('linux', 'reveal', '/a/b.xlsx'), { command: 'xdg-open', args: ['/a'] })
  assert.equal(launchInvocation('win32', 'open', 'C:\\a\\b.xlsx'), undefined)
})

test('the opener passes the resolved path as one argv entry and never a shell string', async () => {
  const { root, inside } = await tree()
  const calls = []
  const opener = createFileOpener({
    roots: [root],
    platform: 'darwin',
    run: async (command, args) => { calls.push([command, args]) },
  })
  const opened = await opener.open(inside)
  assert.equal(opened.ok, true)
  assert.equal(opened.action, 'open')
  assert.deepEqual(calls, [['open', [await realpath(inside)]]])

  const revealed = await opener.reveal(inside)
  assert.equal(revealed.ok, true)
  assert.deepEqual(calls[1], ['open', ['-R', await realpath(inside)]])
})

test('a refused path never reaches the launcher, and a failing launcher is launch-failed', async () => {
  const { root, secret } = await tree()
  const calls = []
  const opener = createFileOpener({
    roots: [root],
    platform: 'darwin',
    run: async (command, args) => { calls.push([command, args]) },
  })
  const refused = await opener.open(secret)
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'outside-roots')
  assert.deepEqual(calls, [], 'nothing runs for a path outside the roots')

  const failing = createFileOpener({
    roots: [root],
    platform: 'darwin',
    run: async () => { throw new Error('open failed: no application knows this file') },
  })
  const failed = await failing.open(await realpath(join(root, 'inside.txt')))
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'launch-failed')
  assert.match(failed.message, /no application knows this file/)
})

test('an unsupported platform reports itself instead of guessing a command', async () => {
  const { root, inside } = await tree()
  const opener = createFileOpener({ roots: [root], platform: 'win32', run: async () => {} })
  const outcome = await opener.open(inside)
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'unsupported-platform')
})

test('roots may be a function, so a workspace created after startup is openable at once', async () => {
  const { root, inside } = await tree()
  let roots = []
  const opener = createFileOpener({ roots: () => roots, platform: 'darwin', run: async () => {} })
  assert.equal((await opener.open(inside)).code, 'outside-roots')
  roots = [root]
  assert.equal((await opener.open(inside)).ok, true)
})

test('the opener exposes the roots it enforces', async () => {
  const { root } = await tree()
  const opener = createFileOpener({ roots: [root], platform: 'darwin', run: async () => {} })
  assert.deepEqual(opener.roots(), [root])
})
