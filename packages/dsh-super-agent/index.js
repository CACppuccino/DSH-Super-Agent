/**
 * dsh-super-agent host half.
 *
 * Wires the Super Agent orchestrator to the live Harness services, registers
 * the model tools scope, and serves the small HTTP API used by the browser
 * panel. The bundle patch inserts this row; the Client half lives in
 * `client.js`.
 */
import { access, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createApi } from './lib/api.js'
import { createBilling } from './lib/billing.js'
import { registerAntigravityBridge } from './lib/antigravity.js'
import { createFileOpener, defaultOpenRoots } from './lib/open.js'
import { Orchestrator } from './lib/orchestrator.js'
import { StateStore, defaultStateDir } from './lib/state.js'

export const name = 'dsh-super-agent'
export const inject = ['agents', 'sessionController', 'workspaceRegistry', 'permissionPresets', 'systemPrompt', 'tools', 'webServer']

/** The installed package directory, used to locate a colocated private module. */
const PACKAGE_ROOT = dirname(fileURLToPath(import.meta.url))

/**
 * Load the optional private module that contributes panel sections.
 *
 * The public plugin ships no private integration. A local module at
 * `<privateModule>/index.js` may export `createExtension({ config, ctx })`
 * returning `{ id, snapshot({ locale }) }`, whose `snapshot()` resolves to
 * `{ sections: [...] }` of section view models. When the directory is absent
 * the plugin runs unchanged and the panel renders no extra sections.
 *
 * @param {{ config?: object, ctx?: unknown }} [options] Plugin config and context.
 * @returns {Promise<{ id: string, snapshot: Function }|undefined>} The extension, or undefined when absent.
 * @throws {Error} When the module exists but does not export `createExtension`, so a broken private module fails loud instead of disappearing.
 */
export async function loadPrivateExtension({ config = {}, ctx } = {}) {
  const configured = typeof config.privateModule === 'string' && config.privateModule.length > 0
  const directory = configured ? config.privateModule : (process.env.DSH_SUPERAGENT_PRIVATE_DIR || join(PACKAGE_ROOT, 'private'))
  const entry = join(directory, 'index.js')
  try {
    await access(entry)
  } catch {
    // No private module is the normal state of a fresh clone: only this
    // directory lookup is skipped, and nothing else in the plugin depends on it.
    return undefined
  }
  const module = await import(pathToFileURL(entry).href)
  if (typeof module.createExtension !== 'function') {
    throw new Error(`private module ${entry} does not export createExtension()`)
  }
  return await module.createExtension({ config, ctx })
}

/** Read a JSON request body with a hard size cap. */
async function readBody(req, limit = 512 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk)
    size += bytes.length
    if (size > limit) throw new Error(`Request exceeds ${limit} bytes`)
    chunks.push(bytes)
  }
  if (size === 0) return undefined
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** Write one JSON response. */
function writeJson(res, status, body) {
  const text = JSON.stringify(body ?? {})
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(text)
}

/** Build the listener origin, tolerating a server that has not bound yet. */
function originOf(ctx) {
  try {
    return ctx.webServer.getOrigin()
  } catch {
    return `http://${ctx.webServer.host}:${ctx.webServer.port}`
  }
}

/**
 * Mount the plugin.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ platformSpend?: boolean, privateModule?: string, openRoots?: string[] }} [rawConfig]
 */
export async function apply(ctx, rawConfig = {}) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const stateDir = process.env.DSH_SUPERAGENT_STATE_DIR && process.env.DSH_SUPERAGENT_STATE_DIR.length > 0
    ? process.env.DSH_SUPERAGENT_STATE_DIR
    : defaultStateDir()
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  const store = new StateStore(join(stateDir, 'state.json'))
  const orchestrator = new Orchestrator({ ctx, store, stateDir })
  await orchestrator.load()

  // The Antigravity bridge is an optional MCP server owned by this plugin's
  // lifetime. `mcpManager` (mounted by dsh-web-app) lets a plugin contribute a
  // server without writing profile config; a profile that already configures
  // the same server statically is left untouched. A profile without the
  // manager still loads the plugin and simply loses the bridge tools.
  ctx.effect(() => {
    try {
      const bridge = registerAntigravityBridge(ctx)
      orchestrator.setAntigravityBridge(bridge)
      if (bridge.registered) {
        ctx.logger.info('dsh-super-agent: Antigravity bridge MCP server %s', bridge.reason)
        return () => bridge.dispose?.()
      }
      ctx.logger.info('dsh-super-agent: Antigravity bridge not registered: %s', bridge.reason)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      orchestrator.setAntigravityBridge({ registered: false, reason: `registration failed: ${message}` })
      ctx.logger.warn('dsh-super-agent: could not register the Antigravity bridge MCP server: %s', message)
    }
    return undefined
  }, 'dsh-super-agent: Antigravity bridge MCP server')

  // Backstop for a denied built-in call that slips past the per-agent deny
  // restrictions: fail it as a normal tool error instead of running host work
  // in the main conversation or waiting for a card this panel never renders.
  ctx.effect(() => ctx.tools.guard((exec) => orchestrator.deniedToolReason(exec)), 'dsh-super-agent: deny built-in tools')

  ctx.effect(() => ctx.on('agent/created', ({ agent }) => {
    orchestrator.onAgentCreated(agent)
  }), 'dsh-super-agent: decorate new agents')

  ctx.effect(() => ctx.on('agent/disposed', ({ agent }) => {
    orchestrator.onAgentDisposed(agent)
  }), 'dsh-super-agent: release disposed agents')

  ctx.effect(() => () => orchestrator.dispose(), 'dsh-super-agent: release tool registrations')

  ctx.effect(() => ctx.on('session/event', (session, event) => {
    Promise.resolve(orchestrator.onSessionEvent(session, event)).catch((error) => {
      ctx.logger.warn('dsh-super-agent: session event handling failed: %s', String(error))
    })
  }), 'dsh-super-agent: follow session events')

  // Balance, per-key Platform spend, and local 24-hour usage are optional:
  // look them up per request so a profile without the desktop account,
  // credentials, or persistence never blocks the panel. The billing service
  // owns its own cache and timeouts.
  const billing = createBilling({ ctx, platformSpend: config.platformSpend !== false })
  // Optional local module: contributes extra panel sections and their data
  // route. Absent on a fresh clone, so nothing here names a specific
  // integration.
  const extensions = await loadPrivateExtension({ config, ctx })
  // The panel's file links ask here instead of opening anything themselves;
  // the opener owns the whitelist and the platform launch. Roots are re-read
  // per request so a workspace created after startup is openable at once.
  const configOpenRoots = Array.isArray(config.openRoots) ? config.openRoots : []
  const opener = createFileOpener({
    roots: () => defaultOpenRoots({ workspaces: orchestrator.openRoots(), extra: configOpenRoots }),
  })
  const api = createApi({ orchestrator, origin: originOf(ctx), billing, extensions, opener })
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/superagent',
    handler: async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        if (!url.pathname.startsWith('/superagent/api/')) {
          writeJson(res, 404, { error: 'Unknown Super Agent route' })
          return
        }
        const body = req.method === 'POST' || req.method === 'PUT' ? await readBody(req) : undefined
        const response = await api.request({
          method: req.method,
          pathname: url.pathname,
          query: Object.fromEntries(url.searchParams),
          headers: req.headers,
          body,
        })
        writeJson(res, response.status, response.body)
      } catch (error) {
        ctx.logger.warn('dsh-super-agent: request failed: %s', String(error))
        writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
      }
    },
  }), 'dsh-super-agent: HTTP routes')

  ctx.logger.info('dsh-super-agent ready; the Super Agent sidebar entry opens the conversation panel (state: %s, private module: %s)', stateDir, extensions === undefined ? 'none' : extensions.id)
}
