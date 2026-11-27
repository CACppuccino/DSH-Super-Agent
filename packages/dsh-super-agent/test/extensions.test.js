import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadPrivateExtension } from '../index.js'

/** A throwaway directory for one private-module fixture. */
async function scratch() {
  return mkdtemp(join(tmpdir(), 'dsh-super-agent-private-'))
}

test('a build without the private module keeps every public route', async () => {
  const directory = join(await scratch(), 'absent')
  assert.equal(await loadPrivateExtension({ config: { privateModule: directory } }), undefined)
})

test('a private module missing createExtension fails loud instead of vanishing', async () => {
  const directory = await scratch()
  await writeFile(join(directory, 'index.js'), 'exports.nothing = true\n')
  await assert.rejects(() => loadPrivateExtension({ config: { privateModule: directory } }), /does not export createExtension/)
})

test('an installed private module contributes its sections', async (t) => {
  const extension = await loadPrivateExtension({ config: {} })
  if (extension === undefined) {
    t.skip('no private module installed; the panel renders its built-in sections only')
    return
  }
  // Loading is all this public test needs: the module owns its own suite for
  // what its sections contain, and a real deployment may reach live systems.
  assert.equal(typeof extension.id, 'string')
  assert.equal(typeof extension.snapshot, 'function')
})

test('the plugin mounts and serves the extension route with no private module', async () => {
  const { apply } = await import('../index.js')
  const stateDir = await scratch()
  const previous = process.env.DSH_SUPERAGENT_STATE_DIR
  process.env.DSH_SUPERAGENT_STATE_DIR = stateDir
  const origin = 'http://127.0.0.1:63100'
  const routes = []
  const disposers = []
  const logs = []
  const ctx = {
    logger: { info: (message, ...values) => logs.push(`${message} ${values.join(' ')}`), warn: (message, ...values) => logs.push(`${message} ${values.join(' ')}`) },
    effect(factory) { disposers.push(factory()); return () => {} },
    on() { return () => {} },
    get() { return undefined },
    tools: { guard() { return () => {} } },
    // The catalog route reads the Host workspace registry; an empty registry is
    // enough to prove the route answers without any private module.
    workspaceRegistry: { list: () => [] },
    webServer: {
      host: '127.0.0.1',
      port: 63100,
      getOrigin: () => origin,
      register(options) { routes.push(options); return () => {} },
    },
  }
  try {
    await apply(ctx, { privateModule: join(await scratch(), 'absent') })
  } finally {
    if (previous === undefined) delete process.env.DSH_SUPERAGENT_STATE_DIR
    else process.env.DSH_SUPERAGENT_STATE_DIR = previous
  }
  assert.equal(routes.length, 1, 'one prefix route is mounted')
  assert.equal(routes[0].path, '/superagent')

  const call = async (url) => {
    let status = 0
    let body = ''
    const res = {
      writeHead(value) { status = value },
      end(value) { body = String(value ?? '') },
    }
    await routes[0].handler({ method: 'GET', url, headers: { host: '127.0.0.1:63100', 'x-superagent-request': '1' } }, res)
    return { status, body: JSON.parse(body) }
  }
  const extensions = await call('/superagent/api/extensions')
  assert.equal(extensions.status, 200)
  assert.deepEqual(extensions.body.sections, [], 'a build without a private module contributes no sections')
  const state = await call('/superagent/api/state')
  assert.equal(state.status, 200)
  assert.equal(Array.isArray(state.body.conversations), true, 'the public catalog route still answers')
  assert.equal(logs.some((line) => line.includes('private module:') && line.endsWith('none')), true, 'the startup line names the private module state')
})
