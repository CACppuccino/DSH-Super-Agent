/** Tests for the Antigravity bridge wiring, worker kind, and result normalization. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, test } from 'node:test'
import {
  ANTIGRAVITY_PROMPT,
  ANTIGRAVITY_RESULT_SCHEMA,
  ANTIGRAVITY_WORKER_KIND,
  BRIDGE_ARGS,
  BRIDGE_COMMAND,
  BRIDGE_SERVER_NAME,
  BRIDGE_STATE_DIR,
  BRIDGE_TOOLS,
  bridgeMcpConfig,
  bridgeOutcome,
  normalizeAntigravityResult,
  normalizeWorkerKind,
  registerAntigravityBridge,
  STANDARD_WORKER_KIND,
} from '../lib/antigravity.js'
import { ANTIGRAVITY_DENY, Orchestrator, workerKindOf, WORKER_PROMPT } from '../lib/orchestrator.js'
import { normalizeState, StateStore } from '../lib/state.js'
import { FakeHost } from './fakes.js'

const dirs = []
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop(), { recursive: true, force: true })
})

async function tempDir(prefix = 'dsh-super-agent-agy-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const jsonLines = (events) => events.map((event) => JSON.stringify(event))

/** A realistic `agy --output-format stream-json` tail captured from a probe. */
function streamTail({ response = 'PROBE_OK\n', denied = [], resultStatus = 'SUCCESS' } = {}) {
  return jsonLines([
    { event: 'init', init: { conversation_id: 'conv-test-1' } },
    { event: 'step_update', step_update: { conversation_id: 'conv-test-1', step_index: 0, state: 'DONE', step_type: 'user_input' } },
    { event: 'step_update', step_update: { conversation_id: 'conv-test-1', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'partial ' } },
    { event: 'step_update', step_update: { conversation_id: 'conv-test-1', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'answer' } },
    { event: 'result', result: { conversation_id: 'conv-test-1', status: resultStatus, response, ...(denied.length > 0 ? { denied_actions: denied } : {}) } },
  ])
}

function bridgeStatus(overrides = {}) {
  return {
    job_id: 'agy-20261124-111000-abc123',
    status: 'completed',
    conversation_id: 'conv-test-1',
    project: '/Users/mike/Projects/tun-gateway',
    model: 'gemini-4-hydrogen',
    reasoning_level: 'medium',
    exit_code: 0,
    events_count: 5,
    stdout_log: '/Users/mike/.antigravity-bridge/logs/agy-20261124-111000-abc123.stdout.jsonl',
    stderr_log: '/Users/mike/.antigravity-bridge/logs/agy-20261124-111000-abc123.stderr.log',
    stdout_tail: streamTail(),
    stderr_tail: [],
    ...overrides,
  }
}

async function setup() {
  const stateDir = await tempDir()
  const host = new FakeHost()
  const store = new StateStore(join(stateDir, 'state.json'))
  const orchestrator = new Orchestrator({ ctx: host, store, stateDir, now: () => Date.now() })
  await orchestrator.load()
  const state = await orchestrator.bootstrap()
  const superConversation = state.conversations.find((conversation) => conversation.kind === 'super')
  return { stateDir, host, store, orchestrator, superConversation, superAgent: host.get(superConversation.id) }
}

test('the bridge descriptor pins the installed command, args, namespace, and child environment', () => {
  assert.equal(BRIDGE_SERVER_NAME, 'antigravity-bridge')
  assert.equal(BRIDGE_COMMAND, '/Users/mike/Projects/QuantResearch/tools/antigravity_bridge/agy-bridge')
  assert.deepEqual(BRIDGE_ARGS, ['mcp'])
  const config = bridgeMcpConfig()
  assert.equal(config.transport, 'stdio')
  assert.equal(config.command, BRIDGE_COMMAND)
  assert.deepEqual(config.args, ['mcp'])
  assert.equal(config.env.AGY_BIN, '/Users/mike/.local/bin/agy')
  assert.equal(config.env.AGY_BRIDGE_STATE_DIR, BRIDGE_STATE_DIR)
  assert.equal(config.toolCallTimeoutMs, 240_000)
  // Each registration must receive its own mutable entry: the mcp-manager
  // schema normalizes args/env in place and a frozen object throws.
  assert.notEqual(bridgeMcpConfig().env, bridgeMcpConfig().env)
  assert.equal(Object.isFrozen(bridgeMcpConfig().env), false)
  // Every public MCP tool name must survive the Harness 64-character function name budget.
  for (const name of Object.values(BRIDGE_TOOLS)) {
    assert.ok(name.startsWith(`mcp__${BRIDGE_SERVER_NAME}__`), name)
    assert.ok(name.length <= 64, `${name} is ${name.length} chars`)
  }
})

test('mcp-manager wiring is optional, collision-safe, and forwards disposal', () => {
  const missing = registerAntigravityBridge({ get: () => undefined })
  assert.equal(missing.registered, false)
  assert.match(missing.reason, /mcp-manager/)

  const calls = []
  let disposed = 0
  const manager = {
    list: () => [{ name: BRIDGE_SERVER_NAME, configured: true, status: { state: 'ready' } }],
    register: (name, config) => {
      calls.push({ name, config })
      return () => { disposed += 1 }
    },
  }
  const existing = registerAntigravityBridge({ get: (key) => (key === 'mcpManager' ? manager : undefined) })
  assert.equal(existing.registered, false)
  assert.equal(calls.length, 0)

  const fresh = {
    list: () => [],
    register: (name, config) => {
      calls.push({ name, config })
      return () => { disposed += 1 }
    },
  }
  const registered = registerAntigravityBridge({ get: (key) => (key === 'mcpManager' ? fresh : undefined) })
  assert.equal(registered.registered, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, BRIDGE_SERVER_NAME)
  assert.deepEqual(calls[0].config.args, ['mcp'])
  assert.equal(calls[0].config.command, BRIDGE_COMMAND)
  registered.dispose()
  assert.equal(disposed, 1)
})

test('the bridge stdio server answers initialize and lists its six tools', { skip: !existsSync(BRIDGE_COMMAND) }, async () => {
  const stateDir = await tempDir('agy-bridge-mcp-')
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  ]
  const result = await new Promise((resolve, reject) => {
    const child = spawn(BRIDGE_COMMAND, ['mcp'], {
      env: { ...process.env, AGY_BRIDGE_STATE_DIR: stateDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('bridge MCP handshake timed out'))
    }, 15_000)
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }) })
    child.stdin.write(`${requests.map((request) => JSON.stringify(request)).join('\n')}\n`)
    child.stdin.end()
  })
  assert.equal(result.code, 0, result.stderr)
  const responses = result.stdout.trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(responses.length, 2)
  assert.equal(responses[0].result.protocolVersion, '2024-11-05')
  assert.equal(responses[0].result.serverInfo.name, 'antigravity-bridge')
  const names = responses[1].result.tools.map((tool) => tool.name).sort()
  assert.deepEqual(names, [
    'antigravity_continue_conversation',
    'antigravity_get_status',
    'antigravity_list_conversations',
    'antigravity_list_models',
    'antigravity_start_conversation',
    'antigravity_stop_conversation',
  ])
})

test('bridgeOutcome reads the real agy stream envelope, not the bridge summary field', () => {
  const completed = bridgeOutcome(bridgeStatus())
  assert.equal(completed.status, 'completed')
  assert.equal(completed.summary, 'PROBE_OK')
  assert.equal(completed.conversationId, 'conv-test-1')
  assert.equal(completed.jobId, 'agy-20261124-111000-abc123')
  assert.deepEqual(completed.errors, [])
  assert.ok(completed.evidence.some((entry) => entry === 'bridge job: agy-20261124-111000-abc123'))
  assert.ok(completed.evidence.some((entry) => entry === 'transcript: /Users/mike/.antigravity-bridge/logs/agy-20261124-111000-abc123.stdout.jsonl'))
  assert.equal(completed.bridge.exitCode, 0)
  assert.equal(completed.bridge.model, 'gemini-4-hydrogen')
})

test('bridgeOutcome marks denied headless actions as blocked with a permission error', () => {
  const denied = bridgeOutcome(bridgeStatus({
    status: 'completed',
    stdout_tail: jsonLines([
      { event: 'init', init: { conversation_id: 'conv-denied' } },
      { event: 'result', result: { conversation_id: 'conv-denied', status: 'SUCCESS', response: '', denied_actions: [{ action: 'write_file', display_name: 'Edit' }] } },
    ]),
  }))
  assert.equal(denied.status, 'blocked')
  assert.match(denied.summary, /permission denied/i)
  assert.ok(denied.errors.some((entry) => /write_file/.test(entry)))
})

test('bridgeOutcome maps a failed job and its stderr to a failed result', () => {
  const failed = bridgeOutcome(bridgeStatus({
    status: 'failed',
    exit_code: 1,
    stdout_tail: streamTail({ response: '', resultStatus: 'FAILED' }),
    stderr_tail: ['jetski: no output produced — permission denied'],
  }))
  assert.equal(failed.status, 'failed')
  assert.ok(failed.errors.some((entry) => /jestki|no output produced|permission denied/i.test(entry)))
  assert.ok(failed.evidence.some((entry) => entry === 'exit code: 1'))
})

test('bridgeOutcome maps a still-running job to timeout instead of a false success', () => {
  const running = bridgeOutcome(bridgeStatus({ status: 'running', exit_code: null, stdout_tail: streamTail({ response: '' }) }))
  assert.equal(running.status, 'timeout')
  assert.ok(running.errors.some((entry) => /still running|wait budget/i.test(entry)))
})

test('normalizeAntigravityResult prefers explicit fields and dedupes artifacts/evidence/errors', () => {
  const normalized = normalizeAntigravityResult({
    status: 'completed',
    summary: 'Three bullets about the README.',
    artifacts: ['/tmp/report.md', { path: '/tmp/report.md', description: 'duplicate' }, { path: '/tmp/list.txt', description: 'file list' }, { description: 'no path' }],
    evidence: ['job e2e', 'job e2e', 'conversation conv-test-1'],
    errors: ['note only', 'note only'],
    bridge_status: bridgeStatus(),
  })
  assert.equal(normalized.ok, true)
  assert.equal(normalized.status, 'completed')
  assert.equal(normalized.summary, 'Three bullets about the README.')
  assert.deepEqual(normalized.artifacts, [
    { path: '/tmp/report.md', description: '' },
    { path: '/tmp/list.txt', description: 'file list' },
  ])
  assert.ok(normalized.evidence.includes('job e2e'))
  assert.equal(normalized.evidence.filter((entry) => entry === 'job e2e').length, 1)
  assert.equal(normalized.errors.length, 1)
  assert.equal(normalized.jobId, 'agy-20261124-111000-abc123')
})

test('normalizeAntigravityResult accepts aliases and rejects missing status/summary', () => {
  const success = normalizeAntigravityResult({ status: 'success', summary: 'done' })
  assert.equal(success.status, 'completed')
  assert.equal(success.ok, true)

  assert.throws(() => normalizeAntigravityResult({ summary: 'no status' }), /status is required/i)
  assert.throws(() => normalizeAntigravityResult({ status: 'completed' }), /summary is required/i)
  assert.throws(() => normalizeAntigravityResult({ status: 'exploded', summary: 'x' }), /status is required/i)

  const blocked = normalizeAntigravityResult({ status: 'blocked', summary: 'needs approval' })
  assert.equal(blocked.ok, false)
  assert.ok(blocked.errors.length > 0)
})

test('normalizeWorkerKind defaults to standard and rejects unknown kinds', () => {
  assert.equal(normalizeWorkerKind(undefined), STANDARD_WORKER_KIND)
  assert.equal(normalizeWorkerKind(''), STANDARD_WORKER_KIND)
  assert.equal(normalizeWorkerKind('ANTIGRAVITY'), ANTIGRAVITY_WORKER_KIND)
  assert.throws(() => normalizeWorkerKind('subagent'), /Unknown worker_kind/)
})

test('dispatch creates an Antigravity worker with the bridge prompt, result tool, tag, and host-tool deny policy', async () => {
  const { host, orchestrator, superConversation } = await setup()
  host.presetTools.add(BRIDGE_TOOLS.start)
  host.presetTools.add(BRIDGE_TOOLS.status)
  host.presetTools.add('write')
  host.tools = {
    get: (name) => (Object.values(BRIDGE_TOOLS).includes(name) ? { name } : undefined),
  }
  const worker = await orchestrator.dispatchTask({
    parentId: superConversation.id,
    title: 'Summarize tun-gateway docs',
    prompt: 'List the files in /Users/mike/Projects/tun-gateway/docs and summarize the README in 3 bullets. Read-only.',
    workerKind: 'antigravity',
  })
  assert.equal(worker.worker_kind, ANTIGRAVITY_WORKER_KIND)
  assert.equal(worker.bridge_ready, true)
  assert.equal(worker.workerKind, ANTIGRAVITY_WORKER_KIND)
  assert.deepEqual(worker.tags, ['antigravity'])

  const agent = host.get(worker.id)
  assert.equal(agent.sections[0].text, ANTIGRAVITY_PROMPT)
  assert.notEqual(agent.sections[0].text, WORKER_PROMPT)
  assert.ok(agent.tools.has('superagent_report_progress'))
  assert.ok(agent.tools.has('superagent_antigravity_result'))
  assert.equal(agent.tools.get('superagent_antigravity_result').parameters, ANTIGRAVITY_RESULT_SCHEMA)
  assert.ok(agent.restrictions.some((restriction) => restriction.deny?.includes('bash')))
  assert.ok(agent.restrictions.some((restriction) => restriction.deny?.includes('write')))
  assert.equal(agent.restrictions.some((restriction) => restriction.deny?.includes(BRIDGE_TOOLS.start)), false)
  assert.ok(agent.inbox.some((message) => /superagent_antigravity_result/.test(message.content[0].text)))
  assert.ok(agent.inbox.some((message) => message.content[0].text.includes(BRIDGE_TOOLS.start)))
})

test('a standard worker keeps the historical prompt and exposes no Antigravity result tool', async () => {
  const { host, orchestrator, superConversation } = await setup()
  const worker = await orchestrator.dispatchTask({
    parentId: superConversation.id,
    title: 'Normal worker',
    prompt: 'Inspect the repo.',
  })
  assert.equal(worker.workerKind, STANDARD_WORKER_KIND)
  assert.deepEqual(worker.tags, [])
  const agent = host.get(worker.id)
  assert.equal(agent.sections[0].text, WORKER_PROMPT)
  assert.equal(agent.tools.has('superagent_antigravity_result'), false)
  assert.deepEqual(workerKindOf(worker), STANDARD_WORKER_KIND)
})

test('a recorded Antigravity result updates the worker, is persisted, surfaces, and relays exactly one notice', async () => {
  const { host, store, orchestrator, superConversation } = await setup()
  const worker = await orchestrator.dispatchTask({
    parentId: superConversation.id,
    title: 'Antigravity result test',
    prompt: 'Summarize docs.',
    workerKind: 'antigravity',
  })
  const parent = host.get(superConversation.id)
  const noticesBefore = parent.inbox.length
  const recorded = await orchestrator.recordAntigravityResult({
    workerId: worker.id,
    status: 'completed',
    summary: 'The docs README describes the gateway.',
    artifacts: [{ path: '/Users/mike/Projects/tun-gateway/docs/report.md', description: 'summary' }],
    evidence: ['job agy-test', 'conversation conv-test-1'],
    errors: [],
    jobId: 'agy-test',
    conversationId: 'conv-test-1',
    project: '/Users/mike/Projects/tun-gateway',
    bridgeStatus: bridgeStatus(),
  })
  assert.equal(recorded.ok, true)
  assert.equal(recorded.result.status, 'completed')
  assert.equal(parent.inbox.length, noticesBefore + 1)
  assert.match(parent.inbox.at(-1).content[0].text, /status completed/)
  assert.match(parent.inbox.at(-1).content[0].text, /report\.md/)

  const stored = store.conversation(worker.id)
  assert.equal(stored.status, 'waiting')
  assert.equal(stored.antigravityResult.status, 'completed')
  assert.equal(stored.lastMessage, 'Antigravity completed: The docs README describes the gateway.')

  const output = orchestrator.workerOutput({ workerId: worker.id })
  assert.equal(output.worker.workerKind, ANTIGRAVITY_WORKER_KIND)
  assert.equal(output.antigravity_result.status, 'completed')

  // The turn-end notice must not duplicate the structured result notice.
  await orchestrator.onSessionEvent(
    { id: worker.id, snapshotEvents: () => [] },
    { type: 'turn/end', data: { turn: 1 } },
  )
  assert.equal(parent.inbox.length, noticesBefore + 1)
  assert.equal(store.conversation(worker.id).status, 'waiting')

  // The result survives a cold reload with its worker kind.
  const reloaded = new StateStore(join(orchestrator.stateDir, 'state.json'))
  await reloaded.load()
  assert.equal(reloaded.conversation(worker.id).workerKind, ANTIGRAVITY_WORKER_KIND)
  assert.equal(reloaded.conversation(worker.id).antigravityResult.summary, 'The docs README describes the gateway.')
})

test('blocked and timeout results map to needs_input and failed worker statuses', async () => {
  const { store, orchestrator, superConversation } = await setup()
  const worker = await orchestrator.dispatchTask({
    parentId: superConversation.id,
    title: 'Blocked run',
    prompt: 'Try a write without approval.',
    workerKind: 'antigravity',
  })
  await orchestrator.recordAntigravityResult({
    workerId: worker.id,
    status: 'blocked',
    summary: 'write_file was denied',
    errors: ['permission denied: write_file'],
  })
  assert.equal(store.conversation(worker.id).status, 'needs_input')

  await orchestrator.recordAntigravityResult({
    workerId: worker.id,
    status: 'timeout',
    summary: 'still running',
    errors: ['wait budget expired'],
  })
  assert.equal(store.conversation(worker.id).status, 'failed')
  assert.equal(store.conversation(worker.id).antigravityResult.status, 'timeout')
})

test('the Antigravity result tool and guard are scoped to Antigravity workers', async () => {
  const { host, orchestrator, superConversation } = await setup()
  const standard = await orchestrator.dispatchTask({
    parentId: superConversation.id,
    title: 'Standard run',
    prompt: 'Do host work.',
  })
  await assert.rejects(
    () => orchestrator.recordAntigravityResult({ workerId: standard.id, status: 'completed', summary: 'no' }),
    /only available to Antigravity workers/,
  )
  const worker = await orchestrator.dispatchTask({
    parentId: superConversation.id,
    title: 'Antigravity guard',
    prompt: 'Do bridge work.',
    workerKind: 'antigravity',
  })
  const agent = host.get(worker.id)
  assert.match(orchestrator.deniedToolReason({ name: 'bash', agent }), new RegExp(BRIDGE_SERVER_NAME))
  assert.match(orchestrator.deniedToolReason({ name: 'write', agent }), new RegExp(BRIDGE_SERVER_NAME))
  assert.equal(orchestrator.deniedToolReason({ name: BRIDGE_TOOLS.start, agent }), undefined)
  // Standard workers are full-access; only the question-card tool is denied.
  assert.equal(orchestrator.deniedToolReason({ name: 'bash', agent: host.get(standard.id) }), undefined)
})

test('normalizeState defaults legacy workers to standard and trims persisted results', () => {
  const state = normalizeState({
    version: 1,
    conversations: {
      legacy: { id: 'legacy', kind: 'worker', title: 'Old', status: 'waiting' },
      antigravity: {
        id: 'antigravity',
        kind: 'worker',
        workerKind: 'antigravity',
        title: 'Bridge',
        status: 'waiting',
        antigravityResult: {
          status: 'completed',
          summary: 'done',
          artifacts: [{ path: '/tmp/a', description: 'a' }, { description: 'dropped' }],
          evidence: ['job 1'],
          errors: [],
          jobId: 'agy-1',
          bridge: { status: 'completed', tools: ['run_command'] },
        },
      },
    },
  })
  assert.equal(state.conversations.legacy.workerKind, 'standard')
  assert.equal(state.conversations.antigravity.workerKind, 'antigravity')
  assert.deepEqual(state.conversations.antigravity.antigravityResult.artifacts, [{ path: '/tmp/a', description: 'a' }])
  assert.equal(state.conversations.antigravity.antigravityResult.jobId, 'agy-1')
  assert.equal(state.conversations.antigravity.antigravityResult.bridge.tools[0], 'run_command')
})

test('state diagnostics expose the bridge registration outcome for deployment checks', async () => {
  const { orchestrator } = await setup()
  orchestrator.setAntigravityBridge({ registered: true, reason: 'registered "antigravity-bridge"' })
  const state = orchestrator.state()
  assert.deepEqual(state.diagnostics.antigravityBridge, { registered: true, reason: 'registered "antigravity-bridge"' })
  orchestrator.setAntigravityBridge(undefined)
  assert.deepEqual(orchestrator.state().diagnostics.antigravityBridge, { registered: false, reason: '' })
})

test('ANTIGRAVITY_DENY keeps host execution out and the bridge namespace untouched', () => {
  assert.ok(ANTIGRAVITY_DENY.includes('bash'))
  assert.ok(ANTIGRAVITY_DENY.includes('read'))
  assert.ok(ANTIGRAVITY_DENY.includes('write'))
  assert.ok(ANTIGRAVITY_DENY.includes('job_output'))
  assert.ok(ANTIGRAVITY_DENY.includes('todo_write'))
  assert.equal(ANTIGRAVITY_DENY.some((name) => name.startsWith('mcp__')), false)
})
