import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'

/** Load the browser module and return its plugin object. */
async function loadPlugin({ markdown = true, openWidget = false } = {}) {
  const code = await readFile(join(import.meta.dirname, '..', 'client.js'), 'utf8')
  let definition
  const window = { __ModuleLoader__: { load(value) { definition = value } } }
  vm.runInNewContext(code, { window, console, Date, Math, JSON, Array, Object, String, Number, RegExp, Intl }, { filename: 'client.js' })
  assert.ok(definition, 'client.js registered a module')
  assert.equal(definition.id, '@local/dsh-super-agent')
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => [openWidget ? true : typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useMemo: (factory) => factory(),
    useRef: () => ({ current: null }),
    useCallback: (fn) => fn,
    Component: class {
      constructor(props) { this.props = props; this.state = {} }
      setState(value) { this.state = { ...this.state, ...value } }
    },
    Fragment: 'Fragment',
  }
  const MarkdownText = function MarkdownText(props) {
    return { type: 'MarkdownText', props, children: [] }
  }
  const plugin = definition.factory((name) => {
    if (name === 'react') return React
    if (name === '@deepseek-ai/dsh-client-ui-primitives') {
      if (markdown) return { MarkdownText }
      throw new Error('markdown primitive unavailable')
    }
    throw new Error(`unexpected require: ${name}`)
  })
  return plugin
}

/** React children as one flat array, dropping the `false` slots `&&` renders. */
function flattenChildren(node) {
  return (node && Array.isArray(node.children) ? node.children : [])
    .flatMap((child) => (Array.isArray(child) ? child : [child]))
    .filter(Boolean)
}

/** The rail's built-in and contributed sections, in render order. */
function railSectionsOf(rail) {
  return flattenChildren(rail.children[1]).filter((node) => node.props && node.props['data-rail-section'])
}

const event = (type, data, time = 1) => ({ type: 'event', event: { type, data, time, seq: time } })

test('the client registers a main panel and a sidebar entry above Plugins', async () => {
  const plugin = await loadPlugin()
  const registered = []
  const effectCleanups = []
  const ctx = {
    effect(callback) { effectCleanups.push(callback()); return () => {} },
    locale: {
      register(namespace, dictionaries) { registered.push({ kind: 'locale', namespace, dictionaries }) },
      bind() { return (key) => key },
    },
    slots: {
      inject(name, callback) { callback(); return () => {} },
      register(options, component) { registered.push({ kind: 'slot', options, component }); return () => {} },
    },
  }
  plugin.apply(ctx)
  const locale = registered.find((item) => item.kind === 'locale')
  assert.equal(locale.namespace, 'dshSuperAgent')
  assert.ok(locale.dictionaries.zh.title)
  assert.ok(locale.dictionaries.en.title)
  const main = registered.find((item) => item.kind === 'slot' && item.options.name === 'main')
  assert.equal(main.options.key, 'superagent')
  const child = main.options.children['superagent.conversation']
  assert.equal(child.kind, 'single')
  assert.equal(child.scope, 'session')
  const embedded = registered.find((item) => item.kind === 'slot' && item.options.name === 'superagent.conversation')
  assert.ok(embedded, 'the embedded stock conversation slot is registered')
  assert.equal(typeof embedded.component, 'function')
  const sidebar = registered.find((item) => item.kind === 'slot' && item.options.name === 'sidebar.panellist')
  assert.equal(sidebar.options.id, 'superagent')
  assert.equal(sidebar.options.order, -10)
  assert.equal(sidebar.options.label(), 'title')
  assert.equal(typeof sidebar.component, 'function')
})

test('every locale has the same visible keys', async () => {
  const plugin = await loadPlugin()
  const { zh, en } = plugin.__internals.DICT
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const [key, value] of Object.entries(zh)) assert.equal(typeof value, 'string', key)
})

test('message text extraction ignores non-text blocks', async () => {
  const plugin = await loadPlugin()
  const { textOfMessage } = plugin.__internals
  assert.equal(textOfMessage({ content: [{ type: 'text', text: 'a' }, { type: 'tool-call', name: 'x' }, { type: 'text', text: 'b' }] }), 'a\nb')
  assert.equal(textOfMessage(undefined), '')
})

test('transcriptRows turns events into user, notice, assistant, tool, and error rows', async () => {
  const plugin = await loadPlugin()
  const { transcriptRows } = plugin.__internals
  const entries = [
    event('system/message', { message: { content: [{ type: 'text', text: 'system' }] } }),
    event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }, 2),
    event('user/message', { source: { kind: 'plugin', plugin: 'dsh-super-agent', form: 'notice', summary: 'Worker finished' }, content: [{ type: 'text', text: 'done' }] }, 3),
    event('assistant/message', { message: { content: [{ type: 'text', text: 'on it' }] } }, 4),
    event('tool/call', { callId: 'c1', name: 'superagent_dispatch_task', arguments: JSON.stringify({ title: 'Write hello', workspace: '/tmp/x' }) }, 5),
    event('tool/result', { message: { toolCallId: 'c1', content: [{ type: 'text', text: '{"ok":true}' }] } }, 6),
    event('turn/end', { reason: { kind: 'error', error: { message: 'boom' } } }, 7),
    event('turn/end', { reason: { kind: 'aborted' } }, 8),
  ]
  const rows = transcriptRows(entries, (key) => key === 'failedTurn' ? 'failed' : key === 'stoppedTurn' ? 'stopped' : key)
  assert.deepEqual(Array.from(rows, (row) => row.kind), ['user', 'notice', 'assistant', 'tool', 'error', 'notice'])
  assert.equal(rows[0].text, 'hello')
  assert.equal(rows[1].summary, 'Worker finished')
  assert.equal(rows[2].text, 'on it')
  assert.equal(rows[3].name, 'superagent_dispatch_task')
  assert.match(rows[3].detail, /Write hello/)
  assert.equal(rows[3].status, 'done')
  assert.equal(rows[3].output, '{"ok":true}')
  assert.equal(rows[4].text, 'boom')
  assert.equal(rows[5].summary, 'stopped')
})

test('history groups workers under their parent and keeps orphans separate', async () => {
  const plugin = await loadPlugin()
  const { groupConversations } = plugin.__internals
  const conversations = [
    { id: 's1', kind: 'super', updatedAt: 10 },
    { id: 's2', kind: 'super', updatedAt: 20 },
    { id: 'w1', kind: 'worker', parentId: 's1', updatedAt: 30 },
    { id: 'w2', kind: 'worker', parentId: 's1', updatedAt: 40 },
    { id: 'w3', kind: 'worker', parentId: 'missing', updatedAt: 50 },
  ]
  const { groups, orphans } = groupConversations(conversations)
  assert.deepEqual(groups.map((group) => group.parent.id), ['s2', 's1'])
  assert.deepEqual(groups[0].workers, [])
  assert.deepEqual(groups[1].workers.map((worker) => worker.id), ['w2', 'w1'])
  assert.deepEqual(orphans.map((worker) => worker.id), ['w3'])
})

test('usage formatting is compact, currency-aware, and honest about missing data', async () => {
  const plugin = await loadPlugin()
  const { formatTokens, formatWallet, balanceText, totalUsageTokens, usageKeyRows, usageBreakdown } = plugin.__internals

  assert.equal(formatTokens(0), '0')
  assert.equal(formatTokens(942), '942')
  assert.equal(formatTokens(12_345), '12.3k')
  assert.equal(formatTokens(4_500_000), '4.5M')
  assert.equal(formatTokens(2_000_000_000), '2B')

  assert.equal(formatWallet({ currency: 'CNY', balance: '12.34' }), '¥12.34')
  assert.equal(formatWallet({ currency: 'USD', balance: '1200.5' }), '$1,200.50')
  assert.equal(formatWallet({ currency: 'EUR', balance: '3' }), 'EUR 3.00')
  assert.equal(formatWallet(null), '—')

  assert.equal(balanceText(undefined), '—')
  assert.equal(balanceText({ status: 'signed-out' }), '—')
  assert.equal(balanceText({ status: 'failed' }), '—')
  assert.equal(balanceText({ status: 'ready', wallets: [] }), '—')
  assert.equal(balanceText({ status: 'ready', wallets: [{ currency: 'CNY', balance: '12.34' }] }), '¥12.34')

  assert.equal(totalUsageTokens(undefined), 0)
  assert.equal(totalUsageTokens({ status: 'failed' }), 0)
  assert.equal(totalUsageTokens({ status: 'ready', totalTokens: 0, keys: [{ totalTokens: 7 }, { totalTokens: 5 }] }), 12)

  const rows = usageKeyRows({
    status: 'ready',
    keys: [
      { provider: 'small', totalTokens: 5, requests: 1, inputTokens: 5 },
      { provider: 'large', providerName: 'DeepSeek', kind: 'account', totalTokens: 50, requests: 2, inputTokens: 25, outputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ],
  })
  assert.deepEqual(rows.map((row) => row.provider), ['large', 'small'])
  assert.equal(rows[0].kind, 'account')
  assert.equal(rows[0].providerName, 'DeepSeek')

  const t = (key, values) => values && values.count !== undefined ? `${key}:${values.count}` : key
  assert.equal(
    usageBreakdown({ inputTokens: 1200, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 2 }, t),
    'inputTokens 1.2k · outputTokens 300 · usageRequests:2',
  )
})

test('platform spend rows keep only names, opaque ids, and amounts', async () => {
  const plugin = await loadPlugin()
  const { formatMoney, platformRows, platformTotal } = plugin.__internals
  assert.equal(formatMoney(1.7, 'CNY'), '¥1.70')
  assert.equal(formatMoney(2, 'USD'), '$2.00')
  assert.equal(formatMoney(3, 'EUR'), 'EUR 3.00')
  assert.equal(formatMoney(null, 'CNY'), '—')

  const platform = {
    status: 'ready',
    totals: [
      { currency: 'CNY', cost: 3.7 },
      { currency: 'USD', cost: 0.5 },
    ],
    keys: [
      { id: 'b', label: 'Laptop', keyType: 'NORMAL', currency: 'CNY', cost: 2, models: ['deepseek-flash'], sensitive_id: 'sk-secret' },
      { id: 'a', label: 'Harness', keyType: 'DSH', currency: 'CNY', cost: 1.7, models: ['deepseek-flash'] },
    ],
  }
  const rows = platformRows(platform)
  assert.deepEqual(rows.map((row) => row.label), ['Laptop', 'Harness'])
  assert.equal(Object.hasOwn(rows[0], 'sensitive_id'), false)
  const total = platformTotal(platform)
  assert.equal(total.currency, 'CNY')
  assert.equal(total.cost, 3.7)
  assert.equal(platformTotal({ status: 'ready', totals: [], keys: [{ id: 'x', currency: 'USD', cost: 1 }] }).currency, 'USD')
  assert.equal(platformTotal({ status: 'signed-out' }), undefined)

  assert.deepEqual(platformRows({ status: 'ready', keys: [], totals: [] }), [])
  assert.equal(platformRows({ status: 'ready', keys: [{ id: 'one', label: 'Only', currency: 'CNY', cost: 1 }], totals: [] }).length, 1)
  assert.equal(platformRows({ status: 'ready', keys: [
    { id: '1', label: 'A', currency: 'CNY', cost: 1 },
    { id: '2', label: 'B', currency: 'CNY', cost: 2 },
    { id: '3', label: 'C', currency: 'CNY', cost: 3 },
  ], totals: [] }).length, 3)
})

test('the usage widget renders em dashes without data and a compact total with data', async () => {
  const plugin = await loadPlugin()
  const { UsageWidget } = plugin.__internals
  const t = (key) => key

  const empty = UsageWidget({ t, usage: { status: 'error', data: undefined }, now: 1 })
  assert.equal(empty.props.className, 'sa-usage')
  assert.equal(empty.children[0].props.className, 'sa-chip sa-usage-chip sa-usage-balance')
  assert.equal(empty.children[0].children[0].children[0], '—')
  assert.equal(empty.children[1].children[1].children[0], '—')

  const ready = UsageWidget({
    t,
    now: 2,
    usage: {
      status: 'ready',
      data: {
        balance: { status: 'ready', wallets: [{ currency: 'CNY', balance: '12.34' }], bonusWallets: [], fetchedAt: 1 },
        usage: { status: 'ready', totalTokens: 1500, keys: [{ provider: 'deepseek-official', providerName: 'DeepSeek', kind: 'api-key', totalTokens: 1500 }] },
        platform: {
          status: 'ready',
          totals: [{ currency: 'CNY', cost: 3.73 }],
          keys: [{ id: 'k', label: 'Harness', keyType: 'DSH', currency: 'CNY', cost: 3.73, models: ['deepseek-flash'] }],
        },
        generatedAt: 2,
      },
    },
  })
  assert.equal(ready.children[0].children[0].children[0], '¥12.34')
  assert.equal(ready.children[1].children[0].children[0], 'today')
  assert.equal(ready.children[1].children[1].children[0], '¥3.73')

  const tokensOnly = UsageWidget({
    t,
    now: 2,
    usage: {
      status: 'ready',
      data: {
        balance: { status: 'failed', wallets: [], bonusWallets: [], fetchedAt: 1 },
        usage: { status: 'ready', totalTokens: 1500, keys: [] },
        platform: { status: 'unavailable', keys: [], totals: [] },
        generatedAt: 2,
      },
    },
  })
  assert.equal(tokensOnly.children[0].children[0].children[0], '—')
  assert.equal(tokensOnly.children[1].children[0].children[0], 'last24h')
  assert.equal(tokensOnly.children[1].children[1].children[0], '1.5k')
})

test('relative time and tool details are localizable and compact', async () => {
  const plugin = await loadPlugin()
  const { relativeTime, toolDetail, basename } = plugin.__internals
  const t = (key, values) => values && values.count !== undefined ? `${key}:${values.count}` : key
  assert.equal(relativeTime(Date.now(), t, Date.now() + 1000), 'justNow')
  assert.equal(relativeTime(Date.now() - 5 * 60_000, t, Date.now()), 'minutesAgo:5')
  assert.equal(relativeTime(Date.now() - 3 * 3_600_000, t, Date.now()), 'hoursAgo:3')
  assert.equal(toolDetail('superagent_dispatch_task', { title: 'Write hello', workspace: '/tmp/x' }), 'Write hello · /tmp/x')
  assert.equal(toolDetail('superagent_report_progress', { summary: 'Tests pass' }), 'Tests pass')
  assert.equal(basename('/Users/me/Projects/dsh'), 'dsh')
  assert.equal(basename('C:\\Users\\me\\project'), 'project')
})

test('assistant Markdown reuses the stock primitive with localized chrome labels', async () => {
  const plugin = await loadPlugin()
  const { renderMarkdown, markdownLabels } = plugin.__internals
  const t = (key) => key
  const source = '# Title\n\n**bold** and `code`\n\n- one\n- two\n\n[link](https://example.com)\n\n```js\nconst x = 1\n```'
  const element = renderMarkdown(t, source)
  assert.equal(element.type.name, 'MarkdownText')
  assert.equal(element.props.text, source)
  assert.equal(element.props.variant, 'body')
  assert.equal(element.props.streaming, false)
  assert.deepEqual(element.props.labels, markdownLabels(t))
  assert.equal(element.props.labels.code.copyLabel, 'copy')
  assert.equal(element.props.labels.code.copiedLabel, 'copied')
  assert.equal(element.props.labels.code.toolbarLabels.codeLabel, 'codeBlock')
  assert.equal(element.props.labels.footnotes, 'footnotes')
  assert.equal(Object.hasOwn(element.props, 'dangerouslySetInnerHTML'), false)
  assert.equal(renderMarkdown(t, 'progress', { variant: 'compact' }).props.variant, 'compact')
})

test('the Markdown fallback keeps fenced code intact and model text as React children', async () => {
  const plugin = await loadPlugin({ markdown: false })
  assert.equal(plugin.__internals.hasMarkdownRenderer, false)
  const parts = plugin.__internals.renderMarkdown((key) => key, 'before\n```js\n<script>alert(1)</script>\n```\nafter')
  assert.ok(Array.isArray(parts))
  const code = parts.find((part) => part.type === 'pre')
  assert.ok(code)
  assert.equal(code.children[0], '<script>alert(1)</script>')
  assert.equal(Object.hasOwn(code.props, 'dangerouslySetInnerHTML'), false)
  for (const part of parts) assert.equal(Object.hasOwn(part.props || {}, 'dangerouslySetInnerHTML'), false)
})

test('the client has no raw HTML sink for model text', async () => {
  const source = await readFile(join(import.meta.dirname, '..', 'client.js'), 'utf8')
  // Model text never reaches raw HTML: bubbles, notices, and pending cards all
  // render through the stock Markdown primitive, and the imperative sink stays
  // banned everywhere.
  assert.equal(/\.innerHTML\s*=/.test(source), false)
  // The single admitted raw-HTML consumer is the file preview pane, which shows
  // a file's own Markdown rather than model output. Every such value must come
  // from the md-editor renderer or its escaping fallback, never from message
  // content passed straight through.
  const sinks = [...source.matchAll(/dangerouslySetInnerHTML:\s*\{\s*__html:\s*([^}]+?)\}\s*\}/g)]
    .map((match) => match[1])
  assert.ok(sinks.length > 0, 'the preview pane renders Markdown as HTML')
  for (const sink of sinks) assert.match(sink, /(?:markdownHtmlOf|escapePreview)\(/)
  assert.match(source, /require\('@deepseek-ai\/dsh-client-ui-primitives'\)/)
})

test('the stock chat flag defaults on and only explicit 0 disables it', async () => {
  const plugin = await loadPlugin()
  const { resolveStockChatFlag, STOCK_CHAT_KEY } = plugin.__internals
  assert.equal(STOCK_CHAT_KEY, 'dsh-super-agent:stock-chat')
  assert.equal(resolveStockChatFlag(null), true)
  assert.equal(resolveStockChatFlag('1'), true)
  assert.equal(resolveStockChatFlag('0'), false)
})

test('surface selection falls back for workers, loading, and missing stock props', async () => {
  const plugin = await loadPlugin()
  const { selectConversationSurface, SURFACE_STOCK, SURFACE_CUSTOM } = plugin.__internals
  const base = { flag: true, status: 'ready', kind: 'super', sessionId: 's1', chatSessionId: 's1', reference: {}, SessionProvider: () => {}, renderSlot: () => {} }
  assert.equal(selectConversationSurface(base), SURFACE_STOCK)
  assert.equal(selectConversationSurface({ ...base, flag: false }), SURFACE_CUSTOM)
  assert.equal(selectConversationSurface({ ...base, kind: 'worker' }), SURFACE_CUSTOM)
  assert.equal(selectConversationSurface({ ...base, status: 'loading' }), SURFACE_CUSTOM)
  assert.equal(selectConversationSurface({ ...base, status: 'error' }), SURFACE_CUSTOM)
  assert.equal(selectConversationSurface({ ...base, chatSessionId: 's2' }), SURFACE_CUSTOM)
  assert.equal(selectConversationSurface({ ...base, reference: undefined }), SURFACE_CUSTOM)
  assert.equal(selectConversationSurface({ ...base, SessionProvider: undefined }), SURFACE_CUSTOM)
  assert.equal(selectConversationSurface({ ...base, renderSlot: undefined }), SURFACE_CUSTOM)
})

test('worker activity summarizes active workers and latest progress', async () => {
  const plugin = await loadPlugin()
  const { workerActivity, clipText } = plugin.__internals
  const conversations = [
    { id: 's1', kind: 'super', parentId: null },
    { id: 'w1', kind: 'worker', parentId: 's1', title: 'Build', status: 'running', running: true, progress: [{ at: 10, text: 'compiling' }] },
    { id: 'w2', kind: 'worker', parentId: 's1', title: 'Tests', status: 'waiting', progress: [{ at: 20, text: 'all tests passed' }] },
    { id: 'w3', kind: 'worker', parentId: 'other', title: 'Other', status: 'running', running: true, progress: [{ at: 30, text: 'ignore me' }] },
  ]
  const activity = workerActivity(conversations, 's1')
  assert.deepEqual(activity.workers.map((worker) => worker.id), ['w1', 'w2'])
  assert.deepEqual(activity.active.map((worker) => worker.id), ['w1'])
  assert.equal(activity.latest.text, 'all tests passed')
  assert.equal(activity.latest.title, 'Tests')
  assert.equal(clipText('a\n  b'), 'a b')
  assert.equal(clipText('abcdef', 4), 'abc…')
})

test('the package injects the official stock conversation client packages', async () => {
  const plugin = await loadPlugin()
  const pkg = JSON.parse(await readFile(join(import.meta.dirname, '..', 'package.json'), 'utf8'))
  const inject = pkg.dsh.client.inject
  for (const name of [
    '@deepseek-ai/dsh-api-session-controller',
    '@deepseek-ai/dsh-client-ui-chat',
    '@deepseek-ai/dsh-client-ui-conversation',
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-ui-renderer',
    '@deepseek-ai/dsh-client-ui-session',
  ]) assert.ok(inject.includes(name), `${name} is injected`)
  assert.equal(plugin.__internals.resolveStockChatFlag('0'), false)
})

test('the embedded conversation calls the stock content factory with the embedded Chat view', async () => {
  const plugin = await loadPlugin()
  const calls = []
  const result = plugin.__internals.EmbeddedConversation({
    sessionId: 's1',
    fallback: 'fallback',
    useSession: () => ({ blank: false, awaitingFirstTurn: false, running: true, openState: 'open' }),
    useConversation: () => ({ activeTargets: new Set() }),
    useSessions: () => ({ byId: { s1: { blank: false } } }),
    renderFactorySlot: (...args) => { calls.push(args); return 'rendered' },
  })
  assert.equal(result, 'rendered')
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'conversation.content')
  assert.equal(calls[0][1].variant, 'embedded')
  assert.equal(typeof calls[0][2].slots.views, 'function')
  assert.equal(calls[0][2].fallback, 'fallback')
})

test('pending helpers keep only unanswered decisions and persist section collapse state', async () => {
  const plugin = await loadPlugin()
  const { unresolvedPending, answeredCardAfterDismiss, readRailExpanded, writeRailExpanded, RAIL_SECTION_KEYS, RAIL_VISIBLE_KEY, PENDING_ANSWER_DISMISS_MS } = plugin.__internals
  const pending = [
    { id: 'old', question: 'Old?', created_at: 10, resolved_at: null },
    { id: 'done', question: 'Done?', created_at: 20, resolved_at: 30, answer: 'yes' },
    { id: 'new', question: 'New?', created_at: 40, resolved_at: undefined },
    { id: 'withdrawn', question: 'Withdrawn?', created_at: 30, resolved_at: null, status: 'retracted', retract_reason: 'Moot' },
    { id: '', question: 'No id', created_at: 50 },
  ]
  assert.deepEqual(unresolvedPending(pending).map((item) => item.id), ['new', 'old'])
  assert.equal(unresolvedPending(undefined).length, 0)
  assert.equal(answeredCardAfterDismiss('item-a', 'item-a'), '')
  assert.equal(answeredCardAfterDismiss('item-b', 'item-a'), 'item-b')
  assert.equal(answeredCardAfterDismiss('', 'item-a'), '')
  assert.ok(PENDING_ANSWER_DISMISS_MS >= 500 && PENDING_ANSWER_DISMISS_MS <= 5000)

  assert.equal(RAIL_SECTION_KEYS.conversations, 'dsh-super-agent:rail:conversations')
  assert.equal(RAIL_SECTION_KEYS.pending, 'dsh-super-agent:rail:pending')
  assert.equal(RAIL_SECTION_KEYS.progress, 'dsh-super-agent:rail:progress')
  assert.notEqual(RAIL_SECTION_KEYS.conversations, RAIL_SECTION_KEYS.pending)
  assert.notEqual(RAIL_SECTION_KEYS.pending, RAIL_SECTION_KEYS.progress)
  assert.equal(RAIL_VISIBLE_KEY, 'dsh-super-agent:rail')

  const values = new Map()
  const storage = { getItem: (key) => values.has(key) ? values.get(key) : null, setItem: (key, value) => values.set(key, value) }
  assert.equal(readRailExpanded(storage, RAIL_SECTION_KEYS.conversations), true)
  assert.equal(readRailExpanded(storage, RAIL_SECTION_KEYS.pending), true)
  writeRailExpanded(storage, RAIL_SECTION_KEYS.pending, false)
  assert.equal(values.get(RAIL_SECTION_KEYS.pending), '0')
  assert.equal(readRailExpanded(storage, RAIL_SECTION_KEYS.pending), false)
  assert.equal(readRailExpanded(storage, RAIL_SECTION_KEYS.conversations), true)
  writeRailExpanded(storage, RAIL_SECTION_KEYS.pending, true)
  assert.equal(readRailExpanded(storage, RAIL_SECTION_KEYS.pending), true)

  assert.equal(readRailExpanded(storage, 'dsh-super-agent:rail:progress'), true, 'an unset key follows the default')
  assert.equal(readRailExpanded(storage, 'dsh-super-agent:rail:progress', false), false, 'a collapsed-by-default key stays closed')
  writeRailExpanded(storage, 'dsh-super-agent:rail:progress', true)
  assert.equal(readRailExpanded(storage, 'dsh-super-agent:rail:progress', false), true, 'a stored state wins over the default')

  const broken = { getItem() { throw new Error('closed') }, setItem() { throw new Error('closed') } }
  assert.equal(readRailExpanded(broken, RAIL_SECTION_KEYS.pending), true)
  assert.equal(readRailExpanded(broken, 'dsh-super-agent:rail:progress', false), false)
  assert.doesNotThrow(() => writeRailExpanded(broken, RAIL_SECTION_KEYS.pending, false))
})

test('the rail renders conversations above the pending section and collapses them independently', async () => {
  const plugin = await loadPlugin()
  const { HistoryRail, workerTagIndex } = plugin.__internals
  const t = (key, values) => values && values.count !== undefined ? `${key}:${values.count}` : key
  const data = { conversations: [{ id: 's1', kind: 'super', title: 'Super Agent', workspacePath: '/tmp/x', status: 'idle', updatedAt: 1 }] }
  const pending = [
    { id: 'p1', conversation_id: 's1', question: 'Choose?', context: 'Context', options: ['A', 'B'], created_at: 2, resolved_at: null },
    { id: 'p2', conversation_id: 's1', question: 'Answered?', created_at: 3, resolved_at: 4, answer: 'yes' },
  ]
  const base = {
    t, data, selectedId: 's1', now: 10, onSelect: () => {}, onNew: () => {}, onRefresh: () => {}, onClose: () => {},
    pending, pendingExpandedId: '', onOpenPending: () => {},
  }
  const tree = HistoryRail({ ...base, expanded: {} })
  const sections = railSectionsOf(tree)
  assert.deepEqual(sections.map((section) => section.props['data-rail-section']), ['conversations', 'pending', 'progress'])
  assert.equal(sections[0].props.className.includes('conversations'), true)
  assert.equal(sections[1].props.className.includes('pending'), true)
  assert.equal(sections[2].props.className.includes('progress'), true)
  assert.equal(sections[2].props.className.includes('collapsed'), true, 'the list starts collapsed')
  const progressHead = sections[2].children[0]
  assert.equal(progressHead.props.section, 'progress')
  assert.equal(progressHead.props.expanded, false)
  progressHead.props.onToggle('progress')
  assert.equal(sections[2].children.filter(Boolean).length, 1, 'a collapsed section renders only its header')
  const pendingSection = sections[1]
  assert.equal(pendingSection.props.className.includes('expanded'), true)
  const pendingHead = pendingSection.children[0]
  assert.equal(pendingHead.props.section, 'pending')
  assert.equal(pendingHead.props.expanded, true)
  assert.equal(pendingHead.props.count, 1, 'answered items are removed from the pending count')
  const pendingRows = pendingSection.children[1].children[1]
  assert.equal(pendingRows.length, 1)
  assert.equal(pendingRows[0].props.item.id, 'p1')
  assert.equal(pendingRows[0].props.item.question, 'Choose?')
  assert.equal(pendingRows[0].props.item.resolved_at, null)
  const text = JSON.stringify(pendingSection)
  assert.equal(text.includes('Answered?'), false, 'answered items disappear from the rail')

  const collapsedConversations = HistoryRail({ ...base, expanded: { conversations: false } })
  const both = collapsedConversations.children[1].children
  assert.equal(both[0].props.className.includes('collapsed'), true)
  assert.equal(both[0].children.some((child) => child && child.props && child.props.className === 'sa-rail-section-list'), false,
    'only the section header remains when collapsed')
  assert.equal(both[1].props.className.includes('expanded'), true, 'pending stays independent')
  assert.equal(both[0].children[0].props.section, 'conversations', 'the section header stays visible')
  assert.equal(both[0].children[0].props.expanded, false)
  assert.equal(JSON.stringify(both[0]).includes('"sa-rail-section-list"'), false)

  const collapsedPending = HistoryRail({ ...base, expanded: { pending: false } })
  const pendingCollapsed = collapsedPending.children[1].children
  assert.equal(pendingCollapsed[1].props.className.includes('collapsed'), true)
  assert.equal(pendingCollapsed[1].children.some((child) => child && child.props && child.props.className === 'sa-rail-section-list'), false)
  assert.equal(JSON.stringify(pendingCollapsed[1]).includes('Choose?'), false)
})

test('summaries drop markup, oversize text, and credentials before they reach the rail', async () => {
  const plugin = await loadPlugin()
  const { summaryText, redactSecrets, conversationSummary, PROGRESS_SUMMARY_CHARS } = plugin.__internals

  assert.equal(redactSecrets('key sk-abcdef0123456789xyz end'), 'key ••• end')
  assert.equal(redactSecrets('Authorization: Bearer abcdefghijklmnop1234'), 'Authorization: •••')
  assert.equal(redactSecrets('token=ghp_secretvalue1234&next=1'), 'token=•••&next=1')
  assert.equal(redactSecrets('password: hunter2 rest'), 'password: ••• rest')
  assert.equal(redactSecrets('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----'), '•••')
  assert.equal(redactSecrets('sklearn_metrics 与 skeleton 不是密钥'), 'sklearn_metrics 与 skeleton 不是密钥', 'ordinary words that start like a key stay intact')
  assert.equal(redactSecrets('AKIAABCDEFGHIJKLMNOP 已泄漏'), '••• 已泄漏')

  const noisy = '## 标题\n\n```js\nconst secret = "sk-abcdef0123456789"\n```\n- 第一项 `code`\n- 第二项'
  const plain = summaryText(noisy)
  assert.equal(plain.includes('```'), false, 'fenced code is removed')
  assert.equal(plain.includes('sk-abcdef0123456789'), false, 'credentials are masked')
  assert.equal(plain.includes('#'), false, 'heading markers are removed')
  assert.equal(plain.includes('第一项'), true)

  const table = summaryText('结论 | 值\n| --- | --- |\n| **A** | [链接](https://example.com) |')
  assert.equal(table.includes('**'), false, 'emphasis markers are removed')
  assert.equal(table.includes('https://example.com'), false, 'links keep their label only')
  assert.equal(table.includes('---'), false, 'table rules are dropped')
  assert.equal(table.includes('链接'), true)

  const long = summaryText('进'.repeat(PROGRESS_SUMMARY_CHARS * 2))
  assert.equal(long.length <= PROGRESS_SUMMARY_CHARS, true, 'summaries are clipped')

  const summary = conversationSummary({
    updatedAt: 500,
    lastMessage: 'Fallback message',
    progress: [
      { at: 100, status: 'progress', text: 'older report' },
      { at: 300, status: 'done', text: '  newest   report  ' },
      { at: 200, status: 'blocked', text: '' },
    ],
  })
  assert.equal(summary.text, 'newest report')
  assert.equal(summary.at, 300)
  assert.equal(summary.status, 'done')
  assert.equal(conversationSummary({ updatedAt: 42, lastMessage: 'only message' }).text, 'only message')
  assert.equal(conversationSummary({}).text, '')
})

test('the progress summary keeps only the last 48 hours and counts merged items', async () => {
  const plugin = await loadPlugin()
  const { progressSummary, progressHeadline, PROGRESS_ITEMS_PER_PROJECT, progressItemDetail } = plugin.__internals
  const NOW = 1_760_000_000_000
  const HOUR = 60 * 60 * 1000
  const data = {
    workspaces: [
      { id: 'w1', title: 'Alpha', path: '/tmp/alpha' },
      { id: 'w2', title: 'Beta', path: '/tmp/beta' },
      { id: 'w3', title: 'Gamma', path: '/tmp/gamma' },
    ],
    conversations: [
      { id: 'c1', kind: 'worker', title: 'First task', workspaceId: 'w1', status: 'waiting', updatedAt: NOW - HOUR, progress: [{ at: NOW - HOUR, status: 'done', text: 'alpha one done' }] },
      { id: 'c2', kind: 'worker', title: 'Second task', workspaceId: 'w1', status: 'running', updatedAt: NOW - 2 * HOUR, progress: [{ at: NOW - 2 * HOUR, status: 'progress', text: 'alpha two running' }] },
      { id: 'c3', kind: 'super', title: 'Super Agent', workspaceId: 'w2', status: 'waiting', updatedAt: NOW - 47 * HOUR - 59 * 60 * 1000, progress: [] },
      { id: 'c4', kind: 'worker', title: 'Stale task', workspaceId: 'w2', status: 'stopped', updatedAt: NOW - 48 * HOUR - 60 * 1000, lastMessage: 'old message' },
      { id: 'c5', kind: 'worker', title: 'Stray', workspaceId: 'w9', workspaceTitle: 'Ad hoc project', status: 'stopped', updatedAt: NOW - 3 * HOUR, lastMessage: 'stray message' },
    ],
  }
  const summary = progressSummary(data, { now: NOW })
  assert.equal(summary.windowMs, 48 * HOUR)
  assert.equal(summary.staleCount, 1, 'a report just past 48h is hidden')
  assert.equal(summary.conversationCount, 5, 'every conversation is still counted for context')
  assert.equal(summary.itemCount, 4, 'two Alpha items, one Beta item inside the window, one stray')
  assert.equal(summary.projectCount, 3)
  assert.equal(summary.projects.map((project) => project.title).join('|'), 'Alpha||Beta', 'projects sort by their newest item')
  assert.equal(summary.projects[0].items.map((item) => item.title).join('|'), 'First task|Second task', 'newest item first')
  assert.equal(summary.projects[0].items[0].summary, 'alpha one done')
  assert.equal(summary.projects[0].items[0].status, 'waiting')
  assert.equal(summary.projects[0].conversations, 2)
  assert.equal(summary.projects[0].index, 1)

  const boundaryKept = progressSummary({
    workspaces: [{ id: 'w1', title: 'Alpha', path: '/tmp/alpha' }],
    conversations: [{ id: 'c1', kind: 'worker', title: 'Edge', workspaceId: 'w1', status: 'waiting', updatedAt: NOW - 47 * HOUR - 59 * 60 * 1000, lastMessage: 'edge' }],
  }, { now: NOW })
  assert.equal(boundaryKept.itemCount, 1, '47h59m is inside the window')
  const boundaryHidden = progressSummary({
    workspaces: [{ id: 'w1', title: 'Alpha', path: '/tmp/alpha' }],
    conversations: [{ id: 'c1', kind: 'worker', title: 'Edge', workspaceId: 'w1', status: 'waiting', updatedAt: NOW - 48 * HOUR - 60 * 1000, lastMessage: 'edge' }],
  }, { now: NOW })
  assert.equal(boundaryHidden.itemCount, 0, '48h01m is outside the window')
  assert.equal(boundaryHidden.staleCount, 1)

  const absent = progressSummary(undefined, { now: NOW })
  assert.equal(absent.projects.length, 0)
  assert.equal(absent.itemCount, 0)
  assert.equal(absent.staleCount, 0)

  const crowded = progressSummary({
    workspaces: [{ id: 'w1', title: 'Alpha', path: '/tmp/alpha' }],
    conversations: Array.from({ length: PROGRESS_ITEMS_PER_PROJECT + 2 }, (_, index) => ({
      id: `c${index}`, kind: 'worker', title: `Task ${index}`, workspaceId: 'w1', status: 'waiting', updatedAt: NOW - index * 1000, lastMessage: `message ${index}`,
    })),
  }, { now: NOW })
  assert.equal(crowded.projects[0].items.length, PROGRESS_ITEMS_PER_PROJECT, 'each project keeps a bounded item list')
  assert.equal(crowded.projects[0].more, 2)
  assert.equal(crowded.projects[0].conversations, PROGRESS_ITEMS_PER_PROJECT + 2)

  const t = (key, values) => values && values.count !== undefined ? `${key}:${values.count}` : key
  assert.equal(progressHeadline(t, summary, NOW), 'progressProjects:3 / progressItems:4 · hoursAgo:1')
})

test('workers on the same thing merge by title, similarity, and shared identifiers', async () => {
  const plugin = await loadPlugin()
  const { progressSummary, itemKeyOf, progressItemDetail, progressMergeLabel } = plugin.__internals
  const NOW = 1_760_000_000_000
  const HOUR = 60 * 60 * 1000
  const conversations = [
    // 1) identical title, two workers, same requirement id
    { id: 'a1', kind: 'worker', title: '布局变更通知 PRD 2210335289727', workspaceId: 'w1', status: 'waiting', updatedAt: NOW - HOUR, progress: [{ at: NOW - HOUR, status: 'done', text: 'a1 done' }] },
    { id: 'a2', kind: 'worker', title: '布局变更通知 PRD 2210335289727（重跑）', workspaceId: 'w1', status: 'waiting', updatedAt: NOW - 2 * HOUR, progress: [{ at: NOW - 2 * HOUR, status: 'done', text: 'a2 done' }] },
    // 2) different wording, same requirement id -> merges
    { id: 'b1', kind: 'worker', title: '更新布局变更通知文档 2210335289727', workspaceId: 'w1', status: 'waiting', updatedAt: NOW - 3 * HOUR, progress: [{ at: NOW - 3 * HOUR, status: 'done', text: 'b1 done' }] },
    // 3) similar wording, no id -> merges by token similarity
    { id: 'c1', kind: 'worker', title: '整理条目准确度分层数据目录', workspaceId: 'w1', status: 'waiting', updatedAt: NOW - 4 * HOUR, progress: [{ at: NOW - 4 * HOUR, status: 'done', text: 'c1 done' }] },
    { id: 'c2', kind: 'worker', title: '整理条目准确度分层数据目录 第二版', workspaceId: 'w1', status: 'waiting', updatedAt: NOW - 5 * HOUR, progress: [{ at: NOW - 5 * HOUR, status: 'done', text: 'c2 done' }] },
    // 4) unrelated -> stays apart
    { id: 'd1', kind: 'worker', title: '排查模型读不了图的原因', workspaceId: 'w1', status: 'failed', updatedAt: NOW - 6 * HOUR, progress: [{ at: NOW - 6 * HOUR, status: 'error', text: 'd1 done' }] },
  ]
  const data = { workspaces: [{ id: 'w1', title: 'Alpha', path: '/tmp/alpha' }], conversations }
  const summary = progressSummary(data, { now: NOW })
  const items = summary.projects[0].items
  assert.equal(items.length, 3, 'three item clusters out of six conversations')
  const merged = items.find((item) => item.id.startsWith('w1::a1'))
  assert.equal(merged.conversationCount, 3, 'two same-title workers plus one shared-id worker')
  assert.equal(merged.workerCount, 3)
  assert.equal(merged.title, '布局变更通知 PRD 2210335289727')
  assert.equal(merged.summary, 'a1 done', 'the newest member supplies the summary')
  assert.equal(summary.itemCount, 3)
  assert.equal(summary.conversationCount, 6)
  const similar = items.find((item) => item.title.includes('整理条目准确度'))
  assert.equal(similar.conversationCount, 2, 'similar titles merge without an identifier')
  const alone = items.find((item) => item.title.includes('排查模型读不了图'))
  assert.equal(alone.conversationCount, 1)
  const labelT = (key, values) => values ? `${key}:${values.count || values.workers}/${values.sessions || ''}` : key
  assert.equal(progressMergeLabel(labelT, merged), 'progressWorkers:3/', 'equal counts collapse into one label')
  assert.equal(progressMergeLabel(labelT, { workerCount: 2, conversationCount: 3 }), 'progressWorkersAndSessions:2/3', 'different counts name both')
  assert.equal(progressMergeLabel((key) => key, alone), '', 'a single session shows no merge label')

  const projectDetail = plugin.__internals.progressProjectDetail(data, 'w1', NOW)
  assert.equal(projectDetail.itemCount, 3, 'the project dialog counts items, not conversations')
  assert.equal(projectDetail.conversations, 6)
  const projectMarkdown = plugin.__internals.progressProjectMarkdown((key, values) => values && values.count !== undefined ? `${key}:${values.count}` : key, projectDetail.project, NOW)
  assert.equal(projectMarkdown.split('### ').length - 1, 3, 'the project body lists every item')
  assert.equal(projectMarkdown.includes('布局变更通知 PRD 2210335289727'), true)

  assert.equal(itemKeyOf('2. Ship the rail'), itemKeyOf('Ship the rail'))
  assert.notEqual(itemKeyOf('Ship the rail'), itemKeyOf('Ship the UI'))
})

test('the progress list has no height cap and fills the remaining rail', async () => {
  const plugin = await loadPlugin()
  const { CSS_TEXT } = plugin.__internals
  assert.equal(/\.sa-rail-section\.progress \{[^}]*max-height/.test(CSS_TEXT), false, 'the collapsed row carries no cap')
  assert.equal(CSS_TEXT.includes('.sa-rail-section.progress.expanded { flex: 1 1 0; min-height: 0; max-height: none; }'), true, 'expanded fills the remaining space')
  assert.equal(CSS_TEXT.includes(':has(.sa-rail-section.progress.expanded) .sa-rail-section.conversations:not(.collapsed)'), true, 'the conversation list shares the space instead of starving the summary')
  assert.equal(CSS_TEXT.includes('min(320px, 46vh)'), false, 'the old fixed cap is gone')
})

test('the rail shows one row per project and the dialog renders the whole project as Markdown', async () => {
  const plugin = await loadPlugin()
  const { HistoryRail, ProgressSummaryBody, ProgressProjectDialog, progressSummary, progressProjectDetail, progressProjectMarkdown, progressProjectSummaryLine } = plugin.__internals
  const t = (key, values) => values && values.count !== undefined ? `${key}:${values.count}` : key
  const NOW = 1_760_000_000_000
  const HOUR = 60 * 60 * 1000
  const conversations = [
    { id: 'c1', kind: 'worker', title: 'Ship the rail', workspaceId: 'w1', status: 'running', updatedAt: NOW - HOUR, progress: [{ at: NOW - HOUR, status: 'progress', text: '# 结论\n\n| 项目 | 状态 |\n| --- | --- |\n| A | 完成 |' }] },
    { id: 'c2', kind: 'worker', title: '2. Ship the rail', workspaceId: 'w1', status: 'waiting', updatedAt: NOW - 2 * HOUR, progress: [{ at: NOW - 2 * HOUR, status: 'done', text: 'older report' }] },
    { id: 'c3', kind: 'worker', title: 'Other task', workspaceId: 'w2', status: 'idle', updatedAt: NOW - 3 * HOUR, lastMessage: 'other report' },
  ]
  const data = {
    workspaces: [
      { id: 'w1', title: 'Alpha', path: '/tmp/alpha' },
      { id: 'w2', title: 'Beta', path: '/tmp/beta' },
    ],
    conversations,
  }
  const summary = progressSummary(data, { now: NOW })
  assert.equal(summary.projectCount, 2)
  assert.equal(summary.itemCount, 2, 'two conversations with the same title are one item')

  // rail: one row per project, no item rows
  const body = ProgressSummaryBody({ t, summary, now: NOW, onOpenProject: () => {} })
  const rows = body.children[0]
  assert.equal(rows.length, 2, 'one row per project')
  assert.equal(rows[0].props['data-project-row'], 'w1')
  assert.equal(rows[0].props.onClick(), undefined)
  const head = rows[0].children[0]
  assert.equal(head.children[1].children[0], 'Alpha')
  assert.equal(head.children[2].children[0], 'progressItems:1', 'the row counts items, not conversations')
  const line = rows[0].children[1].children[0]
  assert.equal(line.startsWith('progressProjectLine:1'), true, 'the row carries a project-level sentence')
  assert.equal(JSON.stringify(body).includes('data-item'), false, 'no per-item rows remain')

  const opened = []
  const bodyWithHandler = ProgressSummaryBody({ t, summary, now: NOW, onOpenProject: (project) => opened.push(project.id) })
  bodyWithHandler.children[0][0].props.onClick()
  assert.equal(opened.join('|'), 'w1', 'clicking a project opens its dialog')

  // summary sentence and markdown
  const alpha = summary.projects[0]
  const sentence = progressProjectSummaryLine(t, alpha, NOW)
  assert.equal(sentence.includes('progressProjectLine:1'), true)
  const interpolating = (key, values) => (values ? `${key} ${Object.values(values).join(' ')}` : key)
  const readable = progressProjectSummaryLine(interpolating, alpha, NOW)
  assert.equal(readable.includes('Ship the rail'), true, 'the sentence names the items in flight')
  assert.equal(readable.includes('共') || readable.includes('1 '), true, 'the sentence carries the item count')
  const markdown = progressProjectMarkdown(t, alpha, NOW, data)
  assert.equal(markdown.includes('## progressProjectOverview'), true)
  assert.equal(markdown.includes('### 1. Ship the rail'), true, 'each item becomes a heading')
  assert.equal(markdown.includes('结论'), true, 'every item summary is listed')
  assert.equal(markdown.includes('- progressItemSessions'), true, 'merged sessions are named')

  const detail = progressProjectDetail(data, 'w1', NOW)
  assert.equal(detail.itemCount, 1)
  assert.equal(detail.conversations, 2)
  assert.equal(progressProjectDetail(data, 'nope', NOW), undefined)

  // dialog
  const closed = []
  assert.equal(ProgressProjectDialog({ t, data, projectId: 'w1', open: false, now: NOW, onClose: () => {} }), null)
  const dialog = ProgressProjectDialog({ t, data, projectId: 'w1', open: true, now: NOW, onClose: () => closed.push('close') })
  assert.equal(dialog.props['data-sa-progress-project-dialog'], 'w1')
  const panel = dialog.children[0]
  assert.equal(panel.props.role, 'dialog')
  assert.equal(panel.props['aria-modal'], 'true')
  assert.equal(panel.props['aria-labelledby'], 'sa-progress-project-title')
  const headNode = panel.children[0]
  assert.equal(headNode.children[0].children[0].children[0], 'Alpha')
  assert.equal(headNode.children[0].children[1].children[0], 'progressItems:1 · progressSessions:2 · hoursAgo:1')
  const bodyNode = panel.children[1]
  const newest = bodyNode.children[0]
  assert.equal(newest.props['data-sa-progress-full'], 'w1')
  assert.equal(typeof newest.children[0].type, 'function', 'the body is the Markdown primitive')
  const rendered = newest.children[0].props.text
  assert.equal(rendered.includes('### 1. Ship the rail'), true)
  assert.equal(rendered.includes('| 项目 | 状态 |'), true, 'item Markdown keeps its table')
  const closeButton = headNode.children[1]
  closeButton.props.onClick()
  assert.equal(closed.length, 1)
  dialog.props.onClick({ target: 'x', currentTarget: 'x' })
  assert.equal(closed.length, 2, 'the backdrop closes')
  let prevented = 0
  dialog.props.onKeyDown({ key: 'Escape', preventDefault: () => { prevented += 1 }, stopPropagation: () => {} })
  assert.equal(closed.length, 3, 'Escape closes')
  assert.equal(prevented, 1)

  // the rail section head still reports project/item counts
  const rail = HistoryRail({
    t, data, now: NOW, selectedId: 'c1', onSelect: () => {}, onNew: () => {}, onRefresh: () => {}, onClose: () => {},
    pending: [], pendingExpandedId: '', onOpenPending: () => {}, onOpenProject: () => {},
  })
  const section = rail.children[1].children[2]
  assert.equal(section.children[0].props.count, 'progressProjects:2 / progressItems:2')
  assert.equal(section.children[0].props.note, 'progressWindow')
})

test('the inline pending card renders options, free text, and an answered state', async () => {
  const plugin = await loadPlugin()
  const { PendingQuestionCard, toolDetail } = plugin.__internals
  const t = (key, values) => values && values.count !== undefined ? `${key}:${values.count}` : key
  const item = { id: 'p1', question: 'Which channel?', context: 'Both builds exist.', options: ['stable', 'beta'] }

  const open = PendingQuestionCard({ t, item, answer: '', onAnswer: async () => {}, onDismiss: () => {} })
  assert.equal(open.props['data-sa-pending-card'], 'p1')
  assert.equal(open.props['data-state'], 'open')
  const questionNode = open.children.find((child) => child && child.props && child.props.className === 'sa-pending-question sa-markdown')
  const contextNode = open.children.find((child) => child && child.props && child.props.className === 'sa-pending-context sa-markdown')
  assert.equal(questionNode.children[0].type.name, 'MarkdownText', 'the question is rendered as Markdown')
  assert.equal(questionNode.children[0].props.text, 'Which channel?')
  assert.equal(contextNode.children[0].type.name, 'MarkdownText', 'the context is rendered as Markdown')
  assert.equal(contextNode.children[0].props.text, 'Both builds exist.')
  const openText = JSON.stringify(open)
  assert.match(openText, /Which channel\?/)
  assert.match(openText, /Both builds exist\./)
  assert.match(openText, /stable/)
  assert.match(openText, /beta/)
  assert.match(openText, /textarea/)
  assert.match(openText, /pendingSubmit/)
  assert.match(openText, /pendingDismiss/)

  const answered = PendingQuestionCard({ t, item, answer: 'beta', onAnswer: async () => {}, onDismiss: () => {} })
  assert.equal(answered.props['data-state'], 'answered')
  const answeredText = JSON.stringify(answered)
  assert.match(answeredText, /pendingAnswered/)
  assert.match(answeredText, /beta/)
  assert.equal(answeredText.includes('textarea'), false)
  assert.equal(answeredText.includes('sa-pending-options'), false)
  assert.equal(answeredText.includes('pendingDismiss'), false, 'the X is only for unanswered cards')

  const revisionT = (key, values) => values && values.question ? `${key}:${values.question}` : key
  const updated = PendingQuestionCard({
    t: revisionT,
    item: {
      id: 'p1',
      question: 'Which channel now?',
      context: 'New evidence.',
      options: ['stable', 'canary'],
      status: 'open',
      revision: 3,
      history: [
        { revision: 1, question: 'Which channel?', context: 'Both builds exist.', options: ['stable', 'beta'], updated_at: 1 },
        { revision: 2, question: 'Which channel v2?', context: 'Old context.', options: ['stable', 'beta'], updated_at: 2 },
      ],
    },
    answer: '',
    onAnswer: async () => {},
    onDismiss: () => {},
  })
  const updatedText = JSON.stringify(updated)
  assert.match(updatedText, /Which channel now\?/)
  assert.match(updatedText, /New evidence\./)
  assert.match(updatedText, /pendingUpdated/)
  assert.match(updatedText, /data-sa-pending-revision/)
  assert.match(updatedText, /Which channel v2\?/, 'tooltip includes the previous version')
  assert.equal(updatedText.includes('sa-pending-options'), true)

  const retracted = PendingQuestionCard({ t, item: { ...item, status: 'retracted', retract_reason: 'Moot' }, answer: '', onAnswer: async () => {}, onDismiss: () => {} })
  assert.equal(retracted, null, 'retracted cards are never actionable')

  assert.equal(toolDetail('superagent_pending_decision', { action: 'create', question: 'Which channel?' }), 'create · Which channel?')
  assert.equal(toolDetail('superagent_pending_decision', { action: 'resolve', id: 'p1' }), 'resolve · p1')
})

test('pending cards render headings, lists, tables, code, and links through MarkdownText', async () => {
  const plugin = await loadPlugin()
  const { PendingQuestionCard } = plugin.__internals
  const t = (key) => key
  const question = '## Which release?\n\nShip **stable** or `beta` today?'
  const context = [
    '## 背景 / 问题',
    'A release must be chosen today.',
    '',
    '## 收益（benefits）',
    '- faster rollout',
    '',
    '## 风险（risks）',
    '| risk | blast radius |',
    '| --- | --- |',
    '| rollback | low |',
    '',
    '## 成本（costs）',
    '```js',
    'const cost = 1',
    '```',
    '',
    '[release notes](https://example.com/releases)',
  ].join('\n')
  const tree = PendingQuestionCard({
    t,
    item: { id: 'p-markdown', question, context, options: ['stable', 'beta'] },
    answer: '',
    onAnswer: async () => {},
    onDismiss: () => {},
  })
  const questionNode = tree.children.find((child) => child && child.props && child.props.className === 'sa-pending-question sa-markdown')
  const contextNode = tree.children.find((child) => child && child.props && child.props.className === 'sa-pending-context sa-markdown')
  assert.ok(questionNode, 'the question uses the Markdown wrapper')
  assert.ok(contextNode, 'the context uses the Markdown wrapper')
  assert.equal(questionNode.children[0].type.name, 'MarkdownText')
  assert.equal(contextNode.children[0].type.name, 'MarkdownText')
  assert.equal(questionNode.children[0].props.text, question, 'Markdown source is passed unchanged as text')
  assert.equal(contextNode.children[0].props.text, context)
  assert.equal(questionNode.children[0].props.variant, 'compact')
  assert.equal(contextNode.children[0].props.variant, 'compact')
  assert.equal(Object.hasOwn(questionNode.children[0].props, 'dangerouslySetInnerHTML'), false)
  assert.equal(Object.hasOwn(contextNode.children[0].props, 'dangerouslySetInnerHTML'), false)
  const fragment = tree.children.find((child) => child && child.type === 'Fragment')
  const options = fragment.children.find((child) => child && child.props && child.props.className === 'sa-pending-options')
  assert.deepEqual(options.children.flat().map((button) => button.children[0]), ['stable', 'beta'], 'options stay plain button labels')
})

test('pending cards keep a safe plain-text fallback when the Markdown primitive is missing', async () => {
  const plugin = await loadPlugin({ markdown: false })
  const { PendingQuestionCard } = plugin.__internals
  const t = (key) => key
  const question = 'Ship now?\n```js\n<script>alert(1)</script>\n```'
  const context = 'Risk: **none**'
  const tree = PendingQuestionCard({
    t,
    item: { id: 'p-fallback', question, context, options: ['Yes', 'No'] },
    answer: '',
    onAnswer: async () => {},
    onDismiss: () => {},
  })
  const questionNode = tree.children.find((child) => child && child.props && child.props.className === 'sa-pending-question sa-markdown')
  const contextNode = tree.children.find((child) => child && child.props && child.props.className === 'sa-pending-context sa-markdown')
  const questionParts = questionNode.children[0]
  const contextParts = contextNode.children[0]
  assert.ok(Array.isArray(questionParts), 'the fallback renders plain React parts')
  assert.ok(Array.isArray(contextParts))
  const code = questionParts.find((part) => part.type === 'pre')
  assert.ok(code, 'fenced code keeps its block shape')
  assert.equal(code.children[0], '<script>alert(1)</script>', 'model text stays a React child, never raw HTML')
  assert.equal(contextParts[0].type, 'span')
  assert.equal(contextParts[0].children[0], 'Risk: **none**', 'the fallback preserves the original text as a React child')
  assert.equal(/dangerouslySetInnerHTML|\.innerHTML\s*=/.test(JSON.stringify(tree)), false)
})

test('pending Markdown keeps long code blocks scrollable inside the card', async () => {
  const source = await readFile(join(import.meta.dirname, '..', 'client.js'), 'utf8')
  assert.match(source, /\.sa-pending-question\.sa-markdown pre[^\n]*overflow-x: auto/)
  assert.match(source, /\.sa-pending-context\.sa-markdown pre[^\n]*overflow-x: auto/)
  assert.match(source, /\.sa-pending-question\.sa-markdown :where\(h1, h2, h3, h4, h5, h6\)[^\n]*font-size: 14px/)
  assert.match(source, /\.sa-pending-context\.sa-markdown :where\(h1, h2, h3, h4, h5, h6\)[^\n]*font-size: 12\.5px/)
})

test('the usage request carries the active locale and a numeric timezone offset', async () => {
  const plugin = await loadPlugin()
  const { usageRequestPath } = plugin.__internals
  const path = usageRequestPath({ locale: { getSnapshot: () => ({ active: 'zh-CN' }) } })
  assert.match(path, /^\/usage\?locale=zh-CN&tz=-?\d+$/)
  assert.match(usageRequestPath({}), /^\/usage\?locale=en&tz=-?\d+$/)
  assert.match(usageRequestPath({ locale: { getSnapshot() { throw new Error('closed') } } }), /^\/usage\?locale=en&tz=-?\d+$/)
})

test('the open usage popover renders Platform and local rows without throwing', async () => {
  const plugin = await loadPlugin({ openWidget: true })
  const t = (key, values) => values && values.count !== undefined ? `${key}:${values.count}` : key
  const tree = plugin.__internals.UsageWidget({
    t,
    now: Date.now(),
    usage: {
      status: 'ready',
      data: {
        balance: { status: 'ready', wallets: [{ currency: 'CNY', balance: '12.34' }], bonusWallets: [{ currency: 'CNY', balance: '1' }] },
        usage: {
          status: 'ready',
          partial: true,
          totalTokens: 273_194_717,
          keys: [{
            provider: 'deepseek-official', providerName: 'DeepSeek', kind: 'api-key',
            totalTokens: 273_194_717, inputTokens: 593_488, outputTokens: 703_629,
            cacheReadTokens: 271_897_600, requests: 773, lastAt: Date.now() - 1_000,
            models: ['deepseek-flash'],
          }],
        },
        platform: {
          status: 'ready',
          totals: [{ currency: 'CNY', cost: 3.0591 }],
          keys: [
            { id: 'abc', label: 'MacClaudeCode', keyType: 'NORMAL', currency: 'CNY', cost: 2.4242, models: ['deepseek-flash'] },
            { id: 'def', label: 'AutoQuant', keyType: 'NORMAL', currency: 'CNY', cost: 0.6349, models: ['deepseek-flash'] },
            { id: 'ghi', label: 'DeepSeek Harness', keyType: 'DSH', currency: 'CNY', cost: 0, models: ['deepseek-flash'] },
          ],
        },
        generatedAt: Date.now(),
      },
    },
  })
  assert.equal(tree.children[2].props.className, 'sa-usage-pop')
  const text = JSON.stringify(tree)
  assert.match(text, /MacClaudeCode/)
  assert.match(text, /AutoQuant/)
  assert.match(text, /DeepSeek Harness/)
  assert.match(text, /platformPrivateTag/)
  assert.match(text, /rollingLabel/)
  assert.match(text, /differentWindows/)
  assert.match(text, /apiKeysTitle/)
  assert.equal(text.includes('sensitive_id'), false)
  assert.equal(text.includes('tracking_id'), false)
  assert.match(text, /273M/)
  assert.match(text, /DeepSeek/)
  assert.match(text, /usagePartial/)
  assert.equal(text.includes('sk-'), false)
})

test('a disabled Platform endpoint falls back to the token chip and explains why', async () => {
  const plugin = await loadPlugin({ openWidget: true })
  const t = (key) => key
  const tree = plugin.__internals.UsageWidget({
    t,
    now: 1,
    usage: {
      status: 'ready',
      data: {
        balance: { status: 'ready', wallets: [{ currency: 'CNY', balance: '1.00' }], bonusWallets: [] },
        usage: { status: 'ready', totalTokens: 1000, keys: [] },
        platform: { status: 'disabled', keys: [], totals: [] },
        generatedAt: 1,
      },
    },
  })
  assert.equal(tree.children[1].children[0].children[0], 'last24h')
  assert.equal(tree.children[1].children[1].children[0], '1k')
  const text = JSON.stringify(tree)
  assert.match(text, /platformDisabled/)
  assert.match(text, /rollingLabel/)
  assert.match(text, /differentWindows/)
})

test('worker counts separate total from in-progress (dispatching/running) workers', async () => {
  const plugin = await loadPlugin()
  const { workerStats, isWorkerRunning } = plugin.__internals
  assert.equal(isWorkerRunning('running'), true)
  assert.equal(isWorkerRunning('dispatching'), true)
  assert.equal(isWorkerRunning('waiting'), false)
  assert.equal(isWorkerRunning('needs_input'), false)
  assert.equal(isWorkerRunning('paused'), false)
  assert.deepEqual({ ...workerStats([]) }, { total: 0, running: 0, waiting: 0 })
  const workers = [
    { id: 'a', status: 'running' },
    { id: 'b', status: 'dispatching' },
    { id: 'c', status: 'waiting' },
    { id: 'd', status: 'failed' },
    { id: 'e', status: 'idle', running: true },
  ]
  assert.deepEqual({ ...workerStats(workers) }, { total: 5, running: 3, waiting: 2 })
  assert.deepEqual({ ...workerStats(undefined) }, { total: 0, running: 0, waiting: 0 })
})

test('the header shows total and running counts without shifting the title', async () => {
  const plugin = await loadPlugin()
  const { Header, WorkerSummary } = plugin.__internals
  const t = (key, values) => values && values.count !== undefined ? `${key}:${values.count}` : key
  const base = {
    t,
    conversation: { id: 's1', kind: 'super', title: 'Super Agent', workspacePath: '/tmp/work' },
    statusLabel: { tone: 'running', label: 'statusRunning' },
    usage: { status: 'loading', data: undefined },
    now: 1,
    stats: { total: 12, running: 3, waiting: 9 },
    railOpen: true,
    onNew: () => {},
    onToggleRail: () => {},
    onOpenInDsh: () => {},
    onBack: () => {},
  }
  const header = Header(base)
  assert.equal(header.props.className, 'sa-top', 'the title and counts live in the same panel header')
  const title = header.children[0].children[1].children[0]
  assert.equal(title.props.className, 'sa-title')
  assert.equal(title.children[0].props.className, 'sa-title-text')
  assert.equal(title.children[0].children[0], 'Super Agent')
  const counts = title.children[1]
  assert.equal(counts.type, WorkerSummary)
  assert.equal(counts.props.className, 'sa-title-counts')
  assert.equal(counts.props.placement, 'header')
  assert.equal(counts.props.stats.total, 12)
  assert.equal(counts.props.stats.running, 3)
  const summary = WorkerSummary(counts.props)
  assert.equal(summary.props['data-sa-worker-stats'], 'header')
  assert.equal(summary.props['data-sa-worker-total'], '12')
  assert.equal(summary.props['data-sa-worker-running'], '3')
  assert.deepEqual(Array.from(summary.children, (child) => child.children[0]), ['workerCount:12', '·', 'workerRunningCount:3'])

  const idle = WorkerSummary({ t, stats: { total: 2, running: 0, waiting: 2 }, placement: 'header' })
  assert.equal(idle.props['data-sa-worker-total'], '2')
  assert.equal(idle.props['data-sa-worker-running'], '0')
  assert.equal(idle.children.filter(Boolean).length, 1, 'running=0 renders no separator or running label')
  assert.equal(idle.children[0].children[0], 'workerCount:2')
  assert.equal(JSON.stringify(idle).includes('·'), false)

  const worker = Header({ ...base, conversation: { id: 'w1', kind: 'worker', title: 'Build', workspacePath: '/tmp/work' } }).children[0].children[1].children[0]
  assert.equal(worker.children.filter(Boolean).length, 1, 'worker conversations do not render the Super Agent worker counts')

  assert.equal(Header({ ...base, conversation: null, stats: undefined }).children[0].children[1].children[0].children.filter(Boolean).length, 1)
  assert.equal(WorkerSummary({ t, stats: undefined }), null)
  assert.equal(WorkerSummary({ t, stats: { total: 0, running: 0 } }), null)
})

test('the right-rail header renders the same total and running summary', async () => {
  const plugin = await loadPlugin()
  const { HistoryRail, WorkerSummary } = plugin.__internals
  const t = (key, values) => values && values.count !== undefined ? `${key}:${values.count}` : key
  const base = {
    t,
    data: { conversations: [{ id: 's1', kind: 'super', title: 'Super Agent', workspacePath: '/tmp/x', status: 'idle', updatedAt: 1 }] },
    selectedId: 's1', now: 10, onSelect: () => {}, onNew: () => {}, onRefresh: () => {}, onClose: () => {},
    expanded: {}, pending: [], pendingExpandedId: '', onOpenPending: () => {},
    filterTags: [], onToggleTag: () => {}, onClearFilter: () => {},
    stats: { total: 28, running: 2, waiting: 26 },
  }
  const rail = HistoryRail(base)
  const head = rail.children[0]
  assert.equal(head.props.className, 'sa-rail-head')
  const headText = head.children[0]
  assert.equal(headText.props['data-sa-rail-head'], '1')
  assert.equal(headText.children[0].props.className, 'sa-rail-title')
  const summaryElement = headText.children[1]
  assert.equal(summaryElement.type, WorkerSummary)
  assert.equal(summaryElement.props.placement, 'rail')
  assert.equal(summaryElement.props.className, 'sa-rail-worker-summary')
  const summary = WorkerSummary(summaryElement.props)
  assert.equal(summary.props['data-sa-worker-stats'], 'rail')
  assert.equal(summary.props['data-sa-worker-total'], '28')
  assert.equal(summary.props['data-sa-worker-running'], '2')
  assert.deepEqual(Array.from(summary.children, (child) => child.children[0]), ['workerCount:28', '·', 'workerRunningCount:2'])
  assert.equal(JSON.stringify(rail).includes('noWorkersWithTags'), false)
})

test('tag normalization is trimmed, deduped case-insensitively, and bounded', async () => {
  const plugin = await loadPlugin()
  const { normalizeTagList, MAX_TAG_CHARS } = plugin.__internals
  assert.deepEqual(Array.from(normalizeTagList([' quant ', '#dsh', 'DSH', 'dsh', '', 'two  words'])), ['quant', 'dsh', 'two words'])
  assert.deepEqual(Array.from(normalizeTagList(['a', 'b', 'a', 'c'], { limit: 2 })), ['a', 'b'])
  assert.deepEqual(Array.from(normalizeTagList(null)), [])
  assert.equal(normalizeTagList(['x'.repeat(80)])[0].length, MAX_TAG_CHARS)
  assert.equal(normalizeTagList(Array.from({ length: 20 }, (_, index) => `tag-${index}`)).length, 8)
})

test('tag colours are deterministic and drawn from the stable hue palette', async () => {
  const plugin = await loadPlugin()
  const { tagHue, tagStyle, stableHash, TAG_HUES } = plugin.__internals
  assert.equal(tagHue('quant'), tagHue('quant'))
  assert.equal(tagHue('dsh'), tagHue('dsh'))
  assert.notEqual(tagHue('quant'), tagHue('dsh'), 'common tags should not collide in the wider palette')
  assert.equal(tagHue('quant'), 296)
  assert.equal(tagHue('dsh'), 118)
  for (const tag of ['quant', 'dsh', 'infra', 'memory', '研究']) assert.ok(TAG_HUES.includes(tagHue(tag)))
  assert.equal(stableHash('quant'), 1062177260)
  assert.deepEqual({ ...tagStyle('infra') }, { '--sa-tag-hue': String(tagHue('infra')) })
})

test('the tag filter uses any-of semantics and keeps Super Agent parents visible', async () => {
  const plugin = await loadPlugin()
  const { filterWorkers, groupConversations, workerTagIndex } = plugin.__internals
  const workers = [
    { id: 'w1', kind: 'worker', parentId: 's1', title: 'Quant', tags: ['quant', 'dsh'], updatedAt: 3 },
    { id: 'w2', kind: 'worker', parentId: 's1', title: 'Infra', tags: ['infra'], updatedAt: 2 },
    { id: 'w3', kind: 'worker', parentId: 's1', title: 'Memory', tags: ['memory'], updatedAt: 1 },
  ]
  assert.deepEqual(Array.from(filterWorkers(workers, []), (worker) => worker.id), ['w1', 'w2', 'w3'])
  assert.deepEqual(Array.from(filterWorkers(workers, ['quant']), (worker) => worker.id), ['w1'])
  assert.deepEqual(Array.from(filterWorkers(workers, ['dsh', 'infra']), (worker) => worker.id), ['w1', 'w2'])
  assert.deepEqual(Array.from(filterWorkers(workers, ['quant', 'infra', 'memory']), (worker) => worker.id), ['w1', 'w2', 'w3'])
  assert.deepEqual(Array.from(filterWorkers(workers, ['missing'])), [])

  const parent = { id: 's1', kind: 'super', title: 'Super Agent', updatedAt: 4 }
  const grouped = groupConversations([parent, ...workers], ['infra'])
  assert.deepEqual(Array.from(grouped.groups[0].workers, (worker) => worker.id), ['w2'])
  assert.deepEqual(Array.from(grouped.orphans), [])
  assert.deepEqual(Array.from(groupConversations([parent, ...workers], ['missing']).groups[0].workers), [])

  assert.deepEqual(Array.from(workerTagIndex([parent, ...workers]), (entry) => [entry.tag, entry.count]), [
    ['dsh', 1], ['infra', 1], ['memory', 1], ['quant', 1],
  ])
})

test('the tag filter persists across reloads and tolerates broken storage', async () => {
  const plugin = await loadPlugin()
  const { readTagFilter, writeTagFilter, TAG_FILTER_KEY } = plugin.__internals
  assert.equal(TAG_FILTER_KEY, 'dsh-super-agent:tag-filter')
  const values = new Map()
  const storage = {
    getItem: (key) => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  }
  assert.deepEqual(Array.from(readTagFilter(storage)), [])
  assert.deepEqual(Array.from(writeTagFilter(storage, [' quant ', 'QUANT', 'dsh'])), ['quant', 'dsh'])
  assert.deepEqual(Array.from(readTagFilter(storage)), ['quant', 'dsh'])
  assert.deepEqual(Array.from(writeTagFilter(storage, [])), [])
  assert.equal(values.has(TAG_FILTER_KEY), false, 'clearing removes the persisted key')

  values.set(TAG_FILTER_KEY, '{not json')
  assert.deepEqual(Array.from(readTagFilter(storage)), [])
  values.set(TAG_FILTER_KEY, JSON.stringify(['infra', 'infra', 42, '']))
  assert.deepEqual(Array.from(readTagFilter(storage)), ['infra'])

  const broken = {
    getItem() { throw new Error('closed') },
    setItem() { throw new Error('closed') },
    removeItem() { throw new Error('closed') },
  }
  assert.deepEqual(Array.from(readTagFilter(broken)), [])
  assert.doesNotThrow(() => writeTagFilter(broken, ['x']))
})

test('the rail filters workers by any selected tag and shows a clear empty state', async () => {
  const plugin = await loadPlugin()
  const { HistoryRail, workerTagIndex } = plugin.__internals
  const t = (key, values) => values && values.count !== undefined ? `${key}:${values.count}` : key
  const data = {
    conversations: [
      { id: 's1', kind: 'super', title: 'Super Agent', workspacePath: '/tmp/x', status: 'idle', updatedAt: 5 },
      { id: 'w1', kind: 'worker', parentId: 's1', title: 'Quant worker', workspacePath: '/tmp/x', status: 'running', tags: ['quant', 'dsh'], updatedAt: 4 },
      { id: 'w2', kind: 'worker', parentId: 's1', title: 'Infra worker', workspacePath: '/tmp/x', status: 'waiting', tags: ['infra'], updatedAt: 3 },
    ],
  }
  const base = {
    t, data, selectedId: 's1', now: 10, onSelect: () => {}, onNew: () => {}, onRefresh: () => {}, onClose: () => {},
    expanded: {}, pending: [], pendingExpandedId: '', onOpenPending: () => {},
    onToggleTag: () => {}, onClearFilter: () => {},
  }
  const filtered = HistoryRail({ ...base, filterTags: ['dsh'] })
  const filteredText = JSON.stringify(filtered)
  assert.match(filteredText, /Quant worker/)
  assert.equal(filteredText.includes('Infra worker'), false, 'a worker with none of the selected tags is hidden')
  const { TagFilterBar } = plugin.__internals
  const filterBarTree = TagFilterBar({ t, tags: workerTagIndex(data.conversations), active: ['dsh'], onToggle: () => {}, onClear: () => {}, shown: 1, total: 2 })
  const filterBarText = JSON.stringify(filterBarTree)
  assert.match(filterBarText, /tagFilterActive:1/)
  assert.match(filterBarText, /tagFilterClear/)
  assert.match(filterBarText, /tagFilterHint/)
  assert.match(filterBarText, /tagFilterWorkers/)

  const empty = HistoryRail({ ...base, filterTags: ['memory'] })
  const emptyText = JSON.stringify(empty)
  assert.match(emptyText, /noWorkersWithTags/)
  assert.equal(emptyText.includes('Quant worker'), false)
  const filterBar = empty.children[1].children[0].children[1].children[0]
  assert.equal(typeof filterBar.type, 'function')
  assert.equal(filterBar.props.tags.length, 3)
  const chipsTree = TagFilterBar({ t, tags: filterBar.props.tags, active: [], onToggle: () => {}, onClear: () => {}, shown: 0, total: 3 })
  assert.equal(chipsTree.props['data-sa-tag-filter'], '1')
  const chips = chipsTree.children[1].children[0]
  assert.deepEqual(Array.from(chips, (chip) => chip.props['aria-pressed']), ['false', 'false', 'false'])
  assert.equal(chips[0].props.style['--sa-tag-hue'] !== undefined, true)

  const activeChips = TagFilterBar({ t, tags: filterBar.props.tags, active: ['quant'], onToggle: () => {}, onClear: () => {}, shown: 1, total: 3 }).children[1].children[0]
  assert.equal(activeChips.find((chip) => chip.props.key === 'quant').props['aria-pressed'], 'true')
})

test('worker detail renders tag chips with add and remove affordances', async () => {
  const plugin = await loadPlugin()
  const { WorkerTagsBar } = plugin.__internals
  const t = (key, values) => values && values.count !== undefined ? `${key}:${values.count}` : key
  const tree = WorkerTagsBar({
    t,
    worker: { id: 'w1', kind: 'worker', title: 'Quant', tags: ['quant', 'dsh'] },
    onSave: async () => {},
  })
  assert.equal(tree.props['data-sa-worker-tags'], 'w1')
  const text = JSON.stringify(tree)
  assert.match(text, /quant/)
  assert.match(text, /dsh/)
  assert.match(text, /sa-tag-remove/)
  assert.match(text, /tagPlaceholder/)
  assert.match(text, /addTag/)
  assert.match(text, /"sa-tag-remove"/)
})

test('turn ownership maps tool calls, dispatch results, and notices to worker tags', async () => {
  const plugin = await loadPlugin()
  const { turnWorkerIds, turnTagMap, turnFromLabel } = plugin.__internals
  const workers = [
    { id: 'w1', kind: 'worker', title: 'Quant audit', tags: ['quant', 'dsh'] },
    { id: 'w2', kind: 'worker', title: 'Infra fix', tags: ['infra'] },
    { id: 'w3', kind: 'worker', title: 'Memory store', tags: ['memory'] },
  ]
  const entries = [
    event('turn/start', { turn: 1 }, 1),
    event('tool/call', { turn: 1, callId: 'c1', name: 'superagent_dispatch_task', arguments: JSON.stringify({ title: 'Quant audit', prompt: 'x' }) }, 2),
    event('tool/result', { turn: 1, message: { toolCallId: 'c1', content: [{ type: 'text', text: JSON.stringify({ id: 'w1', title: 'Quant audit' }) }] } }, 3),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }, 4),
    event('turn/start', { turn: 2 }, 5),
    event('user/message', { source: { kind: 'dsh-super-agent', form: 'notice', summary: 'Worker finished: Infra fix' }, content: [{ type: 'text', text: 'Worker "Infra fix" finished a turn.' }] }, 6),
    event('assistant/message', { turn: 2, message: { content: [{ type: 'text', text: 'Relayed.' }] } }, 7),
    event('turn/end', { turn: 2, reason: { kind: 'completed' } }, 8),
    event('turn/start', { turn: 3 }, 9),
    event('tool/call', { turn: 3, callId: 'c2', name: 'superagent_send_message', arguments: JSON.stringify({ worker_id: 'w1', message: 'x' }) }, 10),
    event('tool/call', { turn: 3, callId: 'c3', name: 'superagent_worker_output', arguments: JSON.stringify({ worker_id: 'w2' }) }, 11),
    event('turn/end', { turn: 3, reason: { kind: 'completed' } }, 12),
    event('turn/start', { turn: 4 }, 13),
    event('turn/end', { turn: 4, reason: { kind: 'completed' } }, 14),
  ]
  const owned = turnWorkerIds(entries, workers)
  assert.deepEqual(Array.from(owned.get(1)), ['w1'])
  assert.deepEqual(Array.from(owned.get(2)), ['w2'])
  assert.deepEqual(Array.from(owned.get(3)), ['w1', 'w2'])
  assert.equal(owned.has(4), false)
  const map = turnTagMap(entries, workers)
  assert.deepEqual(Array.from(map.get(1).tags), ['quant', 'dsh'])
  assert.deepEqual(Array.from(map.get(2).tags), ['infra'])
  assert.deepEqual(Array.from(map.get(3).tags), ['quant', 'dsh', 'infra'])
  assert.equal(map.get(1).primary, 'quant')
  assert.equal(map.get(1).secondary, 'dsh')
  assert.equal(map.get(2).secondary, '')
  assert.equal(map.has(4), false)
  assert.equal(turnFromLabel('Jump to turn 42'), 42)
  assert.equal(turnFromLabel('跳转到第 7 轮'), 7)
  assert.equal(turnFromLabel('Load and jump to turn 3'), 3)
  assert.equal(turnFromLabel('Turn navigation'), undefined)
})

test('turn rail decoration marks multi-tag turns with a primary colour and a secondary stripe', async () => {
  const plugin = await loadPlugin()
  const { turnTagMap, markerPresentation, decorateTurnMarks } = plugin.__internals
  const t = (key, values) => `${key}:${values.turn}:${values.tags}`
  const workers = [{ id: 'w1', kind: 'worker', title: 'Quant audit', tags: ['quant', 'dsh'] }]
  const map = turnTagMap([
    event('turn/start', { turn: 1 }, 1),
    event('tool/call', { turn: 1, callId: 'c1', name: 'superagent_send_message', arguments: JSON.stringify({ worker_id: 'w1' }) }, 2),
  ], workers)
  const info = map.get(1)
  const presentation = markerPresentation(info, t)
  assert.equal(presentation.attributes['data-sa-turn-tag'], '1')
  assert.equal(presentation.attributes['data-sa-tags'], 'quant,dsh')
  assert.equal(presentation.attributes['data-sa-secondary'], '1')
  assert.equal(presentation.attributes.title, 'turnTagsTitle:1:quant, dsh')
  assert.deepEqual({ ...presentation.style }, { '--sa-tag-primary-hue': '296', '--sa-tag-secondary-hue': '118' })
  const neutral = markerPresentation(undefined, t)
  assert.deepEqual({ ...neutral.attributes }, {})
  assert.deepEqual({ ...neutral.style }, {})

  const fakeMark = (label) => {
    const attributes = { 'aria-label': label }
    const style = {
      values: {},
      setProperty(name, value) { this.values[name] = value },
      removeProperty(name) { delete this.values[name] },
    }
    return {
      attributes,
      style,
      getAttribute(name) { return Object.hasOwn(attributes, name) ? attributes[name] : null },
      setAttribute(name, value) { attributes[name] = String(value) },
      removeAttribute(name) { delete attributes[name] },
    }
  }
  const first = fakeMark('Jump to turn 1')
  first.setAttribute('data-sa-tags', 'stale')
  first.setAttribute('data-sa-turn-tag', '1')
  first.setAttribute('title', 'old')
  const second = fakeMark('Load and jump to turn 2')
  const root = { querySelectorAll(selector) { assert.equal(selector, 'nav button[data-index]'); return [first, second] } }
  const result = decorateTurnMarks(root, map, t)
  assert.deepEqual({ ...result }, { marks: 2, tagged: 1 })
  assert.equal(first.attributes['data-sa-turn-tag'], '1')
  assert.equal(first.attributes['data-sa-tags'], 'quant,dsh')
  assert.equal(first.attributes['data-sa-secondary'], '1')
  assert.equal(first.attributes.title, 'turnTagsTitle:1:quant, dsh')
  assert.equal(first.style.values['--sa-tag-primary-hue'], '296')
  assert.equal(first.style.values['--sa-tag-secondary-hue'], '118')
  assert.equal(second.attributes['data-sa-turn-tag'], undefined, 'a turn without tags stays neutral')
  assert.equal(second.attributes.title, undefined)

  // A later update without tags clears the decoration it previously wrote.
  const empty = decorateTurnMarks({ querySelectorAll: () => [first] }, new Map(), t)
  assert.deepEqual({ ...empty }, { marks: 1, tagged: 0 })
  assert.equal(first.attributes['data-sa-turn-tag'], undefined)
  assert.equal(first.attributes.title, undefined)
  assert.equal(first.style.values['--sa-tag-primary-hue'], undefined)
})

test('the turn legend shows the active filter colours and a clear action', async () => {
  const plugin = await loadPlugin()
  const { TurnTagLegend } = plugin.__internals
  const t = (key) => key
  assert.equal(TurnTagLegend({ t, tags: [] }), null)
  const tree = TurnTagLegend({ t, tags: ['quant', 'dsh'], onClear: () => {} })
  assert.equal(tree.props['data-sa-turn-legend'], '1')
  const text = JSON.stringify(tree)
  assert.match(text, /quant/)
  assert.match(text, /dsh/)
  assert.match(text, /turnTagLegend/)
  assert.match(text, /tagFilterClear/)
  const swatches = tree.children[1]
  assert.equal(Array.from(swatches).every((chip) => chip.props.style['--sa-tag-hue'] !== undefined), true)
})

test('contributed sections render their items, error, empty state, and a read-only dialog', async () => {
  const plugin = await loadPlugin()
  const { HistoryRail, ExtensionSectionBody, ExtensionItemDialog } = plugin.__internals
  const t = (key, values) => (values ? `${key}:${Object.values(values).join('/')}` : key)
  const NOW = 1_760_000_000_000
  const section = {
    id: 'demo',
    title: 'Demo',
    count: '2 items · synced 12s ago',
    empty: 'Nothing here.',
    items: [
      { id: 'a', title: 'Alpha', tone: 'error', meta: 'high · 03-15 12:00', urgent: true,
        fields: [{ label: 'Priority', value: 'High', tone: 'error' }, { label: 'Due', value: '03-15 12:00' }], note: '**note**' },
      { id: 'b', title: 'Beta', tone: 'muted', meta: 'low', fields: [] },
    ],
  }

  const opened = []
  const body = ExtensionSectionBody({ t, section, onOpenItem: (from, item) => opened.push(`${from.id}:${item.id}`) })
  const rows = flattenChildren(body).filter((node) => node && node.props && node.props['data-extension-item'])
  assert.equal(rows.length, 2)
  assert.equal(rows[0].props['data-extension-item'], 'a')
  assert.equal(rows[0].children[0].props.className, 'sa-ext-dot error', 'the host supplies the tone')
  assert.equal(rows[0].children[1].children[1].props.className, 'sa-ext-meta urgent', 'an urgent item is flagged')
  rows[1].props.onClick()
  assert.deepEqual(opened, ['demo:b'], 'clicking a row opens its dialog with the owning section')

  const withError = ExtensionSectionBody({ t, section: { ...section, error: 'sync failed', items: [] } })
  assert.equal(withError.children.find((node) => node && node.props && node.props['data-sa-extension-error']).children[0], 'sync failed')
  const empty = ExtensionSectionBody({ t, section: { id: 'demo', empty: 'Nothing here.', items: [] } })
  assert.equal(JSON.stringify(empty).includes('Nothing here.'), true)

  const closed = []
  assert.equal(ExtensionItemDialog({ t, section, item: section.items[0], open: false, onClose: () => {} }), null)
  const dialog = ExtensionItemDialog({ t, section, item: section.items[0], open: true, onClose: () => closed.push('close') })
  assert.equal(dialog.props['data-sa-extension-dialog'], 'a')
  const panel = dialog.children[0]
  assert.equal(panel.props.role, 'dialog')
  assert.equal(panel.props['aria-modal'], 'true')
  assert.equal(panel.props['aria-labelledby'], 'sa-extension-title')
  const fields = flattenChildren(panel.children[1].children[0])
  assert.equal(fields.length, 2)
  assert.equal(fields[0].children[0].children[1].props.className, 'sa-ext-field-value error')
  assert.equal(JSON.stringify(panel.children[1]).includes('sa-ext-note'), true, 'the note renders as Markdown')
  panel.children[0].children[1].props.onClick()
  assert.equal(closed.length, 1)
  dialog.props.onClick({ target: 'x', currentTarget: 'x' })
  assert.equal(closed.length, 2, 'the backdrop closes')
  let prevented = 0
  dialog.props.onKeyDown({ key: 'Escape', preventDefault: () => { prevented += 1 }, stopPropagation: () => {} })
  assert.equal(closed.length, 3, 'Escape closes')
  assert.equal(prevented, 1)

  // the rail renders one section per contributed section, collapsed by default
  const rail = HistoryRail({
    t, data: { conversations: [], workspaces: [] }, now: NOW, selectedId: '', onSelect: () => {}, onNew: () => {}, onRefresh: () => {}, onClose: () => {},
    pending: [], pendingExpandedId: '', onOpenPending: () => {}, onOpenProject: () => {},
    sections: [section, { id: 'other', title: 'Other', count: '0', items: [] }], onOpenExtensionItem: () => {},
    expanded: { 'ext:demo': true },
  })
  const railSections = railSectionsOf(rail)
  const keys = railSections.map((node) => node.props['data-rail-section'])
  assert.deepEqual(keys, ['conversations', 'pending', 'progress', 'ext:demo', 'ext:other'])
  const demoSection = railSections[3]
  assert.equal(demoSection.props.className.includes('expanded'), true)
  assert.equal(demoSection.children[0].props.section, 'ext:demo')
  assert.equal(demoSection.children[0].props.count, '2 items · synced 12s ago', 'the host formats the headline')
  assert.equal(demoSection.children[0].props.title, 'Demo')
  assert.equal(railSections[4].children.filter(Boolean).length, 1, 'an unexpanded section renders only its header')

  // with no contributed sections the rail is exactly the built-in three
  const bare = HistoryRail({
    t, data: { conversations: [], workspaces: [] }, now: NOW, selectedId: '', onSelect: () => {}, onNew: () => {}, onRefresh: () => {}, onClose: () => {},
    pending: [], pendingExpandedId: '', onOpenPending: () => {}, onOpenProject: () => {},
  })
  assert.equal(railSectionsOf(bare).length, 3)
})

/** A DOM node stand-in: `matches` maps a selector to the node `closest` returns. */
function fakeNode(options = {}) {
  const matches = options.matches || {}
  const attributes = options.attributes || {}
  return {
    textContent: options.textContent,
    getAttribute(name) { return Object.hasOwn(attributes, name) ? attributes[name] : null },
    closest(selector) { return Object.hasOwn(matches, selector) ? matches[selector] : null },
  }
}

test('only a whole-token absolute path becomes a file link', async () => {
  const { isFilePathToken, resourcePathOf } = (await loadPlugin()).__internals
  assert.equal(isFilePathToken('/Users/didi/Project/workspace/商机判重与融合/sim_fusion_1126_county_stats.xlsx'), true)
  assert.equal(isFilePathToken('/tmp/report.md'), true)
  assert.equal(isFilePathToken('/'), false)
  assert.equal(isFilePathToken(''), false)
  assert.equal(isFilePathToken(undefined), false)
  assert.equal(isFilePathToken('report.md'), false, 'a relative path names no host file')
  assert.equal(isFilePathToken('/Users/a report.md'), false, 'whitespace means the token is not one path')
  assert.equal(isFilePathToken('cat /Users/a/report.md'), false, 'a command is not a path')

  assert.equal(resourcePathOf('dsh-resource://file/session/s%3A1/Users/didi/%E6%8A%A5%E5%91%8A.md'), '/Users/didi/报告.md')
  assert.equal(resourcePathOf('dsh-resource://file/session/s1/'), '/')
  assert.equal(resourcePathOf('https://example.com/a.md'), undefined)
  assert.equal(resourcePathOf(undefined), undefined)
})

test('a click target resolves to its file path from every rendering the panel shows', async () => {
  const { filePathOfTarget } = (await loadPlugin()).__internals
  const path = '/Users/didi/Project/workspace/商机判重与融合/sim_fusion_1126_county_stats.xlsx'

  const mention = fakeNode({ attributes: { title: path } })
  mention.closest = (selector) => (selector === 'button[class*="_fileMention_"]' ? mention : null)
  assert.equal(filePathOfTarget(mention), path, 'the stock chat file mention names its file in `title`')

  const code = fakeNode({ textContent: `  ${path}\n` })
  code.closest = (selector) => (selector === 'code' ? code : null)
  assert.equal(filePathOfTarget(code), path, 'an inline code span holding one path is a link')

  const fenced = fakeNode({ textContent: path, matches: { pre: {} } })
  fenced.closest = (selector) => (selector === 'code' ? fenced : selector === 'pre' ? {} : null)
  assert.equal(filePathOfTarget(fenced), undefined, 'a path inside a fenced block stays text')

  const anchor = fakeNode({ attributes: { href: 'dsh-resource://file/session/s1/Users/didi/a.md' } })
  anchor.closest = (selector) => (selector === 'a[href^="dsh-resource://file/"]' ? anchor : null)
  assert.equal(filePathOfTarget(anchor), '/Users/didi/a.md')

  const marked = fakeNode({ attributes: { 'data-sa-file-path': path } })
  marked.closest = (selector) => (selector === '[data-sa-file-path]' ? marked : null)
  assert.equal(filePathOfTarget(marked), path)

  const inPreview = fakeNode({ attributes: { 'data-sa-file-path': path } })
  inPreview.closest = (selector) => (selector === '.sa-preview' ? {} : selector === '[data-sa-file-path]' ? inPreview : null)
  assert.equal(filePathOfTarget(inPreview), undefined, 'the preview pane is reading material, not a launch target')

  assert.equal(filePathOfTarget(null), undefined)
  assert.equal(filePathOfTarget({}), undefined, 'a target without closest() is ignored')
})

test('a click opens, a right click menus, and nothing else is consumed', async () => {
  const { handleFileLinkEvent } = (await loadPlugin()).__internals
  const path = '/Users/didi/Project/workspace/report.md'
  const target = fakeNode({ attributes: { title: path } })
  target.closest = (selector) => (selector === 'button[class*="_fileMention_"]' ? target : null)
  const opened = []
  const menued = []
  const actions = { open: (value) => opened.push(value), menu: (...args) => menued.push(args) }
  const eventOf = () => ({ prevented: 0, stopped: 0, clientX: 32, clientY: 64, preventDefault() { this.prevented += 1 }, stopPropagation() { this.stopped += 1 } })

  const click = eventOf()
  assert.equal(handleFileLinkEvent(target, click, actions, 'click'), true)
  assert.deepEqual(opened, [path])
  assert.equal(click.prevented, 1)
  assert.equal(click.stopped, 1)

  const menu = eventOf()
  assert.equal(handleFileLinkEvent(target, menu, actions, 'contextmenu'), true)
  assert.equal(JSON.stringify(menued), JSON.stringify([[path, 32, 64]]))
  assert.equal(menu.prevented, 1)

  const plain = fakeNode()
  const ignored = eventOf()
  assert.equal(handleFileLinkEvent(plain, ignored, actions, 'click'), false)
  assert.equal(ignored.prevented, 0, 'an ordinary click is left to the view')
  assert.deepEqual(opened, [path])
  assert.equal(JSON.stringify(menued), JSON.stringify([[path, 32, 64]]))
})

test('the panel asks the host to open a path and reports the refusal verbatim', async () => {
  const { requestHostOpen } = (await loadPlugin()).__internals
  const requests = []
  const fetchOk = async (url, init) => {
    requests.push({ url, init })
    return { ok: true, status: 200, json: async () => ({ ok: true, path: '/Users/a.md' }) }
  }
  const opened = await requestHostOpen('/Users/a.md', 'open', { fetch: fetchOk })
  assert.equal(opened.ok, true)
  assert.equal(requests[0].url, '/superagent/api/open')
  assert.equal(requests[0].init.method, 'POST')
  assert.equal(requests[0].init.headers['x-superagent-request'], '1', 'the route keeps its same-origin marker')
  assert.deepEqual(JSON.parse(requests[0].init.body), { path: '/Users/a.md' })

  await requestHostOpen('/Users/a.md', 'reveal', { fetch: fetchOk })
  assert.deepEqual(JSON.parse(requests[1].init.body), { path: '/Users/a.md', action: 'reveal' })

  const refused = await requestHostOpen('/etc/passwd', 'open', {
    fetch: async () => ({ ok: false, status: 403, json: async () => ({ ok: false, code: 'outside-roots', error: 'outside the roots' }) }),
  })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'outside-roots')
  assert.equal(refused.error, 'outside the roots')

  const broken = await requestHostOpen('/Users/a.md', 'open', {
    fetch: async () => ({ ok: false, status: 500, json: async () => { throw new Error('not json') } }),
  })
  assert.equal(broken.code, 'http-500')
  assert.equal(broken.error, 'HTTP 500')

  const offline = await requestHostOpen('/Users/a.md', 'open', { fetch: async () => { throw new Error('Failed to fetch') } })
  assert.equal(offline.code, 'network')
  assert.match(offline.error, /Failed to fetch/)

  const noFetch = await requestHostOpen('/Users/a.md', 'open', { fetch: null })
  assert.equal(noFetch.code, 'no-fetch')
})

test('a host without the open route still opens through the stock session remote', async () => {
  const { stockOpenPath } = (await loadPlugin()).__internals
  const calls = []
  const ctx = {
    get: (name) => name === 'remote'
      ? { session: { openWorkspacePath: async (request) => { calls.push(request); return { ok: true, value: { opened: true } } } } }
      : undefined,
  }
  const missingRoute = { ok: false, code: 'http-404', error: 'HTTP 404' }
  const stockOpened = await stockOpenPath(ctx, '/Users/a.md', 'open', missingRoute)
  assert.equal(stockOpened.ok, true)
  assert.equal(JSON.stringify(calls), JSON.stringify([{ path: '/Users/a.md' }]))
  const revealed = await stockOpenPath(ctx, '/Users/a.md', 'reveal', missingRoute)
  assert.equal(revealed.ok, true)
  assert.equal(JSON.stringify(calls[1]), JSON.stringify({ path: '/Users/a.md', action: 'reveal' }))

  const refused = { ok: false, code: 'outside-roots', error: 'nope' }
  assert.equal(await stockOpenPath(ctx, '/Users/a.md', 'open', refused), refused, 'a real refusal is not retried')

  const stockFailure = {
    get: () => ({ session: { openWorkspacePath: async () => ({ ok: false, error: { code: 'gateway/internal', message: 'path open failed' } }) } }),
  }
  const failed = await stockOpenPath(stockFailure, '/Users/a.md', 'open', missingRoute)
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'stock')
  assert.equal(failed.error, 'path open failed')

  const thrown = { get: () => ({ session: { openWorkspacePath: async () => { throw new Error('carrier offline') } } }) }
  assert.match((await stockOpenPath(thrown, '/Users/a.md', 'open', missingRoute)).error, /carrier offline/)

  assert.equal(await stockOpenPath({ get: () => undefined }, '/Users/a.md', 'open', missingRoute), missingRoute)
  assert.equal(await stockOpenPath(undefined, '/Users/a.md', 'open', missingRoute), missingRoute)
})

test('every opener refusal becomes one localized reason for the toast', async () => {
  const { openFailureText } = (await loadPlugin()).__internals
  const keys = {
    'not-absolute': 'fileOpenErrorAbsolute',
    'not-found': 'fileOpenErrorMissing',
    forbidden: 'fileOpenErrorDenied',
    'outside-roots': 'fileOpenErrorOutside',
    'launch-failed': 'fileOpenErrorLaunch',
    'unsupported-platform': 'fileOpenErrorUnsupported',
    unavailable: 'fileOpenErrorUnsupported',
    'no-fetch': 'fileOpenErrorUnsupported',
    'bad-request': 'fileOpenErrorBadRequest',
    network: 'fileOpenErrorNetwork',
  }
  for (const [code, key] of Object.entries(keys)) {
    assert.equal(openFailureText((value) => value, { code }), key, code)
  }
  assert.equal(openFailureText((value) => value, { code: 'http-500', error: 'boom' }), 'boom')
  assert.equal(openFailureText((value) => value, { code: 'http-500' }), 'fileOpenErrorUnknown')
  assert.equal(openFailureText((value) => value, undefined), 'fileOpenErrorUnknown')
})

test('the file menu offers open, reveal, copy, and preview in that order', async () => {
  const plugin = await loadPlugin()
  const { FileMenu } = plugin.__internals
  const node = FileMenu({ t: (key) => key, menu: { path: '/Users/didi/Project/workspace/report.xlsx', x: 10, y: 20 }, onClose() {}, onPick() {} })
  assert.equal(node.props.role, 'menu')
  assert.equal(node.props.className, 'sa-file-menu')
  const [, items] = node.children
  const ids = items.map((item) => item.props['data-sa-file-action'])
  assert.equal(ids.join(','), 'open,reveal,copy,preview')
  assert.equal(items.map((item) => item.props.role).join(','), 'menuitem,menuitem,menuitem,menuitem')
  assert.equal(items.map((item) => item.children[0]).join(','),
    'fileMenuOpen,fileMenuRevealManager,fileMenuCopyPath,fileMenuPreview')
  assert.equal(node.children[0].props.title, '/Users/didi/Project/workspace/report.xlsx')
  assert.equal(node.children[0].children[0], 'report.xlsx')
})

test('both dictionaries carry the open, reveal, and copy copy', async () => {
  const plugin = await loadPlugin()
  const registered = []
  plugin.apply({
    effect(callback) { callback(); return () => {} },
    locale: { register(namespace, dictionaries) { registered.push(dictionaries) }, bind() { return (key) => key } },
    slots: { inject(name, callback) { callback(); return () => {} }, register() { return () => {} } },
  })
  const { zh, en } = registered[0]
  assert.equal(zh.fileOpenFailed, '打开失败：{error}')
  assert.equal(zh.fileMenuOpen, '打开文件')
  assert.equal(zh.fileMenuRevealFinder, '在 Finder 中显示')
  assert.equal(zh.fileMenuCopyPath, '复制路径')
  assert.equal(zh.copyPathDone, '已复制路径')
  assert.equal(en.fileOpenFailed, 'Open failed: {error}')
  assert.equal(en.fileMenuOpen, 'Open file')
  assert.equal(en.fileMenuRevealFinder, 'Reveal in Finder')
  assert.equal(en.fileMenuCopyPath, 'Copy path')
  for (const key of Object.keys(zh)) assert.ok(Object.hasOwn(en, key), `en is missing ${key}`)
})
