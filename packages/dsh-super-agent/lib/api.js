/**
 * HTTP surface for the Super Agent panel.
 *
 * The browser client polls `state`, asks for `bootstrap` on first open, and
 * creates conversations or workspaces. The same request function is used by
 * tests directly, so route behavior does not depend on a live HTTP server.
 */

/** A structured API result. */
const result = (status, body) => ({ status, body })

/** Parse a positive integer query value with a fallback. */
function positiveInt(value, fallback, max) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return fallback
  return Math.min(max, Math.trunc(number))
}

/** Whether the request comes from this page: same authority, a marker header, and no foreign Origin. */
export function isAuthorized(headers, origin) {
  const host = headers?.host
  if (typeof host !== 'string' || host.length === 0) return false
  if (headers['x-superagent-request'] !== '1') return false
  let expected
  try {
    expected = new URL(origin)
  } catch {
    return false
  }
  const localhost = `localhost:${expected.port}`
  if (host !== expected.host && host !== localhost) return false
  const requestOrigin = headers.origin
  if (requestOrigin === undefined) return true
  return requestOrigin === expected.origin || requestOrigin === `${expected.protocol}//${localhost}`
}

/** Validate a JSON request body object. */
function objectBody(body) {
  return body !== null && typeof body === 'object' && !Array.isArray(body) ? body : {}
}

/** The payload served when the host has no billing service mounted. */
function unavailableBilling() {
  return {
    balance: { status: 'unavailable', wallets: [], bonusWallets: [], fetchedAt: Date.now() },
    usage: { status: 'unavailable', windowHours: 24, since: Date.now() - 24 * 60 * 60 * 1000, keys: [], totalTokens: 0, requests: 0, generatedAt: Date.now() },
    platform: { status: 'unavailable', keys: [], totals: [], timezoneOffsetSeconds: 0, fetchedAt: Date.now() },
    generatedAt: Date.now(),
  }
}

/** HTTP status for one opener outcome; the panel reads `code`, the status frames it. */
function openStatus(outcome) {
  switch (outcome && outcome.code) {
    case undefined: return outcome && outcome.ok === true ? 200 : 400
    case 'not-found': return 404
    case 'forbidden':
    case 'outside-roots': return 403
    case 'launch-failed': return 502
    case 'unsupported-platform': return 501
    default: return 400
  }
}

/** Create the API dispatcher. */
export function createApi({ orchestrator, origin, billing, extensions, opener }) {
  /**
   * Resolve one API call.
   * @param {{ method?: string, pathname?: string, query?: Record<string,string>, headers?: Record<string,string|undefined>, body?: unknown }} request
   */
  async function request({ method = 'GET', pathname = '', query = {}, headers = {}, body } = {}) {
    if (!isAuthorized(headers, origin)) return result(403, { error: 'A same-origin Super Agent request is required' })
    const prefix = '/superagent/api/'
    if (!pathname.startsWith(prefix)) return result(404, { error: 'Unknown Super Agent route' })
    const parts = pathname.slice(prefix.length).split('/').filter(Boolean)
    const upper = method.toUpperCase()
    try {
      if (upper === 'POST' && parts.length === 1 && parts[0] === 'bootstrap') {
        return result(200, await orchestrator.bootstrap())
      }
      if (upper === 'GET' && parts.length === 1 && parts[0] === 'state') {
        return result(200, orchestrator.state())
      }
      if (upper === 'GET' && parts.length === 1 && parts[0] === 'pending') {
        const conversationId = typeof query.conversationId === 'string' ? query.conversationId : undefined
        const includeResolved = query.includeResolved === '1' || query.includeResolved === 'true'
        const includeRetracted = query.includeRetracted === '1' || query.includeRetracted === 'true'
        return result(200, {
          pending: orchestrator.listPendingDecisions({ conversationId, includeResolved, includeRetracted }),
        })
      }
      if (upper === 'POST' && parts.length === 1 && parts[0] === 'pending') {
        const input = objectBody(body)
        const item = await orchestrator.createPendingDecision({
          conversationId: typeof input.conversationId === 'string' ? input.conversationId : undefined,
          question: input.question,
          context: typeof input.context === 'string' ? input.context : undefined,
          options: Array.isArray(input.options) ? input.options : undefined,
        })
        return result(200, { item })
      }
      if (upper === 'POST' && parts.length === 3 && parts[0] === 'pending' && parts[2] === 'resolve') {
        const input = objectBody(body)
        return result(200, await orchestrator.answerPendingDecision({
          id: decodeURIComponent(parts[1]),
          answer: input.answer,
        }))
      }
      if (upper === 'POST' && parts.length === 3 && parts[0] === 'pending' && parts[2] === 'update') {
        const input = objectBody(body)
        return result(200, await orchestrator.updatePendingDecision({
          id: decodeURIComponent(parts[1]),
          question: input.question,
          context: typeof input.context === 'string' ? input.context : undefined,
          options: Array.isArray(input.options) ? input.options : undefined,
        }))
      }
      if (upper === 'POST' && parts.length === 3 && parts[0] === 'pending' && parts[2] === 'retract') {
        const input = objectBody(body)
        return result(200, await orchestrator.retractPendingDecision({
          id: decodeURIComponent(parts[1]),
          reason: input.reason,
        }))
      }
      if (upper === 'GET' && parts.length === 1 && parts[0] === 'workspaces') {
        return result(200, await orchestrator.workspaceInventory())
      }
      if (upper === 'GET' && parts.length === 2 && parts[0] === 'workspaces' && parts[1] === 'suggest') {
        return result(200, await orchestrator.suggestTheme({
          description: typeof query.description === 'string' ? query.description : undefined,
          title: typeof query.title === 'string' ? query.title : undefined,
        }))
      }
      if (upper === 'POST' && parts.length === 2 && parts[0] === 'workspaces' && parts[1] === 'retire') {
        const input = objectBody(body)
        return result(200, {
          ok: true,
          workspace: await orchestrator.retireWorkspace({
            workspaceId: typeof input.workspaceId === 'string' ? input.workspaceId : input.workspace_id,
            reason: typeof input.reason === 'string' ? input.reason : undefined,
          }),
        })
      }
      if (upper === 'POST' && parts.length === 2 && parts[0] === 'workspaces' && parts[1] === 'reactivate') {
        const input = objectBody(body)
        return result(200, {
          ok: true,
          workspace: await orchestrator.reactivateWorkspace({
            workspaceId: typeof input.workspaceId === 'string' ? input.workspaceId : input.workspace_id,
          }),
        })
      }
      if (upper === 'GET' && parts.length === 2 && parts[0] === 'workspaces') {
        return result(200, { ok: true, workspace: orchestrator.workspaceDetail(decodeURIComponent(parts[1])) })
      }
      if (upper === 'GET' && parts.length === 1 && parts[0] === 'themes') {
        return result(200, { ok: true, themes: orchestrator.listThemes() })
      }
      if (upper === 'POST' && parts.length === 1 && parts[0] === 'themes') {
        const input = objectBody(body)
        const theme = await orchestrator.assignTheme({
          theme: input.theme,
          workspaceId: typeof input.workspaceId === 'string'
            ? input.workspaceId
            : (typeof input.workspace_id === 'string' ? input.workspace_id : undefined),
          title: typeof input.title === 'string' ? input.title : undefined,
          description: typeof input.description === 'string' ? input.description : undefined,
        })
        return result(200, { ok: true, theme })
      }
      if (upper === 'GET' && parts.length === 1 && parts[0] === 'tags') {
        return result(200, orchestrator.listWorkerTags())
      }
      if (upper === 'GET' && parts.length === 1 && parts[0] === 'extensions') {
        const locale = typeof query.locale === 'string' && /^[A-Za-z_-]{2,16}$/.test(query.locale) ? query.locale : 'en'
        if (!extensions || typeof extensions.snapshot !== 'function') {
          return result(200, { sections: [], generatedAt: Date.now() })
        }
        try {
          return result(200, await extensions.snapshot({ locale }))
        } catch (error) {
          // The section is optional, so a failing private module hides its
          // panels instead of breaking the catalog the rest of the panel polls.
          const message = error instanceof Error ? error.message : String(error)
          return result(200, { sections: [], error: message, generatedAt: Date.now() })
        }
      }
      if (upper === 'POST' && parts.length === 1 && parts[0] === 'open') {
        // The panel cannot hand a path to the desktop itself, so it asks here.
        // Validation lives in the opener (`lib/open.js`): absolute path,
        // existing file, and a `realpath` inside the allowed roots.
        if (!opener || typeof opener.open !== 'function' || typeof opener.reveal !== 'function') {
          return result(501, { ok: false, code: 'unavailable', error: 'this host has no native file opener' })
        }
        const input = objectBody(body)
        const requestPath = input.path
        if (typeof requestPath !== 'string' || requestPath.length === 0) {
          return result(400, { ok: false, code: 'bad-request', error: 'a non-empty "path" string is required' })
        }
        if (input.action !== undefined && input.action !== 'open' && input.action !== 'reveal') {
          return result(400, { ok: false, code: 'bad-request', error: 'action must be "open" or "reveal"' })
        }
        const outcome = input.action === 'reveal'
          ? await opener.reveal(requestPath)
          : await opener.open(requestPath)
        if (outcome !== null && typeof outcome === 'object' && outcome.ok === false) {
          // The opener reports `message`; the wire carries `error`, which is
          // what the panel shows inside "open failed: <reason>".
          return result(openStatus(outcome), {
            ok: false,
            code: typeof outcome.code === 'string' ? outcome.code : 'launch-failed',
            error: typeof outcome.message === 'string' && outcome.message.length > 0 ? outcome.message : 'open failed',
            ...(typeof outcome.path === 'string' ? { path: outcome.path } : {}),
          })
        }
        return result(openStatus(outcome), outcome)
      }
      if (upper === 'GET' && parts.length === 1 && parts[0] === 'usage') {
        const locale = typeof query.locale === 'string' && /^[A-Za-z_-]{2,16}$/.test(query.locale) ? query.locale : 'en'
        const offset = Number(query.tz)
        const timezoneOffsetSeconds = Number.isFinite(offset) && Math.abs(offset) <= 86_400 ? Math.trunc(offset) : 0
        if (!billing || typeof billing.summary !== 'function') return result(200, unavailableBilling())
        return result(200, await billing.summary({ locale, timezoneOffsetSeconds }))
      }
      if (upper === 'POST' && parts.length === 1 && parts[0] === 'conversations') {
        const input = objectBody(body)
        const conversation = await orchestrator.createConversation({
          title: typeof input.title === 'string' ? input.title : undefined,
          workspaceId: typeof input.workspaceId === 'string'
            ? input.workspaceId
            : (typeof input.workspace_id === 'string' ? input.workspace_id : undefined),
          path: typeof input.path === 'string' ? input.path : undefined,
          newWorkspace: input.newWorkspace === true,
        })
        return result(200, { conversation })
      }
      if (upper === 'POST' && parts.length === 1 && parts[0] === 'workspaces') {
        const input = objectBody(body)
        const workspace = await orchestrator.createWorkspace({
          title: typeof input.title === 'string' ? input.title : undefined,
          path: typeof input.path === 'string' ? input.path : undefined,
        })
        return result(200, { workspace })
      }
      if (parts.length === 3 && parts[0] === 'workers') {
        const workerId = decodeURIComponent(parts[1])
        const action = parts[2]
        if (upper === 'GET' && action === 'output') {
          return result(200, orchestrator.workerOutput({
            workerId,
            limit: positiveInt(query.limit, 5, 20),
          }))
        }
        if (upper === 'POST' && action === 'message') {
          const input = objectBody(body)
          const worker = await orchestrator.sendWorkerMessage({ workerId, message: input.message })
          return result(200, { worker })
        }
        if (upper === 'POST' && action === 'stop') {
          const input = objectBody(body)
          const worker = await orchestrator.stopWorker({ workerId, reason: typeof input.reason === 'string' ? input.reason : undefined })
          return result(200, { worker })
        }
        if (upper === 'GET' && action === 'tags') {
          return result(200, orchestrator.listWorkerTags({ workerId }))
        }
        if (upper === 'POST' && action === 'tags') {
          const input = objectBody(body)
          return result(200, await orchestrator.setWorkerTags({
            workerId,
            tags: input.tags,
            action: typeof input.action === 'string' ? input.action : 'set',
          }))
        }
      }
      if (upper === 'POST' && parts.length === 3 && parts[0] === 'conversations' && parts[2] === 'stop') {
        const input = objectBody(body)
        const conversation = await orchestrator.stopConversation({
          conversationId: decodeURIComponent(parts[1]),
          reason: typeof input.reason === 'string' ? input.reason : undefined,
        })
        return result(200, { conversation })
      }
      return result(404, { error: 'Unknown Super Agent route' })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const status = /not found|unknown/i.test(message) ? 404 : 400
      return result(status, { error: message })
    }
  }

  return { request }
}
