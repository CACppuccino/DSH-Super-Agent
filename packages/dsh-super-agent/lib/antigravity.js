/**
 * Antigravity bridge integration for the Super Agent.
 *
 * Three pieces live here so the orchestrator stays about conversations:
 *
 * 1. The MCP server descriptor and a collision-safe runtime registration with
 *    the Host's `mcpManager` (the documented way for a plugin to contribute an
 *    MCP server for its own lifetime). The bridge itself is a zero-dependency
 *    Python stdio MCP server that drives the Antigravity CLI (`agy`).
 * 2. The Antigravity worker kind: its system prompt, tool allow/deny policy,
 *    and the dispatch-time protocol appended to a brief.
 * 3. Normalization of a bridge `antigravity_get_status` payload (and the
 *    worker's own report) into one structured result: status, summary,
 *    artifacts, evidence, errors. The bridge's parser predates the real
 *    `agy --output-format stream-json` envelope, so the final assistant text is
 *    read from the raw `stdout_tail` events here.
 */

/** Local MCP namespace for the bridge; model-facing tools are `mcp__<name>__*`. */
export const BRIDGE_SERVER_NAME = 'antigravity-bridge'

/** Absolute command required by the deployment; args are exactly `["mcp"]`. */
export const BRIDGE_COMMAND = '/Users/mike/Projects/QuantResearch/tools/antigravity_bridge/agy-bridge'
export const BRIDGE_ARGS = ['mcp']

/** Deterministic child environment: the bridge must not depend on Finder's PATH. */
export const BRIDGE_AGY_BIN = '/Users/mike/.local/bin/agy'
export const BRIDGE_STATE_DIR = '/Users/mike/.antigravity-bridge'

/**
 * Fresh MCP server config for `ctx.mcpManager.register()`.
 *
 * The manager's config schema normalizes the entry in place, so every call
 * gets its own mutable args/env objects; a shared frozen object fails with
 * "Cannot assign to read only property" before the server can mount.
 */
export function bridgeMcpConfig() {
  return {
    transport: 'stdio',
    command: BRIDGE_COMMAND,
    args: [...BRIDGE_ARGS],
    env: {
      AGY_BIN: BRIDGE_AGY_BIN,
      AGY_BRIDGE_STATE_DIR: BRIDGE_STATE_DIR,
    },
    // A single call may wait for a short Antigravity turn; long tasks start
    // asynchronously and are polled, so this only has to cover one status read.
    toolCallTimeoutMs: 240_000,
    startupTimeoutMs: 30_000,
  }
}

/** Public model-facing tool names exposed by the bridge. */
export const BRIDGE_TOOLS = Object.freeze({
  start: `mcp__${BRIDGE_SERVER_NAME}__antigravity_start_conversation`,
  continue: `mcp__${BRIDGE_SERVER_NAME}__antigravity_continue_conversation`,
  status: `mcp__${BRIDGE_SERVER_NAME}__antigravity_get_status`,
  list: `mcp__${BRIDGE_SERVER_NAME}__antigravity_list_conversations`,
  stop: `mcp__${BRIDGE_SERVER_NAME}__antigravity_stop_conversation`,
  models: `mcp__${BRIDGE_SERVER_NAME}__antigravity_list_models`,
})

/** Standard workers keep the historical worker path. */
export const STANDARD_WORKER_KIND = 'standard'
/** Workers that hand their brief to Antigravity through the bridge. */
export const ANTIGRAVITY_WORKER_KIND = 'antigravity'
export const WORKER_KINDS = Object.freeze([STANDARD_WORKER_KIND, ANTIGRAVITY_WORKER_KIND])

/** The terminal statuses a worker may report for one Antigravity run. */
export const ANTIGRAVITY_RESULT_STATUSES = Object.freeze(['completed', 'blocked', 'failed', 'timeout', 'stopped'])

/** Bound every persisted field so one result cannot bloat the state file. */
const MAX_SUMMARY_CHARS = 4_000
const MAX_ARTIFACTS = 20
const MAX_ARTIFACT_PATH_CHARS = 500
const MAX_ARTIFACT_DESCRIPTION_CHARS = 300
const MAX_EVIDENCE_ITEMS = 12
const MAX_EVIDENCE_CHARS = 1_200
const MAX_ERROR_ITEMS = 10
const MAX_ERROR_CHARS = 800

/** The worker-kind system prompt for Antigravity workers. */
export const ANTIGRAVITY_PROMPT = `You are an Antigravity worker launched by the Super Agent.

You do not operate this computer yourself. The work runs in an Antigravity CLI conversation that you drive through the antigravity-bridge MCP tools. Your job is to write a precise brief, start and observe the Antigravity conversation, and return one structured result.

Bridge tools (these are the only tools you need besides superagent_report_progress and superagent_antigravity_result):
- ${BRIDGE_TOOLS.start} — start a conversation in an explicit project directory (project, task, model?, reasoning_level?, wait, timeout).
- ${BRIDGE_TOOLS.status} — status, conversation_id, result summary, and recent stdout/stderr lines of a job.
- ${BRIDGE_TOOLS.continue} — follow-up turn in an existing conversation (job_id or conversation_id).
- ${BRIDGE_TOOLS.stop} — terminate a running job.
- ${BRIDGE_TOOLS.list} — list tracked bridge jobs.
- ${BRIDGE_TOOLS.models} — list Antigravity models.

Execution rules:
1. Use the workspace path from the dispatch as the Antigravity project unless the brief names another absolute project directory. Never let Antigravity run in a broad parent directory such as the home directory when a project directory exists.
2. Write a self-contained task string for Antigravity: the goal, exact absolute paths in scope, constraints, whether writing is allowed (default: read-only), and the expected output. Tell it not to modify files unless the brief explicitly authorizes that.
3. Destructive or mutating actions (delete, overwrite, write, git push/reset, installs, network mutations) require explicit approval in the brief. Never infer approval. Antigravity's headless mode auto-denies tools that need permission review, so a denied action comes back as a blocked result instead of a silent change.
4. For tasks expected to finish in under three minutes, call start with wait: true and timeout at most 180. Otherwise call start with wait: false, then poll get_status (tail_lines 40) until the job is completed, failed, or stopped. If it is still running when your budget expires, call stop_conversation and report status "timeout". Never poll forever.
5. Do not run host commands, read or write files, or use any non-bridge host tool. If the bridge tools are missing, report a failed result instead of doing the work yourself.
6. Antigravity reports tool denials in its result envelope. Treat any denied action as status "blocked", name it in errors, and never retry it through another tool.
7. Finish by calling superagent_antigravity_result once with:
   - status: completed | blocked | failed | timeout | stopped
   - summary: the concise answer or outcome (not a log)
   - artifacts: files Antigravity created or changed, as { path, description? } (empty for a read-only run)
   - evidence: short strings a reviewer can check (job id, conversation id, transcript path, commands/tools used)
   - errors: permission denials or failures (empty on success)
   - bridge_status: the raw object returned by antigravity_get_status (recommended; the plugin extracts the final response and denial metadata)
   - job_id and conversation_id when known
8. After the result tool succeeds, write a short final message with STATUS, SUMMARY, and EVIDENCE so the Super Agent can relay it. Keep it concrete and do not paste raw JSON logs.`

/** The scenario-specific part appended to an Antigravity worker's first message. */
export const ANTIGRAVITY_ASSIGNMENT_PROTOCOL = `Antigravity worker protocol:
- The bridge MCP tools are named ${BRIDGE_TOOLS.start}, ${BRIDGE_TOOLS.status}, ${BRIDGE_TOOLS.continue}, ${BRIDGE_TOOLS.stop}, ${BRIDGE_TOOLS.list}, ${BRIDGE_TOOLS.models}.
- Start a conversation with an explicit absolute project path from the brief (default: the workspace above), wait: true for short tasks, or wait: false plus get_status polling for longer ones.
- Do not use host tools. Antigravity performs the work; you brief it, observe it, and return the structured result.
- Unless the brief explicitly authorizes writing, instruct Antigravity to keep the run read-only.
- Finish with superagent_antigravity_result (status, summary, artifacts, evidence, errors, bridge_status) and then a short STATUS / SUMMARY / EVIDENCE message.`

/** Tool schema for `superagent_antigravity_result`. */
export const ANTIGRAVITY_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: {
      type: 'string',
      enum: [...ANTIGRAVITY_RESULT_STATUSES],
      description: 'Terminal outcome of the Antigravity run. Use blocked when Antigravity reported a denied action.',
    },
    summary: { type: 'string', description: 'Concise answer or outcome for the Super Agent; not a raw log.' },
    artifacts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Absolute path of a created or changed file.' },
          description: { type: 'string', description: 'What changed or why the file matters.' },
        },
        required: ['path'],
      },
      description: 'Files Antigravity created or changed. Empty for a read-only run.',
    },
    evidence: {
      type: 'array',
      items: { type: 'string' },
      description: 'Short, checkable evidence strings: job/conversation ids, transcript path, tools used.',
    },
    errors: {
      type: 'array',
      items: { type: 'string' },
      description: 'Permission denials or failures. Empty on success.',
    },
    job_id: { type: 'string', description: 'Bridge job id (agy-...).' },
    conversation_id: { type: 'string', description: 'Antigravity conversation id.' },
    project: { type: 'string', description: 'Absolute project directory used for the run.' },
    bridge_status: {
      type: 'object',
      additionalProperties: true,
      description: 'Raw antigravity_get_status payload; the plugin extracts the final response, denials, and transcript paths.',
    },
  },
  required: ['status'],
}

/** Collapse whitespace, trim, and cap one string. */
function clip(value, limit) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`
}

/** A non-empty trimmed string, or an empty string. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Parse one JSON line without throwing. */
function parseLine(line) {
  const text = typeof line === 'string' ? line.trim() : ''
  if (!text.startsWith('{')) return undefined
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** Map a bridge job status to the structured result vocabulary. */
export function statusFromBridge(status) {
  switch (textOf(status)) {
    case 'completed': return 'completed'
    case 'failed': return 'failed'
    case 'stopped': return 'stopped'
    case 'running': return 'timeout'
    default: return 'completed'
  }
}

/**
 * Read the real `agy --output-format stream-json` tail that the bridge stores.
 *
 * The final answer is `event:"result"` → `result.response`; older bridge
 * versions leave `result_summary` empty for this envelope, so the last
 * `agent_response` text_delta run is the fallback. Denied actions and tool
 * errors are lifted into structured error strings.
 *
 * @param {unknown} bridgeStatus raw value returned by `antigravity_get_status`.
 * @returns {{
 *   status: string, summary: string, artifacts: [], evidence: string[], errors: string[],
 *   jobId: string, conversationId: string, project: string,
 *   bridge: { status: string, exitCode: number|null, model: string, reasoningLevel: string,
 *     eventsCount: number, tools: string[], stdoutLog: string, stderrLog: string, resultStatus: string }
 * }}
 */
export function bridgeOutcome(bridgeStatus) {
  const data = bridgeStatus && typeof bridgeStatus === 'object' && !Array.isArray(bridgeStatus) ? bridgeStatus : {}
  const stdout = Array.isArray(data.stdout_tail) ? data.stdout_tail : []
  const stderr = Array.isArray(data.stderr_tail) ? data.stderr_tail : []

  let response = ''
  let lastAgentText = ''
  let currentAgentText = ''
  let resultStatus = ''
  let conversationId = textOf(data.conversation_id)
  let resultConversationId = ''
  const denied = []
  const toolNames = []
  const toolErrors = []

  for (const raw of stdout) {
    const event = parseLine(raw)
    if (!event) continue
    const name = textOf(event.event)
    if (name === 'init') {
      const init = event.init && typeof event.init === 'object' ? event.init : {}
      conversationId = textOf(init.conversation_id) || conversationId
      continue
    }
    if (name === 'result') {
      const result = event.result && typeof event.result === 'object' ? event.result : {}
      response = textOf(result.response) || response
      resultStatus = textOf(result.status) || resultStatus
      resultConversationId = textOf(result.conversation_id) || resultConversationId
      if (Array.isArray(result.denied_actions)) {
        for (const action of result.denied_actions) {
          const actionName = typeof action === 'string'
            ? action
            : textOf(action?.action) || textOf(action?.display_name)
          if (actionName && !denied.includes(actionName)) denied.push(actionName)
        }
      }
      continue
    }
    if (name !== 'step_update') continue
    const step = event.step_update && typeof event.step_update === 'object' ? event.step_update : {}
    const toolName = textOf(step.tool_name)
    if (toolName && !toolNames.includes(toolName)) toolNames.push(toolName)
    if (textOf(step.state) === 'ERROR') {
      const message = textOf(step.error?.message) || textOf(step.tool_info?.error?.message) || textOf(step.error)
      if (message) toolErrors.push(clip(message, MAX_ERROR_CHARS))
    }
    if (textOf(step.step_type) !== 'agent_response') continue
    if (textOf(step.state) === 'ACTIVE' && typeof step.text_delta === 'string') {
      currentAgentText += step.text_delta
    } else if (textOf(step.state) === 'DONE') {
      if (typeof step.text_delta === 'string') currentAgentText += step.text_delta
      if (currentAgentText.trim()) lastAgentText = currentAgentText.trim()
      currentAgentText = ''
    }
  }

  const bridgeStatusText = textOf(data.status)
  let status = statusFromBridge(bridgeStatusText)
  if (resultStatus && resultStatus !== 'SUCCESS') status = 'failed'
  if (denied.length > 0) status = 'blocked'
  else if (status === 'completed' && toolErrors.length > 0 && !response && !lastAgentText) status = 'failed'

  const errors = []
  for (const action of denied) errors.push(`Antigravity permission denied: ${action} (headless mode auto-denies actions that need review)`)
  for (const message of toolErrors) if (!errors.some((entry) => entry.includes(message))) errors.push(message)
  const bridgeError = textOf(data.error)
  if (bridgeError) errors.push(clip(bridgeError, MAX_ERROR_CHARS))
  if (status === 'failed' && errors.length === 0) {
    errors.push(`Antigravity job ${textOf(data.job_id) || '(unknown job)'} ended with bridge status "${bridgeStatusText || 'unknown'}"`)
  }
  if (status === 'timeout') {
    errors.push('Antigravity was still running when the wait budget expired; stop the job or continue it with a follow-up.')
  }
  for (const line of stderr) {
    const message = clip(line, MAX_ERROR_CHARS)
    if (!message) continue
    if (/^\s*(fetching|loading|starting)\b/i.test(message)) continue
    if (!errors.includes(message)) errors.push(message)
    if (errors.length >= MAX_ERROR_ITEMS) break
  }

  let summary = response || lastAgentText || textOf(data.result_summary)
  if (!summary) {
    summary = denied.length > 0
      ? `Antigravity could not complete the run: permission denied for ${denied.join(', ')}.`
      : `Antigravity finished with status "${bridgeStatusText || 'unknown'}" and no textual response.`
  }

  const evidence = []
  const bridgeJob = textOf(data.job_id)
  if (bridgeJob) evidence.push(`bridge job: ${bridgeJob}`)
  const transcriptConversation = textOf(data.conversation_id) || resultConversationId || conversationId
  if (transcriptConversation) evidence.push(`conversation: ${transcriptConversation}`)
  if (bridgeStatusText) evidence.push(`bridge status: ${bridgeStatusText}`)
  const exitCode = data.exit_code === null || data.exit_code === undefined ? undefined : Number(data.exit_code)
  if (exitCode !== undefined && Number.isFinite(exitCode)) evidence.push(`exit code: ${exitCode}`)
  const model = textOf(data.model)
  const reasoning = textOf(data.reasoning_level)
  if (model) evidence.push(`model: ${model}${reasoning ? ` (${reasoning})` : ''}`)
  const eventsCount = Number(data.events_count)
  if (Number.isFinite(eventsCount) && eventsCount > 0) evidence.push(`stream events: ${eventsCount}`)
  if (toolNames.length > 0) evidence.push(`tools: ${toolNames.join(', ')}`)
  const stdoutLog = textOf(data.stdout_log)
  if (stdoutLog) evidence.push(`transcript: ${stdoutLog}`)
  const stderrLog = textOf(data.stderr_log)
  if (stderrLog && (status === 'failed' || status === 'blocked')) evidence.push(`stderr: ${stderrLog}`)

  return {
    status,
    summary: clip(summary, MAX_SUMMARY_CHARS),
    artifacts: [],
    evidence: evidence.slice(0, MAX_EVIDENCE_ITEMS).map((entry) => clip(entry, MAX_EVIDENCE_CHARS)),
    errors: errors.slice(0, MAX_ERROR_ITEMS).map((entry) => clip(entry, MAX_ERROR_CHARS)),
    jobId: bridgeJob,
    conversationId: transcriptConversation,
    project: textOf(data.project),
    bridge: {
      status: bridgeStatusText,
      resultStatus,
      exitCode: exitCode ?? null,
      model,
      reasoningLevel: reasoning,
      eventsCount: Number.isFinite(eventsCount) ? eventsCount : 0,
      tools: toolNames.slice(0, 20),
      stdoutLog,
      stderrLog,
    },
  }
}

/** Normalize one artifact entry; invalid entries are dropped. */
function normalizeArtifact(value) {
  if (typeof value === 'string') {
    const path = textOf(value)
    return path ? { path: clip(path, MAX_ARTIFACT_PATH_CHARS), description: '' } : undefined
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const path = textOf(value.path) || textOf(value.file) || textOf(value.uri)
  if (!path) return undefined
  return {
    path: clip(path, MAX_ARTIFACT_PATH_CHARS),
    description: clip(textOf(value.description) || textOf(value.label), MAX_ARTIFACT_DESCRIPTION_CHARS),
  }
}

/** Normalize one evidence/error entry; objects become a compact one-liner. */
function normalizeNote(value) {
  if (typeof value === 'string') return clip(value, MAX_EVIDENCE_CHARS)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
  const message = textOf(value.message) || textOf(value.text) || textOf(value.summary) || textOf(value.description)
  if (message) return clip(message, MAX_EVIDENCE_CHARS)
  try {
    return clip(JSON.stringify(value), MAX_EVIDENCE_CHARS)
  } catch {
    return ''
  }
}

/** Normalize a status alias to the result vocabulary. */
function normalizeStatus(value) {
  switch (textOf(value).toLowerCase()) {
    case 'completed':
    case 'complete':
    case 'success':
    case 'succeeded':
    case 'ok':
      return 'completed'
    case 'blocked':
    case 'denied':
    case 'needs_input':
      return 'blocked'
    case 'failed':
    case 'failure':
    case 'error':
      return 'failed'
    case 'timeout':
    case 'timed_out':
    case 'running':
      return 'timeout'
    case 'stopped':
    case 'cancelled':
    case 'canceled':
      return 'stopped'
    default:
      return ''
  }
}

/**
 * Normalize one Antigravity result.
 *
 * A worker may pass a summary and status directly, the raw bridge status, or
 * both. The bridge status supplies the final response, denial metadata,
 * transcript paths, and conversation id when present; explicit fields win.
 * Throws only when no usable status or summary can be established.
 *
 * @param {object} input worker/tool arguments.
 * @returns {{
 *   ok: boolean, status: string, summary: string,
 *   artifacts: Array<{path: string, description: string}>,
 *   evidence: string[], errors: string[],
 *   jobId: string, conversationId: string, project: string,
 *   bridge?: ReturnType<typeof bridgeOutcome>['bridge']
 * }}
 */
export function normalizeAntigravityResult(input = {}) {
  const value = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const hasBridgeStatus = value.bridge_status !== null && typeof value.bridge_status === 'object' && !Array.isArray(value.bridge_status)
  const fromBridge = bridgeOutcome(hasBridgeStatus ? value.bridge_status : undefined)
  const explicitStatus = normalizeStatus(value.status)
  const status = explicitStatus || (hasBridgeStatus ? fromBridge.status : '')
  if (!status) throw new Error('Antigravity result status is required (completed, blocked, failed, timeout, or stopped)')

  const summary = clip(textOf(value.summary) || (hasBridgeStatus ? fromBridge.summary : ''), MAX_SUMMARY_CHARS)
  if (!summary) throw new Error('Antigravity result summary is required')

  const artifacts = []
  const seenPaths = new Set()
  for (const entry of Array.isArray(value.artifacts) ? value.artifacts : []) {
    const artifact = normalizeArtifact(entry)
    if (!artifact || seenPaths.has(artifact.path)) continue
    seenPaths.add(artifact.path)
    artifacts.push(artifact)
    if (artifacts.length >= MAX_ARTIFACTS) break
  }

  const evidence = []
  const seenEvidence = new Set()
  for (const entry of [fromBridge.evidence, Array.isArray(value.evidence) ? value.evidence : []].flat()) {
    const note = normalizeNote(entry)
    if (!note || seenEvidence.has(note)) continue
    seenEvidence.add(note)
    evidence.push(note)
    if (evidence.length >= MAX_EVIDENCE_ITEMS) break
  }

  const errors = []
  const seenErrors = new Set()
  for (const entry of [fromBridge.errors, Array.isArray(value.errors) ? value.errors : []].flat()) {
    const note = normalizeNote(entry)
    if (!note || seenErrors.has(note)) continue
    seenErrors.add(note)
    errors.push(note)
    if (errors.length >= MAX_ERROR_ITEMS) break
  }
  if (status !== 'completed' && errors.length === 0) {
    errors.push(`Antigravity result reported status "${status}" without a specific error.`)
  }

  return {
    ok: status === 'completed',
    status,
    summary,
    artifacts,
    evidence,
    errors,
    jobId: textOf(value.job_id) || fromBridge.jobId,
    conversationId: textOf(value.conversation_id) || fromBridge.conversationId,
    project: textOf(value.project) || fromBridge.project,
    ...(hasBridgeStatus ? { bridge: fromBridge.bridge } : {}),
  }
}

/**
 * Register the bridge MCP server with the Host's MCP manager.
 *
 * `mcpManager` is optional: a profile without the manager keeps the plugin
 * working, and the caller logs the reason. A server the profile already
 * configures (or another plugin registers) is never overridden, so the runtime
 * registration cannot collide with a static `servers` entry.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @returns {{registered: boolean, reason: string, dispose?: () => void}}
 */
export function registerAntigravityBridge(ctx) {
  const manager = ctx?.get?.('mcpManager')
  if (!manager || typeof manager.register !== 'function') {
    return { registered: false, reason: 'mcp-manager is not mounted in this profile' }
  }
  let existing = []
  try {
    existing = typeof manager.list === 'function' ? manager.list() : []
  } catch {
    existing = []
  }
  if (Array.isArray(existing) && existing.some((server) => server && server.name === BRIDGE_SERVER_NAME)) {
    return { registered: false, reason: `MCP server "${BRIDGE_SERVER_NAME}" is already configured` }
  }
  const dispose = manager.register(BRIDGE_SERVER_NAME, bridgeMcpConfig())
  return { registered: true, reason: `registered "${BRIDGE_SERVER_NAME}"`, dispose: typeof dispose === 'function' ? dispose : undefined }
}

/** Normalize a dispatch's worker-kind argument; an omitted value means standard. */
export function normalizeWorkerKind(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (text === '' || text === STANDARD_WORKER_KIND) return STANDARD_WORKER_KIND
  if (text === ANTIGRAVITY_WORKER_KIND) return ANTIGRAVITY_WORKER_KIND
  throw new Error(`Unknown worker_kind "${value}". Expected one of: ${WORKER_KINDS.join(', ')}.`)
}
