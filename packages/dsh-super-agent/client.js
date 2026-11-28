window.__ModuleLoader__.load({
  id: '@local/dsh-super-agent',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    // Stock Markdown primitive used by the built-in conversation surface.
    // It is a static module in the Web client loader; keep a defensive
    // fallback so a future loader change cannot blank the panel.
    const primitives = (() => {
      try { return require('@deepseek-ai/dsh-client-ui-primitives') } catch { return undefined }
    })()
    // React.memo/forwardRef components are objects with a $$typeof marker, not
    // functions; accepting only functions silently downgraded every Markdown
    // surface to plain text.
    const isElementType = (value) => typeof value === 'function'
      || (value !== null && typeof value === 'object' && value.$$typeof !== undefined)
    const MarkdownText = primitives && isElementType(primitives.MarkdownText) ? primitives.MarkdownText : undefined
    const NS = 'dshSuperAgent'
    const PANEL_ID = 'superagent'
    const API = '/superagent/api'
    const REQUEST_HEADER = { 'x-superagent-request': '1' }
    const SELECTED_KEY = 'dsh-super-agent:selected'
    const STOCK_CHAT_KEY = 'dsh-super-agent:stock-chat'
    const RAIL_VISIBLE_KEY = 'dsh-super-agent:rail'
    const RAIL_SECTION_KEYS = {
      conversations: 'dsh-super-agent:rail:conversations',
      pending: 'dsh-super-agent:rail:pending',
      progress: 'dsh-super-agent:rail:progress',
    }
    // Rail keys contributed by the optional private module are namespaced so a
    // module that disappears leaves its stored state harmlessly behind.
    const EXTENSION_PREFIX = 'ext:'
    const extensionRailKey = (id) => `${EXTENSION_PREFIX}${id}`
    const extensionStorageKey = (section) => `dsh-super-agent:rail:${section}`
    // The rail list keeps one short paragraph per item; the item dialog shows
    // that same report without a character limit.
    const PROGRESS_SUMMARY_CHARS = 220
    const PROGRESS_ITEMS_PER_PROJECT = 6
    // Optional private-module sections refresh once a minute and pause while
    // the page is hidden.
    const EXTENSIONS_POLL_MS = 60_000
    const OTHER_PROJECT_ID = '__other__'
    // Only work touched in this window is listed; the rest stays in each
    // item's own report history.
    const PROGRESS_RECENT_WINDOW_MS = 48 * 60 * 60 * 1000
    // Two titles from the same project merge when their token sets overlap at
    // least this much, or when they share a requirement/file identifier.
    const PROGRESS_SIMILARITY = 0.6
    const PROGRESS_MIN_SHARED_TOKENS = 3
    const TAG_FILTER_KEY = 'dsh-super-agent:tag-filter'
    const MAX_WORKER_TAGS = 8
    const MAX_TAG_CHARS = 24
    const TAG_FILTER_LIMIT = 32
    const TAG_HUES = [358, 12, 26, 40, 52, 68, 84, 100, 118, 136, 152, 168, 184, 198, 212, 226, 240, 254, 268, 282, 296, 310, 324, 340]
    const PENDING_ANSWER_DISMISS_MS = 1800
    const SURFACE_STOCK = 'stock'
    const SURFACE_CUSTOM = 'custom'
    // The conversation this panel is currently showing; used by the sidebarRight
    // fallback below when a link click needs a session to mount a surface for.
    let activeSessionId = undefined
    // Workspace → Session map learned from the conversation catalog. A file
    // mention in this panel names its absolute path; the address built by the
    // framework carries the *viewing* conversation's session, which may be the
    // Super Agent (super) session rather than the worker session whose
    // workspace actually contains the file. Rewriting the address to the
    // owning workspace's session keeps the built-in previewer inside that
    // session's workspace instead of refusing with `outside-workspace`.
    let knownWorkspaces = []

    /** The workspace entry (session + root) that owns an absolute path, if any. */
    function ownerWorkspaceOfPath(path) {
      const value = String(path || '').replace(/\/+$/, '')
      if (!value.startsWith('/')) return undefined
      let best
      for (const entry of knownWorkspaces) {
        if (value === entry.workspacePath || value.startsWith(entry.workspacePath + '/')) {
          if (best === undefined || entry.workspacePath.length > best.workspacePath.length) best = entry
        }
      }
      return best
    }

    /** Lazy handle on the md-editor plugin's pure Markdown renderer (HTML output). */
    let markdownRenderer
    let markdownRendererLooked = false
    function markdownRendererOf(requireFn) {
      if (!markdownRendererLooked) {
        markdownRendererLooked = true
        try {
          const mod = requireFn ? requireFn('@local/dsh-md-editor') : undefined
          const internals = mod && (mod.__internals || mod.default && mod.default.__internals)
          if (internals && typeof internals.renderMarkdown === 'function') markdownRenderer = internals
        } catch { markdownRenderer = undefined }
      }
      return markdownRenderer
    }

    /** Join a document's directory with a relative image path. */
    function absoluteImagePath(documentPath, src) {
      const value = String(src || '')
      if (value.startsWith('/')) return value
      const document = String(documentPath || '')
      const at = document.lastIndexOf('/')
      if (at === -1) return value
      return `${document.slice(0, at)}/${value}`
    }

    /** Build a `dsh-resource://file/session/<id>/<path>` address for an absolute path. */
    function fileAddressForPath(sessionId, path) {
      const encodeSegment = (segment) => encodeURIComponent(segment).replace(/%3A/gi, ':')
      const normalized = String(path || '').replace(/\\/g, '/')
      const encodedPath = normalized.split('/').map(encodeSegment).join('/')
      return `dsh-resource://file/session/${encodeSegment(sessionId)}/${encodedPath}`
    }

    // ---- opening a file on the Host desktop -------------------------------
    // A webview has no "open with the default application" entry in its own
    // context menu, so the panel supplies both halves itself: the click that
    // asks the Host to launch the file, and a menu of its own on right click.

    // One link is one whole token: no whitespace, so a path quoted inside a
    // command stays inert, and no quote or shell characters, so a Markdown
    // code span that merely mentions a path is not mistaken for a link.
    const FILE_PATH_TOKEN = /^\/[^\s"'`<>|]+$/

    /** Whether one text token names an absolute host path. */
    function isFilePathToken(value) {
      const text = value === undefined || value === null ? '' : String(value)
      return text.length > 1 && FILE_PATH_TOKEN.test(text)
    }

    /** The absolute path inside a `dsh-resource://file/session/<id>/<path>` address, or undefined. */
    function resourcePathOf(address) {
      const text = address === undefined || address === null ? '' : String(address)
      const match = /^dsh-resource:\/\/file\/session\/([^/]+)\/(.*)$/.exec(text)
      if (match === null) return undefined
      try {
        return '/' + match[2].split('/').map((segment) => decodeURIComponent(segment)).join('/')
      } catch {
        return undefined
      }
    }

    /**
     * The path a click or context menu landed on, or undefined.
     *
     * Four renderings name a file: the panel's own `data-sa-file-path` marker,
     * the stock chat's file-mention button, a `dsh-resource://file/` anchor,
     * and an inline code span whose whole text is one path. The preview pane is
     * excluded: a path inside it is reading and editing material, not a launch
     * action.
     * @param {unknown} target The event target.
     * @returns {string|undefined} The absolute path, when the target names one.
     */
    function filePathOfTarget(target) {
      if (target === null || target === undefined) return undefined
      if (typeof target.closest !== 'function') return undefined
      if (target.closest('.sa-preview') !== null) return undefined
      const explicit = target.closest('[data-sa-file-path]')
      if (explicit !== null) {
        const value = explicit.getAttribute('data-sa-file-path')
        if (isFilePathToken(value)) return String(value)
      }
      const mention = target.closest('button[class*="_fileMention_"]')
      if (mention !== null) {
        const value = mention.getAttribute('title')
        if (isFilePathToken(value)) return String(value)
      }
      const link = target.closest('a[href^="dsh-resource://file/"]')
      if (link !== null) {
        const value = resourcePathOf(link.getAttribute('href'))
        if (value !== undefined) return value
      }
      const code = target.closest('code')
      if (code !== null && code.closest('pre') === null) {
        const text = code.textContent === undefined || code.textContent === null ? '' : String(code.textContent)
        const trimmed = text.trim()
        if (isFilePathToken(trimmed)) return trimmed
      }
      return undefined
    }

    /**
     * Route one panel click or context menu that landed on a file link.
     *
     * Exists as its own function so the delegated listeners stay thin and the
     * routing is testable without a live view.
     * @param {unknown} target The event target.
     * @param {{ preventDefault: Function, stopPropagation: Function, clientX?: number, clientY?: number }} event The DOM event.
     * @param {{ open: Function, menu: Function }} actions Panel handlers.
     * @param {'click'|'contextmenu'} kind Which gesture arrived.
     * @returns {boolean} Whether the event named a file and was consumed.
     */
    function handleFileLinkEvent(target, event, actions, kind) {
      const path = filePathOfTarget(target)
      if (path === undefined) return false
      event.preventDefault()
      event.stopPropagation()
      if (kind === 'contextmenu') actions.menu(path, event.clientX || 0, event.clientY || 0)
      else actions.open(path)
      return true
    }

    /** The reason copy for one opener refusal, localized by the panel. */
    const OPEN_ERROR_KEYS = {
      'bad-request': 'fileOpenErrorBadRequest',
      'not-absolute': 'fileOpenErrorAbsolute',
      'not-found': 'fileOpenErrorMissing',
      forbidden: 'fileOpenErrorDenied',
      'outside-roots': 'fileOpenErrorOutside',
      'launch-failed': 'fileOpenErrorLaunch',
      'unsupported-platform': 'fileOpenErrorUnsupported',
      unavailable: 'fileOpenErrorUnsupported',
      'no-fetch': 'fileOpenErrorUnsupported',
      network: 'fileOpenErrorNetwork',
      stock: 'fileOpenErrorLaunch',
    }

    /** One localized reason for an opener outcome. */
    function openFailureText(t, outcome) {
      const key = OPEN_ERROR_KEYS[outcome && outcome.code]
      if (key !== undefined) return t(key)
      const error = outcome && outcome.error !== undefined ? String(outcome.error) : ''
      return error.length > 0 ? error : t('fileOpenErrorUnknown')
    }

    /** The browser's platform family, used only to name the file manager. */
    function hostPlatform() {
      try {
        const value = typeof navigator === 'undefined' ? '' : String(navigator.platform || navigator.userAgent || '')
        if (/mac/i.test(value)) return 'darwin'
      } catch {
        // A missing navigator keeps the generic file-manager label.
      }
      return 'other'
    }

    /**
     * Ask the Host to hand one path to the desktop.
     * @param {string} path Absolute path as the panel displays it.
     * @param {'open'|'reveal'} action Default application or file-manager selection.
     * @param {{ fetch?: Function, api?: string }} [options] Injected transport, for tests.
     * @returns {Promise<{ ok: true } | { ok: false, code: string, error: string }>} The outcome.
     */
    async function requestHostOpen(path, action, options = {}) {
      const fetchFn = options.fetch !== undefined
        ? options.fetch
        : (typeof fetch === 'function' ? fetch : undefined)
      if (typeof fetchFn !== 'function') return { ok: false, code: 'no-fetch', error: 'fetch is unavailable' }
      const base = typeof options.api === 'string' ? options.api : API
      let response
      try {
        response = await fetchFn(`${base}/open`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { ...REQUEST_HEADER, 'content-type': 'application/json' },
          body: JSON.stringify(action === 'reveal' ? { path, action: 'reveal' } : { path }),
        })
      } catch (error) {
        return { ok: false, code: 'network', error: error && error.message ? error.message : String(error) }
      }
      const payload = await response.json().catch(() => undefined)
      if (response.ok === true && payload !== undefined && payload !== null && payload.ok === true) return { ok: true }
      const code = payload !== undefined && payload !== null && typeof payload.code === 'string' && payload.code.length > 0
        ? payload.code
        : `http-${response.status}`
      const error = payload !== undefined && payload !== null && typeof payload.error === 'string' && payload.error.length > 0
        ? payload.error
        : `HTTP ${response.status}`
      return { ok: false, code, error }
    }

    /**
     * Open through the stock Session remote.
     *
     * The Harness mounts one native opener of its own (`session.openWorkspacePath`),
     * so a Host that predates this panel's route still opens the file instead of
     * reporting a missing endpoint. Only a missing route falls back.
     * @param {object} ctx Client plugin context carrying the `remote` service.
     * @param {string} path Absolute path.
     * @param {'open'|'reveal'} action Default application or file-manager selection.
     * @param {{ ok: false, code: string, error: string }} failure The route's own refusal.
     * @returns {Promise<{ ok: true } | { ok: false, code: string, error: string }>} The outcome.
     */
    async function stockOpenPath(ctx, path, action, failure) {
      if (failure.code !== 'http-404' && failure.code !== 'unavailable') return failure
      let session
      try {
        // Reading a namespace property on a context that did not declare the
        // inject throws, so the lookup and the access share one guard.
        const remote = ctx !== undefined && ctx !== null && typeof ctx.get === 'function' ? ctx.get('remote') : undefined
        session = remote === undefined || remote === null ? undefined : remote.session
      } catch {
        session = undefined
      }
      if (session === undefined || session === null || typeof session.openWorkspacePath !== 'function') return failure
      let result
      try {
        result = await session.openWorkspacePath(action === 'reveal' ? { path, action: 'reveal' } : { path })
      } catch (error) {
        return { ok: false, code: 'stock', error: error && error.message ? error.message : String(error) }
      }
      if (result !== undefined && result !== null && result.ok === true) return { ok: true }
      const reason = result !== undefined && result !== null && result.error !== undefined
        ? (result.error.message || result.error.code || 'open failed')
        : 'open failed'
      return { ok: false, code: 'stock', error: String(reason) }
    }

    /** How long one toast stays on screen. */
    const TOAST_MS = 6000

    /**
     * The panel's own file menu.
     *
     * Renders every action the desktop can perform on one path, including the
     * copy fallback that works where launching is refused.
     */
    function FileMenu({ t, menu, onClose, onPick }) {
      React.useEffect(() => {
        const onKey = (event) => { if (event.key === 'Escape') onClose() }
        const onDown = (event) => {
          const target = event.target
          const inside = target !== null && target !== undefined && typeof target.closest === 'function'
            && target.closest('.sa-file-menu') !== null
          if (!inside) onClose()
        }
        window.addEventListener('keydown', onKey)
        window.addEventListener('mousedown', onDown, true)
        window.addEventListener('scroll', onClose, true)
        return () => {
          window.removeEventListener('keydown', onKey)
          window.removeEventListener('mousedown', onDown, true)
          window.removeEventListener('scroll', onClose, true)
        }
      }, [onClose])
      const items = [
        { id: 'open', label: t('fileMenuOpen') },
        { id: 'reveal', label: hostPlatform() === 'darwin' ? t('fileMenuRevealFinder') : t('fileMenuRevealManager') },
        { id: 'copy', label: t('fileMenuCopyPath') },
        { id: 'preview', label: t('fileMenuPreview') },
      ]
      const width = 236
      const viewportWidth = typeof window === 'undefined' ? 1024 : (window.innerWidth || 1024)
      const viewportHeight = typeof window === 'undefined' ? 768 : (window.innerHeight || 768)
      const left = Math.max(8, Math.min(menu.x, viewportWidth - width - 8))
      const top = Math.max(8, Math.min(menu.y, viewportHeight - 22 * items.length - 46))
      return h('div', {
        className: 'sa-file-menu',
        role: 'menu',
        style: { left: `${left}px`, top: `${top}px`, width: `${width}px` },
      },
        h('div', { className: 'sa-file-menu-path', title: menu.path }, basename(menu.path)),
        items.map((item) => h('button', {
          key: item.id,
          type: 'button',
          role: 'menuitem',
          className: 'sa-file-menu-item',
          'data-sa-file-action': item.id,
          onClick: () => onPick(item.id),
        }, item.label)))
    }

    /** Locale dictionaries; every visible string lives here. */
    const DICT = {
      zh: {
        title: 'Super Agent',
        subtitle: '把任务分发给持久的工作会话，并在这里跟踪进度。',
        conversations: '对话',
        pending: '待决策项',
        pendingEmpty: '没有待决策的问题。',
        pendingAnswerLabel: '回答',
        pendingPlaceholder: '输入你的回答，或选择上方选项…',
        pendingSubmit: '提交回答',
        pendingSubmitting: '提交中…',
        pendingAnswered: '已回答',
        pendingAnswerRequired: '请选择选项或输入回答。',
        pendingSubmitFailed: '提交回答失败',
        pendingCardHint: '回答会作为用户消息发送给 Super Agent。',
        pendingOptions: '{count} 个选项',
        pendingUpdated: '已更新 · r{revision}',
        pendingRevisionTooltip: '第 {revision} 版（上一版为第 {previousRevision} 版）\n上一版问题：{question}\n上一版上下文：{context}\n上一版选项：{options}',
        pendingOpen: '打开待决策项',
        pendingDismiss: '关闭回答卡片',
        expandConversations: '展开对话列表',
        collapseConversations: '折叠对话列表',
        expandPending: '展开待决策项',
        collapsePending: '折叠待决策项',
        progressSummary: '进度总结',
        expandProgress: '展开进度总结',
        collapseProgress: '折叠进度总结',
        progressOpenDetail: '查看进展全文',
        progressOpenProject: '查看项目进度',
        progressProjectLine: '共 {count} 项在推进：{items}',
        progressProjectLineMore: ' 等 {count} 项',
        progressProjectOverview: '项目概览',
        progressProjectOverviewLine: '共 {count} 个事项、{conversations} 个会话在近 48 小时内有更新；最近更新 {time}。',
        progressItemStatus: '状态',
        progressItemSessions: '会话',
        expandSection: '展开',
        collapseSection: '折叠',
        progressFullSummary: '进展概要全文',
        progressSessions: '{count} 个会话',
        progressWindow: '近 48 小时',
        progressWorkers: '{count} 个 worker',
        progressWorkersAndSessions: '{workers} 个 worker / {sessions} 个会话',
        progressStaleHidden: '已隐藏 {count} 个 48 小时前的事项',
        progressMergedFrom: '合并 {count} 个会话',
        progressHistory: '更早的进展（{count} 条）',
        progressMissing: '该事项已不存在',
        progressProjects: '{count} 个项目',
        progressItems: '{count} 个事项',
        progressEmptyProject: '暂无事项',
        progressNoSummary: '暂无进展总结',
        otherWorkspaces: '其他工作区',
        superConversations: 'Super Agent 对话',
        workers: '工作会话',
        otherWorkers: '其他工作会话',
        newConversation: '新建对话',
        newConversationTitle: '新建 Super Agent 对话',
        conversationTitle: '对话标题',
        workspace: 'Workspace',
        newWorkspace: '新建 workspace',
        workspacePath: '目录路径（留空则在状态目录下创建）',
        create: '创建',
        cancel: '取消',
        close: '关闭',
        send: '发送',
        sending: '发送中…',
        stop: '停止',
        stopped: '已停止',
        placeholder: '告诉 Super Agent 你想完成什么；它会决定是否分发给 worker…',
        workerPlaceholder: '这是 worker 对话；请回到 Super Agent 分派后续工作。',
        emptyTitle: '开始与 Super Agent 对话',
        emptyBody: '描述目标、期望结果和可用的 workspace。Super Agent 会创建 worker 并持续汇报进度。',
        emptyHistory: '还没有对话。',
        loading: '加载中…',
        loadFailed: '无法连接 Super Agent 插件。',
        retry: '重试',
        openInDsh: '在 DSH 中打开',
        previewUnsupported: '该类型不支持在面板内预览，可切换到侧栏打开。',
        openInSidebar: '在侧栏打开',
        openFile: '用默认应用打开',
        fileOpenFailed: '打开失败：{error}',
        fileOpenErrorBadRequest: '路径无效',
        fileOpenErrorAbsolute: '路径必须是绝对路径',
        fileOpenErrorMissing: '文件不存在或已被移动',
        fileOpenErrorDenied: '没有权限访问该路径',
        fileOpenErrorOutside: '该路径不在允许打开的目录内',
        fileOpenErrorLaunch: '系统无法用默认应用打开该文件',
        fileOpenErrorUnsupported: '当前环境不支持打开本地文件',
        fileOpenErrorNetwork: '与宿主连接失败',
        fileOpenErrorUnknown: '未知错误',
        fileMenuOpen: '打开文件',
        fileMenuRevealFinder: '在 Finder 中显示',
        fileMenuRevealManager: '在文件管理器中显示',
        fileMenuCopyPath: '复制路径',
        fileMenuPreview: '在面板中预览',
        copyPathDone: '已复制路径',
        copyPathFailed: '复制失败：{error}',
        copyPathUnavailable: '浏览器不支持剪贴板',
        saveIdle: '已同步',
        saveSaving: '保存中…',
        saveSaved: '已保存',
        saveConflict: '文件已被外部修改（本地内容已保留）',
        saveFailed: '保存失败：{error}',
        previewLoadFailed: '无法加载预览：{error}',
        overwriteSave: '覆盖保存',
        sheetTruncated: '仅显示前 200 行 / 30 列；可在侧栏查看完整内容。',
        sheetTooLarge: '表格文件过大（>20MB），请在侧栏打开。',
        previewFullscreen: '全屏预览',
        previewRestore: '退出全屏',
        showHistoryShort: '历史',
        openFull: '打开完整对话',
        backToSuper: '返回 Super Agent',
        workerBanner: '这是一个由 Super Agent 创建的 worker 对话。你可以查看完整过程；后续指令由 Super Agent 发送。',
        parent: '上级',
        noParent: '没有上级对话',
        justNow: '刚刚',
        minutesAgo: '{count} 分钟前',
        hoursAgo: '{count} 小时前',
        daysAgo: '{count} 天前',
        statusRunning: '运行中',
        statusDispatching: '启动中',
        statusWaiting: '空闲',
        statusNeedsInput: '等待回复',
        statusFailed: '失败',
        statusStopped: '已停止',
        statusPaused: '已暂停',
        statusIdle: '空闲',
        agent: 'Super Agent',
        worker: 'Worker',
        you: '你',
        progress: '进度',
        result: '结果',
        toolCall: '工具调用',
        toolResult: '工具结果',
        stoppedTurn: '本轮已停止',
        failedTurn: '本轮失败',
        interrupted: '已中断',
        showHistory: '显示历史',
        hideHistory: '隐藏历史',
        refresh: '刷新',
        createFailed: '创建失败',
        sendFailed: '发送失败',
        openFailed: '无法打开该对话',
        untitled: '未命名',
        workspaceFallback: 'workspace',
        workerCount: '{count} 个 worker',
        workerRunningCount: '{count} 个运行中',
        workerTags: '标签',
        tagPlaceholder: '添加标签…',
        addTag: '添加',
        removeTag: '移除标签',
        tagLimit: '每个 worker 最多 {count} 个标签',
        tagSaveFailed: '标签保存失败',
        tagFilter: '按标签筛选',
        tagFilterActive: '{count} 个筛选',
        tagFilterClear: '清除标签筛选',
        tagFilterHint: '显示带有任一选中标签的 worker（any 语义）。',
        tagFilterWorkers: '{shown}/{total} 个 worker',
        noWorkersWithTags: '没有带有这些标签的 worker。',
        tagsEmpty: '还没有标签',
        turnTagLegend: '轮次颜色',
        turnTagsTitle: '第 {turn} 轮 · {tags}',
        copy: '复制',
        copied: '已复制',
        codeBlock: '代码',
        wrap: '自动换行',
        unwrap: '不换行',
        footnotes: '脚注',
        workersRunning: '{count} 个 worker 运行中',
        noWorkersRunning: '没有运行中的 worker',
        balance: '余额',
        balanceTitle: '账户余额',
        usagePanelTitle: '余额与用量',
        spendTitle: '滚动 24h（本地计算）',
        last24h: '24h',
        apiKey: 'API 密钥',
        account: '账户',
        unknownProvider: '未知路由',
        inputTokens: '输入',
        outputTokens: '输出',
        cacheReadTokens: '缓存读',
        cacheWriteTokens: '缓存写',
        usageRequests: '{count} 次请求',
        usageLastRequest: '最近一次',
        usageNote: '金额来自 DeepSeek Platform 的私有页面用量接口（未文档化，可能随时变动），按界面时区取“今日”日历日桶；token 来自本地会话日志，是精确的滚动 24 小时汇总。两者窗口不同，不能相加或互相换算；平台没有公开的按密钥计费 API。',
        today: '今日',
        platformDayLabel: '今日（Platform 日，含时区）',
        platformPrivateTag: '私有/未文档化',
        apiKeysTitle: 'API 密钥 · 今日（Platform 日，含时区）',
        platformSpendTitle: '今日消费（Platform 日，含时区；私有接口）',
        rollingLabel: '滚动 24h（本地计算）',
        localTag: '本地',
        differentWindows: '金额与 token 是不同窗口，不能相加或互相换算。',
        platformDisabled: '已通过配置禁用 Platform 私有接口，仅显示本地 token',
        platformUnavailable: 'Platform 私有用量接口不可用，仅显示本地滚动 24h token',
        platformSignedOut: '登录 DeepSeek 后可显示每个密钥的今日消费',
        noPlatformSpend: '今日没有消费记录',
        keyFallback: '密钥 {id}',
        balanceSignedOut: '登录 DeepSeek 后显示余额',
        balanceUnavailable: '无法读取余额',
        usageUnavailable: '无法读取本地用量',
        usagePartial: '部分会话日志不可读，token 为下限',
        noUsage: '最近 24 小时没有模型调用',
        usageRefresh: '刷新用量',
        usageUpdated: '更新于',
        bonusBalance: '赠送余额',
      },
      en: {
        title: 'Super Agent',
        subtitle: 'Delegate work to persistent worker conversations and follow their progress here.',
        conversations: 'Conversations',
        pending: 'Pending decisions',
        pendingEmpty: 'No pending decisions.',
        pendingAnswerLabel: 'Answer',
        pendingPlaceholder: 'Type your answer, or choose an option above…',
        pendingSubmit: 'Submit answer',
        pendingSubmitting: 'Submitting…',
        pendingAnswered: 'Answered',
        pendingAnswerRequired: 'Choose an option or enter an answer.',
        pendingSubmitFailed: 'Could not submit the answer',
        pendingCardHint: 'Your answer is sent to the Super Agent as a user message.',
        pendingOptions: '{count} options',
        pendingUpdated: 'Updated · r{revision}',
        pendingRevisionTooltip: 'Revision {revision} (previous was r{previousRevision})\nPrevious question: {question}\nPrevious context: {context}\nPrevious options: {options}',
        pendingOpen: 'Open pending decision',
        pendingDismiss: 'Dismiss answer card',
        expandConversations: 'Expand conversations',
        collapseConversations: 'Collapse conversations',
        expandPending: 'Expand pending decisions',
        collapsePending: 'Collapse pending decisions',
        progressSummary: 'Progress summary',
        expandProgress: 'Expand progress summary',
        collapseProgress: 'Collapse progress summary',
        progressOpenDetail: 'Open the full report',
        progressOpenProject: 'Open project progress',
        progressProjectLine: '{count} items in flight: {items}',
        progressProjectLineMore: ' and {count} more',
        progressProjectOverview: 'Overview',
        progressProjectOverviewLine: '{count} items across {conversations} sessions updated in the last 48 hours; newest update {time}.',
        progressItemStatus: 'Status',
        progressItemSessions: 'Sessions',
        expandSection: 'Expand',
        collapseSection: 'Collapse',
        progressFullSummary: 'Full progress report',
        progressSessions: '{count} sessions',
        progressWindow: 'last 48h',
        progressWorkers: '{count} workers',
        progressWorkersAndSessions: '{workers} workers / {sessions} sessions',
        progressStaleHidden: '{count} items older than 48h are hidden',
        progressMergedFrom: 'merged from {count} sessions',
        progressHistory: 'Earlier reports ({count})',
        progressMissing: 'This item is no longer available',
        progressProjects: '{count} projects',
        progressItems: '{count} items',
        progressEmptyProject: 'No items yet',
        progressNoSummary: 'No summary yet',
        otherWorkspaces: 'Other workspaces',
        superConversations: 'Super Agent conversations',
        workers: 'Workers',
        otherWorkers: 'Other workers',
        newConversation: 'New conversation',
        newConversationTitle: 'New Super Agent conversation',
        conversationTitle: 'Conversation title',
        workspace: 'Workspace',
        newWorkspace: 'New workspace',
        workspacePath: 'Directory path (blank uses the state directory)',
        create: 'Create',
        cancel: 'Cancel',
        close: 'Close',
        send: 'Send',
        sending: 'Sending…',
        stop: 'Stop',
        stopped: 'Stopped',
        placeholder: 'Tell the Super Agent what you want done; it decides what to delegate…',
        workerPlaceholder: 'This is a worker conversation. Return to the Super Agent to assign follow-up work.',
        emptyTitle: 'Start a conversation with the Super Agent',
        emptyBody: 'Describe the goal, the expected result, and the workspace to use. The Super Agent creates workers and keeps reporting progress.',
        emptyHistory: 'No conversations yet.',
        loading: 'Loading…',
        loadFailed: 'Could not reach the Super Agent plugin.',
        retry: 'Retry',
        openInDsh: 'Open in DSH',
        previewUnsupported: 'This file type cannot be previewed in the panel; open it in the sidebar.',
        openInSidebar: 'Open in sidebar',
        openFile: 'Open with default app',
        fileOpenFailed: 'Open failed: {error}',
        fileOpenErrorBadRequest: 'Invalid path',
        fileOpenErrorAbsolute: 'The path must be absolute',
        fileOpenErrorMissing: 'The file is missing or was moved',
        fileOpenErrorDenied: 'No permission to read that path',
        fileOpenErrorOutside: 'The path is outside the directories this panel may open',
        fileOpenErrorLaunch: 'The system could not open the file with its default app',
        fileOpenErrorUnsupported: 'This host cannot open local files',
        fileOpenErrorNetwork: 'The host connection failed',
        fileOpenErrorUnknown: 'Unknown error',
        fileMenuOpen: 'Open file',
        fileMenuRevealFinder: 'Reveal in Finder',
        fileMenuRevealManager: 'Reveal in file manager',
        fileMenuCopyPath: 'Copy path',
        fileMenuPreview: 'Preview in panel',
        copyPathDone: 'Path copied',
        copyPathFailed: 'Copy failed: {error}',
        copyPathUnavailable: 'This browser exposes no clipboard',
        saveIdle: 'Synced',
        saveSaving: 'Saving…',
        saveSaved: 'Saved',
        saveConflict: 'File changed externally (local content kept)',
        saveFailed: 'Save failed: {error}',
        previewLoadFailed: 'Could not load preview: {error}',
        overwriteSave: 'Overwrite',
        sheetTruncated: 'Showing the first 200 rows / 30 columns; open in the sidebar for the full file.',
        sheetTooLarge: 'Spreadsheet is too large (>20MB); open it in the sidebar.',
        previewFullscreen: 'Fullscreen preview',
        previewRestore: 'Exit fullscreen',
        showHistoryShort: 'History',
        openFull: 'Open full conversation',
        backToSuper: 'Back to Super Agent',
        workerBanner: 'This worker conversation was created by the Super Agent. You can inspect the full run; follow-up instructions are sent by the Super Agent.',
        parent: 'Parent',
        noParent: 'No parent conversation',
        justNow: 'just now',
        minutesAgo: '{count}m ago',
        hoursAgo: '{count}h ago',
        daysAgo: '{count}d ago',
        statusRunning: 'Running',
        statusDispatching: 'Starting',
        statusWaiting: 'Idle',
        statusNeedsInput: 'Needs reply',
        statusFailed: 'Failed',
        statusStopped: 'Stopped',
        statusPaused: 'Paused',
        statusIdle: 'Idle',
        agent: 'Super Agent',
        worker: 'Worker',
        you: 'You',
        progress: 'Progress',
        result: 'Result',
        toolCall: 'Tool call',
        toolResult: 'Tool result',
        stoppedTurn: 'Turn stopped',
        failedTurn: 'Turn failed',
        interrupted: 'interrupted',
        showHistory: 'Show history',
        hideHistory: 'Hide history',
        refresh: 'Refresh',
        createFailed: 'Could not create the conversation',
        sendFailed: 'Could not send the message',
        openFailed: 'Could not open that conversation',
        untitled: 'Untitled',
        workspaceFallback: 'workspace',
        workerCount: '{count} workers',
        workerRunningCount: '{count} running',
        workerTags: 'Tags',
        tagPlaceholder: 'Add tag…',
        addTag: 'Add',
        removeTag: 'Remove tag',
        tagLimit: 'At most {count} tags per worker',
        tagSaveFailed: 'Could not save the tags',
        tagFilter: 'Filter by tag',
        tagFilterActive: '{count} filters',
        tagFilterClear: 'Clear tag filters',
        tagFilterHint: 'Showing workers with any of the selected tags (any semantics).',
        tagFilterWorkers: '{shown}/{total} workers',
        noWorkersWithTags: 'No workers with these tags.',
        tagsEmpty: 'No tags yet',
        turnTagLegend: 'Turn colours',
        turnTagsTitle: 'Turn {turn} · {tags}',
        copy: 'Copy',
        copied: 'Copied',
        codeBlock: 'Code',
        wrap: 'Wrap',
        unwrap: 'Unwrap',
        footnotes: 'Footnotes',
        workersRunning: '{count} workers running',
        noWorkersRunning: 'No workers running',
        balance: 'Balance',
        balanceTitle: 'Account balance',
        usagePanelTitle: 'Balance & usage',
        spendTitle: 'Rolling 24h (local)',
        last24h: '24h',
        apiKey: 'API key',
        account: 'Account',
        unknownProvider: 'Unknown route',
        inputTokens: 'in',
        outputTokens: 'out',
        cacheReadTokens: 'cache read',
        cacheWriteTokens: 'cache write',
        usageRequests: '{count} requests',
        usageLastRequest: 'last',
        usageNote: 'Money comes from DeepSeek Platform’s private, undocumented dashboard usage endpoint and is the “today” calendar-day bucket in the UI timezone; it may change at any time. Tokens come from local Session logs and are an exact rolling 24-hour sum. The windows differ and cannot be added or converted; the platform exposes no documented per-key billing API.',
        today: 'Today',
        platformDayLabel: 'Today (Platform day, tz-aware)',
        platformPrivateTag: 'private/undocumented',
        apiKeysTitle: 'API keys · Today (Platform day, tz-aware)',
        platformSpendTitle: 'Today spend (Platform day, tz-aware; private endpoint)',
        rollingLabel: 'Rolling 24h (local)',
        localTag: 'local',
        differentWindows: 'Money and tokens cover different windows; they cannot be added or converted into each other.',
        platformDisabled: 'Platform private endpoint disabled by configuration; showing local tokens only',
        platformUnavailable: 'Platform private usage unavailable; showing local rolling-24h tokens only',
        platformSignedOut: 'Sign in to DeepSeek to show per-key spend today',
        noPlatformSpend: 'No spend recorded today',
        keyFallback: 'Key {id}',
        balanceSignedOut: 'Sign in to DeepSeek to see the balance',
        balanceUnavailable: 'Balance unavailable',
        usageUnavailable: 'Local usage unavailable',
        usagePartial: 'Some Session logs were unreadable; token totals are a lower bound',
        noUsage: 'No model calls in the last 24 hours',
        usageRefresh: 'Refresh usage',
        usageUpdated: 'Updated',
        bonusBalance: 'Bonus',
      },
    }

    const CSS = `
.sa-root { position: relative; display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: hidden;
  background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-size: 14px;
  --sa-table-border: #000; --sa-table-head-bg: #1f1f1f; --sa-table-head-fg: #fff; }
/* The dark palette keeps a mid-grey rule because pure black has no contrast
   against the dark layer stack; the header drops to true black, which still
   separates from the surface behind it. */
body[data-ds-dark-theme] .sa-root {
  --sa-table-border: #5a5a5a; --sa-table-head-bg: #000; --sa-table-head-fg: #f7f7f7; }
.sa-top { display: flex; align-items: center; gap: 12px; padding: 12px 18px; border-bottom: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1); flex: 0 0 auto; }
.sa-brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
.sa-brand-mark { display: grid; place-items: center; width: 34px; height: 34px; border-radius: 10px;
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent); color: var(--dsw-alias-brand-primary); flex: 0 0 auto; }
.sa-brand-text { min-width: 0; }
.sa-title { display: flex; align-items: baseline; gap: 7px; min-width: 0; font-size: 14px; font-weight: 650; letter-spacing: .01em; white-space: nowrap; }
.sa-title-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.sa-title-counts { flex: 0 0 auto; display: inline-flex; align-items: baseline; gap: 4px; color: var(--dsw-alias-label-secondary);
  font-size: 11.5px; font-weight: 500; font-variant-numeric: tabular-nums; letter-spacing: 0; }
.sa-worker-summary-total, .sa-worker-summary-running { font-variant-numeric: tabular-nums; }
.sa-worker-summary-sep { color: var(--dsw-alias-label-caption); }
.sa-rail-worker-summary { display: inline-flex; align-items: baseline; gap: 4px; max-width: 100%; font-size: 10.5px; font-weight: 500;
  color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden;
  text-overflow: ellipsis; }
.sa-rail-head-text { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.sa-subtitle { font-size: 12px; color: var(--dsw-alias-label-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sa-top-meta { display: flex; align-items: center; gap: 8px; margin-left: auto; flex: 0 0 auto; }
.sa-usage { position: relative; display: inline-flex; align-items: center; gap: 6px; flex: 0 0 auto; }
.sa-usage-chip { font: inherit; font-size: 12px; cursor: pointer; }
.sa-usage-chip .sa-usage-amount { color: var(--dsw-alias-label-primary); font-weight: 600; font-variant-numeric: tabular-nums; }
.sa-usage-balance .sa-usage-amount { min-width: 42px; text-align: right; }
.sa-usage-spend .sa-usage-amount { min-width: 30px; text-align: right; }
.sa-usage-chip.spend { gap: 5px; }
.sa-usage-chip.spend .sa-usage-window { color: var(--dsw-alias-label-caption); font-size: 10.5px; letter-spacing: .02em; text-transform: uppercase; }
.sa-usage-chip .sa-usage-caret { color: var(--dsw-alias-label-caption); margin-left: 1px; }
.sa-usage-chip[aria-expanded="true"] { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 36%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, var(--dsw-alias-bg-layer-2)); }
.sa-usage-pop { position: absolute; top: calc(100% + 8px); right: 0; z-index: 40; width: min(326px, 88vw);
  max-height: min(70vh, 520px); overflow-y: auto;
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-overlay);
  box-shadow: 0 16px 44px color-mix(in srgb, #000 24%, transparent); padding: 11px 12px; text-align: left; }
.sa-usage-pop-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
.sa-usage-pop-title { font-size: 12px; font-weight: 650; color: var(--dsw-alias-label-primary); }
.sa-usage-pop-time { margin-left: auto; font-size: 10.5px; color: var(--dsw-alias-label-caption); white-space: nowrap; }
.sa-usage-refresh { display: inline-grid; place-items: center; width: 22px; height: 22px; border-radius: 6px;
  border: 1px solid transparent; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.sa-usage-refresh:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.sa-usage-section { border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 8px; margin-top: 8px; }
.sa-usage-pop-head + .sa-usage-section { border-top: 0; padding-top: 0; margin-top: 0; }
.sa-usage-section-title { font-size: 10.5px; font-weight: 650; letter-spacing: .04em; text-transform: uppercase;
  color: var(--dsw-alias-label-caption); margin-bottom: 5px; }
.sa-usage-tag { margin-left: 6px; padding: 0 5px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1);
  font-size: 9.5px; font-weight: 500; letter-spacing: 0; text-transform: none; color: var(--dsw-alias-label-secondary); }
.sa-usage-window-note { margin: 2px 0 8px; font-size: 10.5px; line-height: 1.45; color: var(--dsw-alias-label-caption); }
.sa-usage-wallet { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; padding: 3px 0;
  font-size: 12.5px; color: var(--dsw-alias-label-secondary); }
.sa-usage-wallet strong { color: var(--dsw-alias-label-primary); font-weight: 600; font-variant-numeric: tabular-nums; }
.sa-usage-key { display: flex; flex-direction: column; gap: 2px; padding: 6px 0; border-top: 1px dashed var(--dsw-alias-border-l1); }
.sa-usage-key:first-of-type { border-top: 0; }
.sa-usage-key-head { display: flex; align-items: baseline; gap: 8px; }
.sa-usage-key-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 12.5px; color: var(--dsw-alias-label-primary); }
.sa-usage-key-kind { flex: 0 0 auto; font-size: 10.5px; color: var(--dsw-alias-label-caption); }
.sa-usage-key-total { margin-left: auto; flex: 0 0 auto; font-size: 12.5px; font-weight: 600;
  color: var(--dsw-alias-label-primary); font-variant-numeric: tabular-nums; }
.sa-usage-key-detail { font-size: 10.5px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.sa-usage-empty { padding: 3px 0 2px; font-size: 12px; color: var(--dsw-alias-label-secondary); line-height: 1.45; }
.sa-usage-note { margin-top: 9px; padding-top: 8px; border-top: 1px solid var(--dsw-alias-border-l1);
  font-size: 10.5px; line-height: 1.5; color: var(--dsw-alias-label-caption); }
.sa-chip { display: inline-flex; align-items: center; gap: 6px; max-width: 240px; padding: 4px 9px; border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2);
  font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sa-chip strong { color: var(--dsw-alias-label-primary); font-weight: 560; }
.sa-button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 32px; padding: 0 11px;
  border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 12.5px; cursor: pointer; white-space: nowrap; }
.sa-button:hover { background: var(--dsw-alias-bg-layer-2); }
.sa-button:disabled { opacity: .55; cursor: default; }
.sa-button.primary { background: var(--dsw-alias-brand-primary); border-color: transparent; color: #fff; }
.sa-button.primary:hover { filter: brightness(1.05); }
.sa-button.ghost { border-color: transparent; background: transparent; }
.sa-button.ghost:hover { background: var(--dsw-alias-bg-layer-2); }
.sa-icon-button { display: inline-grid; place-items: center; width: 32px; height: 32px; border-radius: 8px;
  border: 1px solid transparent; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.sa-icon-button:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.sa-body { display: flex; flex: 1 1 auto; min-height: 0; }
.sa-main { display: flex; flex-direction: column; flex: 1 1 auto; min-width: 0; min-height: 0; }
.sa-preview { display: flex; flex-direction: column; width: min(46%, 620px); min-width: 340px; min-height: 0;
  border-left: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); }
.sa-preview-head { display: flex; align-items: center; gap: 8px; padding: 8px 10px; flex: 0 0 auto;
  border-bottom: 1px solid var(--dsw-alias-border-l1); font-size: 12px; color: var(--dsw-alias-label-secondary); }
.sa-preview-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-preview-body { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 10px 14px; }
.sa-preview-body iframe { display: block; width: 100%; height: 100%; border: 0; background: #fff; }
.sa-preview-toolbar { display: flex; align-items: center; gap: 8px; flex: 0 0 auto; padding: 5px 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l1); font-size: 12px; color: var(--dsw-alias-label-secondary); }
.sa-save-state { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-save-state[data-kind="saved"] { color: var(--dsw-alias-label-secondary); }
.sa-save-state[data-kind="saving"] { color: var(--dsw-alias-label-secondary); }
.sa-save-state[data-kind="error"], .sa-save-state[data-kind="conflict"] { color: var(--dsw-alias-label-error, #d9534f); }
.sa-preview-split { display: flex; flex: 1 1 auto; min-height: 0; }
.sa-preview-source { flex: 1 1 50%; min-width: 0; min-height: 0; resize: none; border: 0; outline: none;
  border-right: 1px solid var(--dsw-alias-border-l1); padding: 10px 12px; background: transparent; color: inherit;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.55;
  overflow: auto; tab-size: 2; }
.sa-preview-render { flex: 1 1 50%; min-width: 0; min-height: 0; overflow: auto; padding: 10px 14px; }
.sa-preview-render .sa-preview-md { padding: 0; }
.sa-preview-md { font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }
.sa-preview-md h1, .sa-preview-md h2, .sa-preview-md h3, .sa-preview-md h4, .sa-preview-md h5, .sa-preview-md h6
  { margin: 1.1em 0 .5em; line-height: 1.3; font-weight: 600; }
.sa-preview-md h1 { font-size: 1.55em; } .sa-preview-md h2 { font-size: 1.32em; }
.sa-preview-md h3 { font-size: 1.16em; } .sa-preview-md h4 { font-size: 1.05em; }
.sa-preview-md p { margin: .6em 0; line-height: 1.65; }
.sa-preview-md ul, .sa-preview-md ol { margin: .5em 0; padding-left: 1.6em; }
.sa-preview-md li { margin: .2em 0; line-height: 1.6; }
.sa-preview-md blockquote { margin: .7em 0; padding: .15em 0 .15em .9em;
  border-left: 3px solid var(--dsw-alias-border-l3); color: var(--dsw-alias-label-secondary); }
.sa-preview-md hr { margin: 1.1em 0; border: 0; border-top: 1px solid var(--dsw-alias-border-l1); }
.sa-preview-md a { color: var(--dsw-alias-brand-primary); text-decoration: underline; }
.sa-preview-md code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .9em;
  padding: .1em .35em; border-radius: 4px; background: var(--dsw-alias-bg-layer-2); }
.sa-preview-md pre { margin: .8em 0; padding: 10px 12px; overflow: auto; border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2); font-size: 12px; line-height: 1.55; }
.sa-preview-md pre code { padding: 0; background: transparent; }
.sa-preview-md table { border-collapse: collapse; margin: .8em 0; font-size: 12.5px; }
.sa-preview-md th, .sa-preview-md td { text-align: left; }
.sa-preview-md img { max-width: 100%; }
.sa-preview[data-fullscreen="true"] { position: absolute; inset: 0; width: auto; min-width: 0; z-index: 30;
  border-left: 0; background: var(--dsw-alias-bg-layer-1); }
.sa-rail-restore { position: absolute; right: 8px; top: 76px; z-index: 12; width: 26px; height: 64px;
  display: inline-grid; place-items: center; border-radius: 8px; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary); font-size: 12px; writing-mode: vertical-rl; letter-spacing: .1em; }
.sa-rail-restore:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.sa-preview-note { padding: 12px 4px; font-size: 13px; color: var(--dsw-alias-label-secondary); }
.sa-preview-note strong { color: var(--dsw-alias-label-primary); }
.sa-preview-sheet { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
.sa-sheet-tabs { display: flex; gap: 4px; flex: 0 0 auto; padding: 4px 8px; overflow-x: auto;
  border-bottom: 1px solid var(--dsw-alias-border-l1); }
.sa-sheet-tab { appearance: none; border: 1px solid transparent; background: transparent; color: inherit;
  border-radius: 6px; padding: 2px 9px; font: inherit; font-size: 12px; cursor: pointer; white-space: nowrap; }
.sa-sheet-tab:hover { background: var(--dsw-alias-bg-layer-2); }
.sa-sheet-tab[data-active="true"] { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-2); }
.sa-sheet-scroll { flex: 1 1 auto; min-height: 0; overflow: auto; }
.sa-sheet-scroll table { border-collapse: collapse; font-size: 12px; min-width: 100%; }
.sa-sheet-scroll th, .sa-sheet-scroll td { border: 1px solid var(--dsw-alias-border-l2); padding: 2px 6px;
  white-space: pre; max-width: 320px; overflow: hidden; text-overflow: ellipsis; text-align: left; }
.sa-sheet-scroll th { position: sticky; top: 0; background: var(--sa-table-head-bg); color: var(--sa-table-head-fg);
  font-weight: 700; z-index: 1; }
/* One grid for every table the panel renders: the Markdown primitive inside
   conversations and notices, the Markdown file preview, and the spreadsheet
   preview. These selectors outrank each surface's own th/td rules, so the
   black rules and the deep bold header row look identical wherever a table
   appears; the surfaces keep their own layout (column widths, sticky headers,
   the wide-table scroll wrapper). */
.sa-root table { border-collapse: collapse; }
.sa-root table th, .sa-root table td { border: 1px solid var(--sa-table-border); padding: 8px 12px; }
.sa-root table th:first-child, .sa-root table td:first-child { padding-left: 12px; }
.sa-root table td:last-child { padding-right: 12px; }
/* The spreadsheet preview keeps its compact cell metrics; only the grid and
   the header palette come from the shared block. */
.sa-root .sa-sheet-scroll table th, .sa-root .sa-sheet-scroll table td { padding: 2px 6px; }
.sa-root table thead th { background: var(--sa-table-head-bg); color: var(--sa-table-head-fg); font-weight: 700; }
.sa-sheet-note { padding: 4px 10px; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.sa-chat { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 22px 26px 10px; }
.sa-stock { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
.sa-stock-progress { display: flex; align-items: center; gap: 8px; flex: 0 0 auto; padding: 7px 18px;
  border-bottom: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary); font-size: 12px; }
.sa-stock-progress .sa-dot { margin-top: 0; }
.sa-stock-progress .sa-stock-progress-sep { color: var(--dsw-alias-label-caption); }
.sa-stock-progress .sa-stock-progress-text { min-width: 0; overflow: hidden; text-overflow: ellipsis;
  white-space: nowrap; color: var(--dsw-alias-label-primary); }
.sa-stock-surface { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; overflow: hidden; }
.sa-stock-surface > [data-slot] { min-height: 0; }
.sa-stock-surface > [data-slot] > * { flex: 1 1 auto; min-height: 0; }
.sa-thread { width: 100%; max-width: 840px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
.sa-row { display: flex; flex-direction: column; gap: 5px; }
.sa-row.user { align-items: flex-end; }
.sa-row.assistant { align-items: flex-start; }
.sa-row-label { font-size: 11px; color: var(--dsw-alias-label-secondary); padding: 0 4px; }
.sa-bubble { max-width: min(100%, 700px); border-radius: 14px; padding: 10px 14px; line-height: 1.55; }
.sa-row.user .sa-bubble { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, var(--dsw-alias-bg-layer-1));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent); border-bottom-right-radius: 5px; }
.sa-row.assistant .sa-bubble { background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1);
  border-bottom-left-radius: 5px; }
.sa-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.sa-markdown { white-space: normal; }
.sa-markdown > :first-child { margin-top: 0; }
.sa-markdown > :last-child { margin-bottom: 0; }
.sa-markdown :where(pre, table) { max-width: 100%; }
.sa-notice .sa-notice-text.sa-markdown { white-space: normal; }
.sa-code { margin: 8px 0 0; padding: 10px 12px; border-radius: 9px; overflow-x: auto; background: color-mix(in srgb, #000 8%, var(--dsw-alias-bg-layer-2));
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.5; }
.sa-notice { display: flex; gap: 9px; align-items: flex-start; width: 100%; max-width: 780px; margin: 0 auto;
  padding: 9px 12px; border-radius: 10px; border: 1px dashed var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary); font-size: 12.5px; }
.sa-notice .sa-notice-mark { flex: 0 0 auto; color: var(--dsw-alias-brand-primary); margin-top: 1px; }
.sa-notice .sa-notice-body { min-width: 0; }
.sa-notice .sa-notice-summary { color: var(--dsw-alias-label-primary); font-weight: 560; }
.sa-notice .sa-notice-text { margin-top: 2px; white-space: pre-wrap; overflow-wrap: anywhere; }
/* The panel's own file menu and its failure toast. Both float above the
   conversation so a right click or a refused launch never moves the layout. */
.sa-file-menu { position: absolute; z-index: 50; display: flex; flex-direction: column; padding: 5px;
  border-radius: 10px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-elevated, var(--dsw-alias-bg-layer-1));
  box-shadow: 0 10px 32px rgba(0, 0, 0, .22); }
.sa-file-menu-path { padding: 4px 9px 6px; font-size: 11.5px; color: var(--dsw-alias-label-secondary);
  border-bottom: 1px solid var(--dsw-alias-border-l1); margin-bottom: 4px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-file-menu-item { appearance: none; border: 0; background: transparent; color: inherit; font: inherit;
  font-size: 12.5px; text-align: left; padding: 6px 9px; border-radius: 6px; cursor: pointer; }
.sa-file-menu-item:hover, .sa-file-menu-item:focus-visible { background: var(--dsw-alias-bg-layer-2); outline: none; }
.sa-toast { position: absolute; left: 50%; bottom: 22px; transform: translateX(-50%); z-index: 60;
  max-width: min(560px, 82%); padding: 8px 14px; border-radius: 9px; font-size: 12.5px; line-height: 1.5;
  color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-elevated, var(--dsw-alias-bg-layer-1));
  border: 1px solid var(--dsw-alias-border-l1); box-shadow: 0 10px 30px rgba(0, 0, 0, .22); overflow-wrap: anywhere; }
.sa-toast[data-tone="error"] { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }
.sa-tool { width: 100%; max-width: 780px; margin: 0 auto; border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 9px; background: var(--dsw-alias-bg-layer-1); padding: 7px 10px; font-size: 12px;
  display: flex; align-items: flex-start; gap: 8px; color: var(--dsw-alias-label-secondary); }
.sa-tool .sa-tool-name { color: var(--dsw-alias-label-primary); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.sa-tool .sa-tool-detail { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-tool.done { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 30%, var(--dsw-alias-border-l1)); }
.sa-tool.error { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, var(--dsw-alias-border-l1)); }
.sa-tool-details { margin-top: 3px; }
.sa-tool-details summary { cursor: pointer; color: var(--dsw-alias-label-secondary); font-size: 11.5px; user-select: none; }
.sa-tool-code { margin: 5px 0 0; padding: 7px 8px; max-height: 260px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere;
  border-radius: 6px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; line-height: 1.45; }
.sa-error-row { width: 100%; max-width: 780px; margin: 0 auto; padding: 8px 12px; border-radius: 9px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-state-error-primary); font-size: 12.5px; white-space: pre-wrap; }
.sa-typing { display: inline-flex; align-items: center; gap: 7px; color: var(--dsw-alias-label-secondary); font-size: 12px; padding: 2px 4px; }
.sa-typing i { width: 5px; height: 5px; border-radius: 50%; background: var(--dsw-alias-brand-primary); animation: sa-blink 1.1s infinite; }
.sa-typing i:nth-child(2) { animation-delay: .18s; }
.sa-typing i:nth-child(3) { animation-delay: .36s; }
@keyframes sa-blink { 0%, 80%, 100% { opacity: .25; transform: translateY(0); } 40% { opacity: 1; transform: translateY(-2px); } }
.sa-empty { flex: 1 1 auto; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; padding: 32px; text-align: center; }
.sa-empty h2 { margin: 0; font-size: 20px; }
.sa-empty p { margin: 0; max-width: 520px; color: var(--dsw-alias-label-secondary); line-height: 1.6; }
.sa-composer { flex: 0 0 auto; padding: 10px 26px 16px; }
.sa-composer-inner { max-width: 840px; margin: 0 auto; border: 1px solid var(--dsw-alias-border-l2); border-radius: 14px;
  background: var(--dsw-alias-bg-layer-1); padding: 9px 10px 9px 14px; display: flex; align-items: flex-end; gap: 10px;
  box-shadow: 0 2px 10px color-mix(in srgb, #000 7%, transparent); }
.sa-composer textarea { flex: 1 1 auto; min-height: 26px; max-height: 180px; resize: none; border: 0; outline: 0;
  background: transparent; color: var(--dsw-alias-label-primary); font: inherit; line-height: 1.55; padding: 5px 0; }
.sa-composer textarea::placeholder { color: var(--dsw-alias-label-secondary); }
.sa-composer-actions { display: flex; align-items: center; gap: 6px; flex: 0 0 auto; }
.sa-composer-hint { max-width: 840px; margin: 6px auto 0; color: var(--dsw-alias-label-secondary); font-size: 11px; display: flex; gap: 10px; }
.sa-composer-error { max-width: 840px; margin: 6px auto 0; color: var(--dsw-alias-state-error-primary); font-size: 12px; }
.sa-worker-banner { max-width: 840px; margin: 0 auto; width: 100%; display: flex; gap: 12px; align-items: center;
  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); border-radius: 12px; padding: 11px 13px; }
.sa-worker-banner p { margin: 0; flex: 1 1 auto; color: var(--dsw-alias-label-secondary); font-size: 12.5px; line-height: 1.5; }
.sa-rail { flex: 0 0 304px; width: 304px; min-height: 0; display: flex; flex-direction: column;
  border-left: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); }
.sa-rail-head { display: flex; align-items: center; gap: 8px; padding: 12px 13px 9px; }
.sa-rail-title { font-size: 12px; font-weight: 650; letter-spacing: .03em; text-transform: uppercase; color: var(--dsw-alias-label-secondary); }
.sa-rail-count { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.sa-rail-sections { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.sa-rail-section { display: flex; flex-direction: column; min-height: 0; }
.sa-rail-section.conversations { flex: 1 1 auto; }
.sa-rail-section.pending { flex: 0 1 auto; max-height: 46%; border-top: 1px solid var(--dsw-alias-border-l1); }
.sa-rail-section.pending.expanded { flex: 0 1 46%; }
.sa-rail-section.collapsed { flex: 0 0 auto; max-height: none; }
.sa-rail-section-head { display: flex; align-items: center; gap: 7px; width: 100%; padding: 9px 12px 7px;
  border: 0; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; cursor: pointer; text-align: left; }
.sa-rail-section-head:hover { color: var(--dsw-alias-label-primary); }
.sa-rail-section-title { flex: 0 0 auto; font-size: 12px; font-weight: 650; letter-spacing: .03em; text-transform: uppercase;
  color: var(--dsw-alias-label-secondary); }
.sa-rail-section-count { flex: 0 1 auto; min-width: 0; font-size: 11px; color: var(--dsw-alias-label-secondary);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-rail-section-head .sa-rail-chevron { flex: 0 0 auto; color: var(--dsw-alias-label-caption);
  transition: transform .15s ease; transform: rotate(0deg); }
.sa-rail-section.collapsed .sa-rail-section-head .sa-rail-chevron { transform: rotate(-90deg); }
.sa-rail-section-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 2px 8px 12px; }
/* Expanded, the list runs to the bottom of the rail; nothing caps its height,
   and the section shares the leftover space with an expanded conversation
   list. Collapsed, it is just its header row. */
.sa-rail-section.progress { flex: 0 0 auto; border-top: 1px solid var(--dsw-alias-border-l1); }
.sa-rail-section.progress.expanded { flex: 1 1 0; min-height: 0; max-height: none; }
.sa-rail-sections:has(.sa-rail-section.progress.expanded) .sa-rail-section.conversations:not(.collapsed) { flex: 1 1 0; min-height: 0; }
.sa-rail-section-note { flex: 0 0 auto; font-size: 10px; font-weight: 600; letter-spacing: .02em; padding: 1px 6px;
  border-radius: 999px; color: var(--dsw-alias-label-secondary); border: 1px solid var(--dsw-alias-border-l2); }
.sa-progress-stale { padding: 10px 8px 2px; color: var(--dsw-alias-label-caption); font-size: 10.5px; text-align: center; }
/* The dialog: backdrop + centred panel, above the rail, the preview pane, and
   the narrow-screen rail overlay (z-index 10) and fullscreen preview (30). */
.sa-modal { position: fixed; inset: 0; z-index: 60; display: flex; align-items: center; justify-content: center;
  padding: 24px; background: color-mix(in srgb, #000 52%, transparent); }
.sa-modal-panel { display: flex; flex-direction: column; width: min(760px, 92vw); max-height: min(80vh, 900px);
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 14px; background: var(--dsw-alias-bg-layer-1);
  box-shadow: 0 24px 64px color-mix(in srgb, #000 30%, transparent); overflow: hidden; outline: none; }
.sa-modal-head { display: flex; align-items: flex-start; gap: 12px; padding: 14px 16px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1); flex: 0 0 auto; }
.sa-modal-head-text { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1 1 auto; }
.sa-modal-title { font-size: 15px; font-weight: 650; color: var(--dsw-alias-label-primary); }
.sa-modal-subtitle { font-size: 11.5px; color: var(--dsw-alias-label-secondary); line-height: 1.4; }
.sa-modal-close { flex: 0 0 auto; }
.sa-modal-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 10px 14px 16px; }
.sa-progress-list { display: flex; flex-direction: column; gap: 6px; }
.sa-progress-project-row { width: 100%; display: flex; flex-direction: column; gap: 4px; text-align: left;
  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); border-radius: 10px;
  padding: 9px 11px; color: inherit; font: inherit; cursor: pointer; }
.sa-progress-project-row:hover { background: var(--dsw-alias-bg-layer-2); border-color: var(--dsw-alias-border-l2); }
.sa-progress-row-head { display: flex; align-items: center; gap: 7px; min-width: 0; }
.sa-progress-row-title { flex: 1 1 auto; min-width: 0; font-size: 12.5px; font-weight: 650;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-progress-row-count { flex: 0 0 auto; font-size: 10.5px; color: var(--dsw-alias-label-secondary); }
.sa-progress-row-summary { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
  font-size: 11.5px; line-height: 1.45; color: var(--dsw-alias-label-secondary); word-break: break-word; }
.sa-progress-row-time { display: flex; align-items: center; gap: 7px; font-size: 10.5px; color: var(--dsw-alias-label-caption); }
.sa-progress-row-conversations { padding-left: 7px; border-left: 1px solid var(--dsw-alias-border-l1); }
.sa-progress-project { margin-top: 7px; }
.sa-progress-project-head { display: flex; align-items: center; gap: 7px; padding: 6px 7px 5px; }
.sa-progress-index { flex: 0 0 auto; display: grid; place-items: center; min-width: 16px; height: 16px; padding: 0 4px;
  border-radius: 6px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary);
  font-size: 10px; font-weight: 650; font-variant-numeric: tabular-nums; }
.sa-progress-project-title { flex: 1 1 auto; min-width: 0; font-size: 11.5px; font-weight: 650;
  color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-progress-project-count { flex: 0 0 auto; font-size: 10.5px; color: var(--dsw-alias-label-secondary); }
.sa-progress-items { display: flex; flex-direction: column; gap: 3px; padding: 0 2px; }
.sa-progress-item { display: block; width: 100%; text-align: left; border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1); border-radius: 10px; padding: 8px 10px; color: inherit; font: inherit; cursor: pointer; }
.sa-progress-item:hover { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, var(--dsw-alias-border-l1));
  background: var(--dsw-alias-bg-layer-2); }
.sa-progress-item.current { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 32%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, var(--dsw-alias-bg-layer-1)); }
.sa-progress-item-head { display: flex; align-items: center; gap: 6px; }
.sa-progress-item-title { flex: 1 1 auto; min-width: 0; font-size: 12.5px; font-weight: 600;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-progress-detail-meta { display: flex; align-items: center; gap: 8px; padding: 10px 16px 0; flex: 0 0 auto; }
.sa-progress-detail-label { font-size: 10.5px; font-weight: 650; letter-spacing: .04em; text-transform: uppercase;
  color: var(--dsw-alias-label-secondary); }
.sa-progress-detail-text { white-space: pre-wrap; word-break: break-word; font-size: 13px; line-height: 1.62;
  color: var(--dsw-alias-label-primary); }
.sa-progress-detail-markdown { font-size: 13px; line-height: 1.62; color: var(--dsw-alias-label-primary); word-break: break-word; }
.sa-progress-detail-markdown > :first-child { margin-top: 0; }
.sa-progress-detail-markdown > :last-child { margin-bottom: 0; }
.sa-progress-detail-markdown p, .sa-progress-detail-markdown ul, .sa-progress-detail-markdown ol,
.sa-progress-detail-markdown pre, .sa-progress-detail-markdown table, .sa-progress-detail-markdown blockquote,
.sa-progress-detail-markdown h1, .sa-progress-detail-markdown h2, .sa-progress-detail-markdown h3,
.sa-progress-detail-markdown h4 { margin: 0 0 10px; }
.sa-progress-detail-markdown h1, .sa-progress-detail-markdown h2, .sa-progress-detail-markdown h3,
.sa-progress-detail-markdown h4 { font-size: 14px; font-weight: 650; }
.sa-progress-detail-markdown ul, .sa-progress-detail-markdown ol { padding-left: 20px; }
.sa-progress-detail-markdown li { margin: 2px 0; }
.sa-progress-detail-markdown pre { overflow-x: auto; padding: 10px 12px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }
.sa-progress-detail-markdown code { font-size: 12px; }
.sa-progress-detail-markdown table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.sa-progress-detail-markdown blockquote { border-left: 3px solid var(--dsw-alias-border-l2); padding-left: 10px;
  color: var(--dsw-alias-label-secondary); }
.sa-progress-detail-markdown a { color: var(--dsw-alias-brand-primary); }
.sa-progress-detail-merged { font-size: 10.5px; color: var(--dsw-alias-label-secondary); }
/* Sections contributed by the optional private module: same shell as the
   built-in ones, collapsed by default. */
.sa-rail-section.extensions { flex: 0 0 auto; border-top: 1px solid var(--dsw-alias-border-l1); }
.sa-rail-section.extensions.expanded { flex: 1 1 0; min-height: 0; max-height: none; }
.sa-ext-list { gap: 4px; }
.sa-ext-error { padding: 6px 8px 2px; color: var(--dsw-alias-state-error-primary); font-size: 10.5px; line-height: 1.4; }
.sa-ext-row { width: 100%; display: flex; align-items: flex-start; gap: 8px; text-align: left; border: 1px solid transparent;
  background: transparent; border-radius: 8px; padding: 6px 8px; color: inherit; font: inherit; cursor: pointer; }
.sa-ext-row:hover { background: var(--dsw-alias-bg-layer-2); }
.sa-ext-dot { flex: 0 0 auto; width: 7px; height: 7px; border-radius: 50%; margin-top: 5px; background: var(--dsw-alias-label-caption); }
.sa-ext-dot.error { background: var(--dsw-alias-state-error-primary); }
.sa-ext-dot.warn { background: var(--dsw-alias-state-warn-primary); }
.sa-ext-dot.info { background: var(--dsw-alias-brand-primary); }
.sa-ext-main { min-width: 0; flex: 1 1 auto; display: flex; flex-direction: column; gap: 2px; }
.sa-ext-title { font-size: 12px; font-weight: 560; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-ext-meta { font-size: 10.5px; color: var(--dsw-alias-label-secondary); min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-ext-meta.urgent { color: var(--dsw-alias-state-error-primary); font-weight: 600; }
.sa-ext-fields { display: flex; flex-direction: column; gap: 6px; margin-bottom: 12px; }
.sa-ext-field { display: flex; gap: 10px; font-size: 12.5px; }
.sa-ext-field-label { flex: 0 0 56px; color: var(--dsw-alias-label-secondary); font-size: 11px; }
.sa-ext-field-value { flex: 1 1 auto; min-width: 0; word-break: break-word; }
.sa-ext-field-value.error { color: var(--dsw-alias-state-error-primary); font-weight: 600; }
.sa-ext-field-value.warn { color: var(--dsw-alias-state-warn-primary); }
.sa-ext-note { border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 10px; font-size: 12.5px; line-height: 1.6; }
.sa-progress-history { margin-top: 14px; padding-top: 10px; border-top: 1px solid var(--dsw-alias-border-l1);
  display: flex; flex-direction: column; gap: 12px; }
.sa-progress-history-title { font-size: 10.5px; font-weight: 650; letter-spacing: .04em; text-transform: uppercase;
  color: var(--dsw-alias-label-secondary); }
.sa-progress-history-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 4px;
  color: var(--dsw-alias-label-caption); font-size: 11px; }
.sa-progress-history-name { font-weight: 600; color: var(--dsw-alias-label-secondary);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-progress-history-markdown { font-size: 12.5px; line-height: 1.58; color: var(--dsw-alias-label-secondary); word-break: break-word; }
.sa-progress-history-markdown pre { overflow-x: auto; padding: 8px 10px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }
.sa-progress-history-markdown table { width: 100%; border-collapse: collapse; font-size: 12px; }
.sa-progress-history-markdown li { margin: 2px 0; }
.sa-progress-history-markdown > :first-child { margin-top: 0; }
.sa-progress-item-summary { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
  margin-top: 3px; color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 1.4; word-break: break-word; }
.sa-progress-item-meta { display: flex; align-items: center; gap: 6px; margin-top: 5px;
  color: var(--dsw-alias-label-caption); font-size: 10.5px; }
.sa-progress-item-workspace { max-width: 55%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-progress-empty { padding: 6px 2px 8px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.sa-badge.accent { color: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 35%, transparent); }
.sa-group { margin-top: 7px; }
.sa-group-head { display: flex; align-items: center; gap: 7px; padding: 7px 7px 6px; border-radius: 8px;
  color: var(--dsw-alias-label-secondary); font-size: 11px; font-weight: 650; }
.sa-item { width: 100%; display: flex; align-items: flex-start; gap: 8px; text-align: left; border: 1px solid transparent;
  background: transparent; border-radius: 9px; padding: 8px 8px; cursor: pointer; color: inherit; font: inherit; }
.sa-item:hover { background: var(--dsw-alias-bg-layer-2); }
.sa-item.selected { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, var(--dsw-alias-bg-layer-2));
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 24%, transparent); }
.sa-item.worker { padding-left: 20px; }
.sa-dot { flex: 0 0 auto; width: 8px; height: 8px; border-radius: 50%; margin-top: 6px; background: var(--dsw-alias-state-idle-primary); }
.sa-dot.running { background: var(--dsw-alias-brand-primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary) 18%, transparent); }
.sa-dot.waiting, .sa-dot.idle { background: var(--dsw-alias-state-idle-primary); }
.sa-dot.needs_input { background: var(--dsw-alias-state-warn-primary); }
.sa-dot.failed { background: var(--dsw-alias-state-error-primary); }
.sa-dot.stopped, .sa-dot.paused { background: var(--dsw-alias-label-secondary); }
.sa-item-main { min-width: 0; flex: 1 1 auto; }
.sa-item-title { display: flex; align-items: center; gap: 6px; font-size: 12.5px; font-weight: 560;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sa-item-meta { margin-top: 2px; display: flex; align-items: center; gap: 6px; color: var(--dsw-alias-label-secondary);
  font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sa-item-message { margin-top: 2px; color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 1.35;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.sa-badge { flex: 0 0 auto; font-size: 10.5px; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary); }
.sa-badge.warn { color: var(--dsw-alias-state-warn-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, transparent); }
.sa-badge.error { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, transparent); }
.sa-rail-empty { padding: 22px 14px; color: var(--dsw-alias-label-secondary); font-size: 12.5px; text-align: center; line-height: 1.6; }
.sa-pending-mark { flex: 0 0 auto; display: grid; place-items: center; width: 17px; height: 17px; margin-top: 2px;
  border-radius: 50%; background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 16%, transparent);
  color: var(--dsw-alias-state-warn-primary); font-size: 10.5px; font-weight: 700; }
.sa-pending-item .sa-item-message { -webkit-line-clamp: 2; }
.sa-pending-inline { flex: 0 0 auto; padding: 10px 26px 0; }
.sa-pending-card { width: 100%; max-width: 840px; max-height: 46vh; overflow-y: auto; margin: 0 auto;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 32%, var(--dsw-alias-border-l1));
  border-radius: 12px; background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 5%, var(--dsw-alias-bg-layer-1));
  padding: 12px 14px; font-size: 13px; }
.sa-pending-card.answered { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 32%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 5%, var(--dsw-alias-bg-layer-1)); }
.sa-pending-card-head { display: flex; align-items: center; gap: 8px; margin-bottom: 7px; }
.sa-pending-card-label { font-size: 10.5px; font-weight: 650; letter-spacing: .04em; text-transform: uppercase;
  color: var(--dsw-alias-state-warn-primary); }
.sa-pending-card.answered .sa-pending-card-label { color: var(--dsw-alias-state-success-primary); }
.sa-pending-card-check { color: var(--dsw-alias-state-success-primary); font-weight: 700; }
.sa-pending-updated { display: inline-flex; align-items: center; padding: 0 6px; border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 28%, var(--dsw-alias-border-l1));
  color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent);
  font-size: 10.5px; font-weight: 600; letter-spacing: .02em; white-space: nowrap; }
.sa-pending-card-close { margin-left: auto; }
.sa-pending-question { font-size: 14px; font-weight: 600; line-height: 1.5; overflow-wrap: anywhere; }
.sa-pending-question.sa-markdown :where(h1, h2, h3, h4, h5, h6) { margin: 8px 0 4px; font-size: 14px; line-height: 1.4; }
.sa-pending-question.sa-markdown :where(p, ul, ol) { margin: 5px 0; }
.sa-pending-question.sa-markdown :where(p, li) { font-size: 14px; font-weight: 600; line-height: 1.5; }
.sa-pending-question.sa-markdown pre { max-width: 100%; overflow-x: auto; }
.sa-pending-context { margin-top: 6px; color: var(--dsw-alias-label-secondary); font-size: 12.5px; line-height: 1.55; }
.sa-pending-context.sa-markdown :where(h1, h2, h3, h4, h5, h6) { margin: 11px 0 4px; font-size: 12.5px; line-height: 1.4; color: var(--dsw-alias-label-primary); }
.sa-pending-context.sa-markdown :where(p, ul, ol) { margin: 5px 0; }
.sa-pending-context.sa-markdown pre { max-width: 100%; overflow-x: auto; }
.sa-pending-options { display: flex; flex-wrap: wrap; gap: 6px; margin: 10px 0 2px; }
.sa-pending-option { max-width: 100%; padding: 6px 10px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12.5px;
  line-height: 1.4; text-align: left; cursor: pointer; overflow-wrap: anywhere; }
.sa-pending-option:hover { background: var(--dsw-alias-bg-layer-2); }
.sa-pending-option.selected { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 55%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, var(--dsw-alias-bg-layer-1)); }
.sa-pending-free { margin-top: 9px; }
.sa-pending-free textarea { width: 100%; min-height: 54px; max-height: 150px; resize: vertical; box-sizing: border-box;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; outline: none; padding: 8px 10px;
  background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12.5px; line-height: 1.5; }
.sa-pending-free textarea:focus { border-color: var(--dsw-alias-brand-primary); }
.sa-pending-actions { display: flex; align-items: center; gap: 9px; margin-top: 8px; }
.sa-pending-hint { color: var(--dsw-alias-label-caption); font-size: 11px; line-height: 1.4; }
.sa-pending-error { margin-top: 7px; color: var(--dsw-alias-state-error-primary); font-size: 12px; }
.sa-pending-answer { margin-top: 8px; }
.sa-pending-answer-label { font-size: 10.5px; font-weight: 650; letter-spacing: .04em; text-transform: uppercase;
  color: var(--dsw-alias-label-caption); margin-bottom: 3px; }
.sa-pending-answer-text { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); }
.sa-tag-chip { --sa-tag-hue: 210; display: inline-flex; align-items: center; gap: 4px; max-width: 170px; padding: 1px 6px;
  border-radius: 999px; border: 1px solid hsl(var(--sa-tag-hue) 58% 50% / .34);
  background: hsl(var(--sa-tag-hue) 62% 50% / .10); color: var(--dsw-alias-label-secondary);
  font-size: 10.5px; line-height: 1.65; white-space: nowrap; }
.sa-tag-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.sa-tag-swatch { flex: 0 0 auto; width: 6px; height: 6px; border-radius: 50%; background: hsl(var(--sa-tag-hue) 68% 48%);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--dsw-alias-bg-base) 55%, transparent); }
.sa-tag-remove { flex: 0 0 auto; display: inline-grid; place-items: center; width: 13px; height: 13px; padding: 0; border: 0;
  border-radius: 50%; background: transparent; color: var(--dsw-alias-label-caption); font: inherit; font-size: 12px;
  line-height: 1; cursor: pointer; }
.sa-tag-remove:hover { color: var(--dsw-alias-state-error-primary); background: var(--dsw-alias-bg-layer-2); }
.sa-worker-tags-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; flex: 0 0 auto; padding: 6px 18px;
  border-bottom: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary); font-size: 11.5px; }
.sa-tags-label { font-size: 10.5px; font-weight: 650; letter-spacing: .04em; text-transform: uppercase; color: var(--dsw-alias-label-caption); }
.sa-tag-add { display: inline-flex; align-items: center; gap: 4px; }
.sa-tag-add input { width: 96px; height: 22px; padding: 0 7px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px;
  background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; font-size: 11px; outline: none; }
.sa-tag-add input:focus { border-color: var(--dsw-alias-brand-primary); }
.sa-tag-add button { height: 22px; padding: 0 7px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font: inherit; font-size: 11px; cursor: pointer; }
.sa-tag-add button:disabled { opacity: .5; cursor: default; }
.sa-tags-empty, .sa-tags-hint { color: var(--dsw-alias-label-caption); font-size: 10.5px; }
.sa-tags-error { color: var(--dsw-alias-state-error-primary); font-size: 10.5px; }
.sa-tag-filter { display: flex; flex-direction: column; gap: 5px; padding: 4px 7px 8px; margin: 0 0 4px;
  border-bottom: 1px dashed var(--dsw-alias-border-l1); }
.sa-tag-filter-head { display: flex; align-items: center; gap: 6px; }
.sa-tag-filter-title { font-size: 10.5px; font-weight: 650; letter-spacing: .04em; text-transform: uppercase; color: var(--dsw-alias-label-caption); }
.sa-tag-filter-active { color: var(--dsw-alias-brand-primary); font-size: 10.5px; font-weight: 600; }
.sa-tag-filter-clear { margin-left: auto; padding: 0; border: 0; background: transparent; color: var(--dsw-alias-brand-primary);
  font: inherit; font-size: 10.5px; cursor: pointer; }
.sa-tag-filter-clear:hover { text-decoration: underline; }
.sa-tag-filter-chips { display: flex; flex-wrap: wrap; gap: 4px; max-height: 84px; overflow-y: auto; }
.sa-tag-filter-chip { --sa-tag-hue: 210; display: inline-flex; align-items: center; gap: 4px; padding: 1px 6px; border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1); background: transparent; color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: 10.5px; line-height: 1.6; cursor: pointer; }
.sa-tag-filter-chip:hover { background: var(--dsw-alias-bg-layer-2); }
.sa-tag-filter-chip[aria-pressed="true"] { border-color: hsl(var(--sa-tag-hue) 58% 50% / .55);
  background: hsl(var(--sa-tag-hue) 62% 50% / .16); color: var(--dsw-alias-label-primary); }
.sa-tag-filter-count { color: var(--dsw-alias-label-caption); font-variant-numeric: tabular-nums; }
.sa-tag-filter-hint { color: var(--dsw-alias-label-caption); font-size: 10.5px; line-height: 1.45; }
.sa-tag-filter-empty { padding: 8px 7px 10px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.5; }
.sa-tag-filter-empty button { margin-top: 6px; }
.sa-item-tags { display: flex; flex-wrap: wrap; gap: 3px; margin-top: 3px; }
.sa-item-tags .sa-tag-chip { padding: 0 5px; font-size: 10px; line-height: 1.55; max-width: 120px; }
.sa-turn-legend { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; flex: 0 0 auto; padding: 5px 18px;
  border-bottom: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary); font-size: 11px; }
.sa-turn-legend-title { font-size: 10.5px; font-weight: 650; letter-spacing: .04em; text-transform: uppercase; color: var(--dsw-alias-label-caption); }
.sa-turn-legend-clear { margin-left: auto; padding: 0; border: 0; background: transparent; color: var(--dsw-alias-brand-primary);
  font: inherit; font-size: 10.5px; cursor: pointer; }
.sa-turn-legend-clear:hover { text-decoration: underline; }
[data-sa-turn-tag="1"]::before { background: hsl(var(--sa-tag-primary-hue, 210) 68% 48%) !important; }
[data-sa-turn-tag="1"][data-sa-secondary="1"]::before {
  background: linear-gradient(90deg,
    hsl(var(--sa-tag-primary-hue, 210) 68% 48%) 0 70%,
    hsl(var(--sa-tag-secondary-hue, 210) 68% 48%) 70% 100%) !important; }
.sa-overlay { position: absolute; inset: 0; z-index: 20; background: color-mix(in srgb, #000 28%, transparent); display: flex;
  align-items: flex-start; justify-content: center; padding-top: 9vh; }
.sa-dialog { width: min(92%, 460px); border-radius: 14px; border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-overlay); box-shadow: 0 18px 60px color-mix(in srgb, #000 30%, transparent); padding: 16px; }
.sa-dialog h3 { margin: 0 0 12px; font-size: 15px; }
.sa-field { display: flex; flex-direction: column; gap: 5px; margin-bottom: 10px; }
.sa-field label { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.sa-field input, .sa-field select { height: 34px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; padding: 0 9px; outline: none; }
.sa-field input:focus, .sa-field select:focus { border-color: var(--dsw-alias-brand-primary); }
.sa-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
.sa-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; white-space: pre-wrap; }
.sa-hidden { display: none !important; }
.sa-rail-toggle { display: none; }
@media (max-width: 820px) {
  .sa-usage-spend { display: none; }
}
@media (max-width: 980px) {
  .sa-rail { position: absolute; right: 0; top: 0; bottom: 0; z-index: 10; box-shadow: -12px 0 36px color-mix(in srgb, #000 16%, transparent); }
  .sa-rail-toggle { display: inline-flex; }
}
@media (max-width: 820px) {
  .sa-pending-inline { padding: 8px 14px 0; }
  .sa-pending-card { max-height: 52vh; }
}
`

    // ---------------------------------------------------------------------
    // Pure presentation helpers
    // ---------------------------------------------------------------------

    /** Text blocks of a message-like value. */
    function textOfMessage(message) {
      const content = message && typeof message === 'object' && Array.isArray(message.content) ? message.content : []
      return content
        .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
        .trim()
    }

    /** Parse a tool-call argument string without throwing. */
    function parseToolArgs(value) {
      if (typeof value !== 'string' || value.length === 0) return {}
      try {
        const parsed = JSON.parse(value)
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
      } catch {
        return {}
      }
    }

    /** A one-line detail for a tool-call row. */
    function toolDetail(name, args) {
      const text = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '')
      if (name === 'superagent_dispatch_task') return [text(args.title), text(args.workspace)].filter(Boolean).join(' · ')
      if (name === 'superagent_send_message') return [text(args.worker_id), text(args.message)].filter(Boolean).join(' · ')
      if (name === 'superagent_report_progress') return text(args.summary)
      if (name === 'superagent_create_workspace' || name === 'superagent_create_conversation') return [text(args.title), text(args.path)].filter(Boolean).join(' · ')
      if (name === 'superagent_pending_decision') return [text(args.action), text(args.question) || text(args.id)].filter(Boolean).join(' · ')
      for (const key of ['command', 'path', 'query', 'pattern', 'title', 'description']) {
        if (text(args[key])) return text(args[key])
      }
      return ''
    }

    /** Turn durable session events into chat rows. */
    function transcriptRows(entries, t) {
      const rows = []
      const calls = new Map()
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (!entry || entry.type !== 'event' || !entry.event) continue
        const event = entry.event
        if (event.type === 'user/message') {
          const message = event.data
          const source = message && message.source
          const text = textOfMessage(message)
          if (!text) continue
          if (source && source.kind === 'user') rows.push({ kind: 'user', text, time: event.time })
          else if (source && (source.kind === 'plugin' || source.kind === 'dsh-super-agent')) {
            rows.push({ kind: 'notice', text, summary: source.summary, tone: 'progress', time: event.time })
          }
          continue
        }
        if (event.type === 'assistant/message') {
          const text = textOfMessage(event.data && event.data.message)
          if (text) rows.push({ kind: 'assistant', text, time: event.time, interrupted: !!(event.data && event.data.interrupted) })
          continue
        }
        if (event.type === 'tool/call') {
          const data = event.data || {}
          const args = parseToolArgs(data.arguments)
          const row = {
            kind: 'tool',
            callId: data.callId,
            name: typeof data.name === 'string' ? data.name : 'tool',
            detail: toolDetail(data.name, args),
            status: 'running',
            time: event.time,
          }
          calls.set(data.callId, row)
          rows.push(row)
          continue
        }
        if (event.type === 'tool/result') {
          const data = event.data || {}
          const message = data.message
          const call = calls.get(message && message.toolCallId)
          if (call) {
            call.status = data.error || (message && message.isError) ? 'error' : 'done'
            const output = textOfMessage(message)
            if (output) call.output = output.length > 420 ? `${output.slice(0, 419)}…` : output
          }
          continue
        }
        if (event.type === 'turn/end') {
          const reason = event.data && event.data.reason
          if (reason && reason.kind === 'error') rows.push({ kind: 'error', text: (reason.error && reason.error.message) || (t ? t('failedTurn') : 'Turn failed'), time: event.time })
          else if (reason && reason.kind === 'aborted') rows.push({ kind: 'notice', text: '', summary: t ? t('stoppedTurn') : 'Turn stopped', tone: 'muted', time: event.time })
        }
      }
      return rows
    }

    /** Resolve a run of rows into the message shape the renderer expects. */
    function rowKey(row, index) {
      return `${row.kind}:${row.callId || ''}:${index}`
    }

    /** Last path segment, for compact workspace labels. */
    function basename(path) {
      const text = String(path || '').replace(/[\\/]+$/, '')
      const index = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'))
      return index >= 0 ? text.slice(index + 1) || text : text
    }

    /** Relative time, localized through the supplied translator. */
    function relativeTime(ms, t, now = Date.now()) {
      const delta = Math.max(0, now - (Number(ms) || 0))
      const minutes = Math.floor(delta / 60_000)
      if (minutes < 1) return t('justNow')
      if (minutes < 60) return t('minutesAgo', { count: minutes })
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return t('hoursAgo', { count: hours })
      return t('daysAgo', { count: Math.floor(hours / 24) })
    }

    /** Group workers under their Super Agent conversation. */
    /** Compact token count: 942, 12.3k, 4.5M. */
    function formatTokens(value) {
      const number = Number(value)
      if (!Number.isFinite(number) || number <= 0) return '0'
      if (number < 1_000) return String(Math.trunc(number))
      const units = [
        [999_950_000_000, 'T'],
        [999_950_000, 'B'],
        [999_950, 'M'],
        [1_000, 'k'],
      ]
      for (const [size, suffix] of units) {
        if (number >= size) {
          const scaled = number / size
          const decimals = scaled >= 100 ? 0 : 1
          return `${scaled.toFixed(decimals).replace(/\.0$/, '')}${suffix}`
        }
      }
      return String(Math.trunc(number))
    }

    /** One wallet as a currency amount; unknown currencies keep their code. */
    function formatWallet(wallet) {
      if (!wallet || typeof wallet !== 'object') return '—'
      const currency = typeof wallet.currency === 'string' ? wallet.currency.trim().toUpperCase() : ''
      const symbol = currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : ''
      const number = Number(wallet.balance)
      const amount = Number.isFinite(number)
        ? number.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        : String(wallet.balance ?? '')
      if (symbol.length > 0) return `${symbol}${amount}`
      return `${currency} ${amount}`.trim()
    }

    /** A Platform calendar-day cost, in its reported currency. */
    function formatMoney(value, currency) {
      if (value === null || value === undefined || value === '') return '—'
      const number = Number(value)
      if (!Number.isFinite(number)) return '—'
      const code = typeof currency === 'string' ? currency.trim().toUpperCase() : ''
      const symbol = code === 'CNY' ? '¥' : code === 'USD' ? '$' : ''
      const amount = number.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      return symbol.length > 0 ? `${symbol}${amount}` : `${code} ${amount}`.trim()
    }

    /** Normalize the Platform per-key spend rows. */
    function platformRows(platform) {
      if (!platform || platform.status !== 'ready' || !Array.isArray(platform.keys)) return []
      return platform.keys
        .filter((key) => key && typeof key === 'object')
        .map((key) => ({
          id: typeof key.id === 'string' ? key.id : '',
          label: typeof key.label === 'string' ? key.label : typeof key.name === 'string' ? key.name : '',
          keyType: typeof key.keyType === 'string' ? key.keyType : '',
          currency: typeof key.currency === 'string' ? key.currency.trim().toUpperCase() : '',
          cost: Number(key.cost) || 0,
          models: Array.isArray(key.models) ? key.models.filter((model) => typeof model === 'string') : [],
        }))
        .sort((left, right) => right.cost - left.cost)
    }

    /** The largest Platform currency total, or a sum-by-currency fallback. */
    function platformTotal(platform) {
      if (!platform || platform.status !== 'ready') return undefined
      const totals = Array.isArray(platform.totals)
        ? platform.totals.filter((total) => total && typeof total.currency === 'string' && Number.isFinite(Number(total.cost)))
        : []
      if (totals.length > 0) {
        const largest = totals.slice().sort((left, right) => Number(right.cost) - Number(left.cost))[0]
        return { currency: largest.currency, cost: Number(largest.cost) }
      }
      const byCurrency = new Map()
      for (const row of platformRows(platform)) {
        byCurrency.set(row.currency, (byCurrency.get(row.currency) || 0) + row.cost)
      }
      const entries = [...byCurrency.entries()].filter(([currency]) => currency.length > 0).sort((left, right) => right[1] - left[1])
      return entries.length > 0 ? { currency: entries[0][0], cost: entries[0][1] } : undefined
    }

    /** Chip text for the account balance; a signed-out or failed read is an em dash. */
    function balanceText(balance) {
      if (!balance || balance.status !== 'ready') return '—'
      const wallets = Array.isArray(balance.wallets) ? balance.wallets : []
      if (wallets.length === 0) return '—'
      return wallets.slice(0, 2).map(formatWallet).join(' · ')
    }

    /** Total 24-hour tokens, tolerating a partial payload. */
    function totalUsageTokens(usage) {
      if (!usage || usage.status !== 'ready') return 0
      const direct = Number(usage.totalTokens)
      if (Number.isFinite(direct) && direct > 0) return direct
      const keys = Array.isArray(usage.keys) ? usage.keys : []
      return keys.reduce((sum, key) => sum + (Number(key && key.totalTokens) || 0), 0)
    }

    /** Normalize the usage rows the widget renders. */
    function usageKeyRows(usage) {
      if (!usage || usage.status !== 'ready' || !Array.isArray(usage.keys)) return []
      return usage.keys
        .filter((key) => key && typeof key === 'object')
        .map((key) => ({
          provider: typeof key.provider === 'string' && key.provider.length > 0 ? key.provider : 'unknown',
          providerName: typeof key.providerName === 'string' && key.providerName.length > 0 ? key.providerName : '',
          kind: key.kind === 'account' ? 'account' : 'api-key',
          requests: Number(key.requests) || 0,
          inputTokens: Number(key.inputTokens) || 0,
          outputTokens: Number(key.outputTokens) || 0,
          cacheReadTokens: Number(key.cacheReadTokens) || 0,
          cacheWriteTokens: Number(key.cacheWriteTokens) || 0,
          totalTokens: Number(key.totalTokens) || 0,
          lastAt: Number(key.lastAt) || 0,
          models: Array.isArray(key.models) ? key.models.filter((model) => typeof model === 'string') : [],
        }))
        .sort((left, right) => right.totalTokens - left.totalTokens)
    }

    /** One compact breakdown line for a usage row. */
    function usageBreakdown(row, t) {
      if (!row) return ''
      const parts = []
      if (row.inputTokens > 0) parts.push(`${t('inputTokens')} ${formatTokens(row.inputTokens)}`)
      if (row.outputTokens > 0) parts.push(`${t('outputTokens')} ${formatTokens(row.outputTokens)}`)
      if (row.cacheReadTokens > 0) parts.push(`${t('cacheReadTokens')} ${formatTokens(row.cacheReadTokens)}`)
      if (row.cacheWriteTokens > 0) parts.push(`${t('cacheWriteTokens')} ${formatTokens(row.cacheWriteTokens)}`)
      if (row.requests > 0) parts.push(t('usageRequests', { count: row.requests }))
      return parts.join(' · ')
    }


    /**
     * Trim, collapse, dedupe (case-insensitively), and bound a tag list.
     * The host applies the authoritative version; the client uses this for
     * immediate inline-edit feedback and to sanitize persisted filter state.
     */
    function normalizeTagList(value, { limit = MAX_WORKER_TAGS, maxLength = MAX_TAG_CHARS } = {}) {
      if (!Array.isArray(value)) return []
      const seen = new Set()
      const tags = []
      for (const entry of value) {
        if (typeof entry !== 'string') continue
        const tag = entry.trim().replace(/^#+/, '').replace(/\s+/g, ' ').slice(0, maxLength).trim()
        if (tag.length === 0) continue
        const key = tag.toLocaleLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        tags.push(tag)
        if (tags.length >= limit) break
      }
      return tags
    }

    /** FNV-1a over UTF-16 code units; stable across browsers and reloads. */
    function stableHash(value) {
      let hash = 2166136261
      const text = String(value || '')
      for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index)
        hash = Math.imul(hash, 16777619)
      }
      return hash >>> 0
    }

    /** Deterministic hue for one tag (24-entry palette). */
    function tagHue(tag) {
      return TAG_HUES[stableHash(tag) % TAG_HUES.length]
    }

    /** CSS custom properties the tag swatch/chip and turn marker read. */
    function tagStyle(tag) {
      return { '--sa-tag-hue': String(tagHue(tag)) }
    }

    /** Whether a worker status counts as in progress. Waiting/idle does not. */
    function isWorkerRunning(status) {
      return status === 'running' || status === 'dispatching'
    }

    /** Total and in-progress worker counts for the header. */
    function workerStats(workers) {
      const list = Array.isArray(workers) ? workers.filter((worker) => worker && typeof worker === 'object') : []
      const running = list.filter((worker) => worker.running === true || isWorkerRunning(worker.status)).length
      return { total: list.length, running, waiting: list.length - running }
    }

    /** The distinct tags across a conversation list, with worker counts. */
    function workerTagIndex(conversations) {
      const byTag = new Map()
      for (const worker of Array.isArray(conversations) ? conversations : []) {
        if (!worker || worker.kind !== 'worker') continue
        for (const tag of normalizeTagList(worker.tags)) {
          const key = tag.toLocaleLowerCase()
          const entry = byTag.get(key) || { tag, count: 0 }
          entry.count += 1
          byTag.set(key, entry)
        }
      }
      return [...byTag.values()].sort((left, right) => left.tag < right.tag ? -1 : left.tag > right.tag ? 1 : 0)
    }

    /** Workers whose tags contain any selected tag; an empty filter matches all. */
    function filterWorkers(workers, filterTags) {
      const selected = normalizeTagList(filterTags, { limit: TAG_FILTER_LIMIT })
      if (selected.length === 0) return Array.isArray(workers) ? workers.slice() : []
      const wanted = new Set(selected.map((tag) => tag.toLocaleLowerCase()))
      return (Array.isArray(workers) ? workers : []).filter((worker) => normalizeTagList(worker && worker.tags)
        .some((tag) => wanted.has(tag.toLocaleLowerCase())))
    }

    /**
     * Group workers under their Super Agent conversation. An active tag filter
     * keeps only matching workers (any-of semantics); Super Agent rows remain
     * so the hierarchy and selection stay navigable.
     */
    function groupConversations(conversations, filterTags = []) {
      const items = Array.isArray(conversations) ? conversations.slice() : []
      const byUpdated = (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)
      const supers = items.filter((item) => item.kind === 'super').sort(byUpdated)
      const workers = filterWorkers(items.filter((item) => item.kind === 'worker'), filterTags)
      const known = new Set(supers.map((item) => item.id))
      const groups = supers.map((parent) => ({
        parent,
        workers: workers.filter((worker) => worker.parentId === parent.id).sort(byUpdated),
      }))
      const orphans = workers.filter((worker) => !known.has(worker.parentId)).sort(byUpdated)
      return { groups, orphans }
    }

    /** Status label key and tone. */
    function statusOf(status) {
      switch (status) {
        case 'running': return { label: 'statusRunning', tone: 'running' }
        case 'dispatching': return { label: 'statusDispatching', tone: 'running' }
        case 'waiting': return { label: 'statusWaiting', tone: 'waiting' }
        case 'needs_input': return { label: 'statusNeedsInput', tone: 'needs_input' }
        case 'failed': return { label: 'statusFailed', tone: 'failed' }
        case 'stopped': return { label: 'statusStopped', tone: 'stopped' }
        case 'paused': return { label: 'statusPaused', tone: 'paused' }
        default: return { label: 'statusIdle', tone: 'idle' }
      }
    }

    /** Localized chrome labels the stock Markdown primitive expects. */
    function markdownLabels(t) {
      return {
        code: {
          copyLabel: t('copy'),
          copiedLabel: t('copied'),
          toolbarLabels: {
            codeLabel: t('codeBlock'),
            wrapLabel: t('wrap'),
            unwrapLabel: t('unwrap'),
          },
        },
        footnotes: t('footnotes'),
      }
    }

    /** Safe plain-text fallback, used only when the stock renderer is missing. */
    function renderText(text) {
      const parts = []
      const source = String(text || '')
      const regex = /```([\w-]*)\n?([\s\S]*?)```/g
      let last = 0
      let match
      let index = 0
      while ((match = regex.exec(source)) !== null) {
        if (match.index > last) parts.push(h('span', { key: `t${index++}` }, source.slice(last, match.index)))
        parts.push(h('pre', { key: `c${index++}`, className: 'sa-code' }, match[2].replace(/\n$/, '')))
        last = match.index + match[0].length
      }
      if (last < source.length) parts.push(h('span', { key: `t${index++}` }, source.slice(last)))
      return parts.length > 0 ? parts : [source]
    }

    /**
     * Render model text through the stock Markdown primitive.
     *
     * The primitive parses to React nodes (never raw HTML), validates link
     * protocols, and owns code-block copy/wrap chrome. Model output remains
     * untrusted and is passed only as its `text` prop.
     */
    function renderMarkdown(t, text, options = {}) {
      const source = String(text || '')
      if (!MarkdownText) return renderText(source)
      return h(MarkdownText, {
        text: source,
        labels: markdownLabels(t),
        variant: options.variant === 'compact' ? 'compact' : 'body',
        streaming: false,
      })
    }

    /** Stock chat is on unless localStorage explicitly opts out. */
    function resolveStockChatFlag(value) {
      return value !== '0'
    }

    /** Read the reversible renderer flag; a missing storage API keeps the default. */
    function readStockChatFlag() {
      try { return resolveStockChatFlag(window.localStorage.getItem(STOCK_CHAT_KEY)) } catch { return true }
    }

    /**
     * Choose the center surface for the selected conversation.
     *
     * Stock is used only for a ready Super Agent Session with a retained
     * reference and the standard SessionProvider/renderSlot props. Workers and
     * every failure case stay on the custom read-only transcript.
     */
    function selectConversationSurface(options = {}) {
      if (options.flag === false) return SURFACE_CUSTOM
      if (options.status !== 'ready') return SURFACE_CUSTOM
      if (options.kind !== 'super') return SURFACE_CUSTOM
      if (options.sessionId === undefined || options.chatSessionId !== options.sessionId) return SURFACE_CUSTOM
      if (!options.reference) return SURFACE_CUSTOM
      if (typeof options.SessionProvider !== 'function') return SURFACE_CUSTOM
      if (typeof options.renderSlot !== 'function') return SURFACE_CUSTOM
      return SURFACE_STOCK
    }

    /** Compact worker activity for the strip above the stock conversation. */
    function workerActivity(conversations, parentId) {
      const workers = (conversations || []).filter((item) => item && item.kind === 'worker' && item.parentId === parentId)
      const active = workers.filter((item) => item.running === true || item.status === 'running' || item.status === 'dispatching')
      let latest
      for (const worker of workers) {
        for (const entry of worker.progress || []) {
          if (!entry || typeof entry !== 'object') continue
          if (!latest || (entry.at || 0) > (latest.at || 0)) latest = { ...entry, workerId: worker.id, title: worker.title }
        }
      }
      return { workers, active, latest }
    }

    /** Tools whose arguments name the worker a Super Agent turn is working on. */
    const WORKER_TOOL_NAMES = new Set([
      'superagent_send_message',
      'superagent_worker_output',
      'superagent_worker_tags',
      'superagent_stop_worker',
    ])

    /** The worker ids a Super Agent turn touched, in first-touch order. */
    function turnWorkerIds(entries, workers) {
      const list = (Array.isArray(workers) ? workers : []).filter((worker) => worker && typeof worker.id === 'string')
      const byId = new Set(list.map((worker) => worker.id))
      const byTitle = new Map()
      for (const worker of list) {
        const title = typeof worker.title === 'string' ? worker.title.trim() : ''
        if (!title) continue
        const ids = byTitle.get(title) || []
        ids.push(worker.id)
        byTitle.set(title, ids)
      }
      const calls = new Map()
      const owned = new Map()
      let currentTurn
      const associate = (turn, id) => {
        if (!Number.isInteger(turn) || typeof id !== 'string' || !byId.has(id)) return
        const ids = owned.get(turn) || []
        if (!ids.includes(id)) ids.push(id)
        owned.set(turn, ids)
      }
      const associateTitle = (turn, title) => {
        if (typeof title !== 'string') return
        for (const id of byTitle.get(title.trim()) || []) associate(turn, id)
      }
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (!entry || entry.type !== 'event' || !entry.event) continue
        const event = entry.event
        const data = event.data && typeof event.data === 'object' ? event.data : {}
        if (event.type === 'turn/start') {
          if (Number.isInteger(data.turn)) currentTurn = data.turn
          continue
        }
        const turn = Number.isInteger(data.turn) ? data.turn : currentTurn
        if (event.type === 'tool/call') {
          const name = typeof data.name === 'string' ? data.name : ''
          const args = parseToolArgs(data.arguments)
          calls.set(data.callId, { name, args, turn })
          if (WORKER_TOOL_NAMES.has(name) && typeof args.worker_id === 'string') associate(turn, args.worker_id)
          // While a dispatch turn is still streaming, its result does not exist
          // yet; the task title already identifies an existing worker.
          if (name === 'superagent_dispatch_task' && typeof args.title === 'string') associateTitle(turn, args.title)
          continue
        }
        if (event.type === 'tool/result') {
          const message = data.message
          const call = calls.get((message && message.toolCallId) || data.toolCallId)
          if (call && call.name === 'superagent_dispatch_task') {
            const output = textOfMessage(message)
            if (output) {
              try {
                const parsed = JSON.parse(output)
                const id = parsed && (parsed.id || (parsed.worker && parsed.worker.id) || parsed.worker_id)
                if (typeof id === 'string') associate(call.turn, id)
              } catch { /* a failed dispatch keeps its title association */ }
            }
          }
          continue
        }
        if (event.type !== 'user/message') continue
        const source = data.source && typeof data.source === 'object' ? data.source : {}
        if (source.kind !== 'dsh-super-agent' && source.plugin !== 'dsh-super-agent') continue
        const text = textOfMessage(data)
        const summary = typeof source.summary === 'string' ? source.summary : ''
        const quoted = /Worker\s+"([^"]+)"/.exec(text)
        if (quoted) {
          associateTitle(turn, quoted[1])
          continue
        }
        // Titles are also the stable join key in notices such as
        // "Worker finished: <title>"; try the longest match first.
        const haystack = `${summary}\n${text}`
        for (const worker of list.slice().sort((left, right) => String(right.title || '').length - String(left.title || '').length)) {
          if (worker.title && haystack.includes(worker.title)) associate(turn, worker.id)
        }
      }
      return owned
    }

    /**
     * Per-turn tag ownership for the stock turn rail.
     *
     * A turn can touch several workers; the owning tag set is the ordered union
     * of their tags. The first tag is the primary marker colour and the first
     * different tag becomes the secondary stripe, so a multi-tag turn is never
     * reduced to one ambiguous colour.
     */
    function turnTagMap(entries, workers) {
      const list = (Array.isArray(workers) ? workers : []).filter((worker) => worker && typeof worker.id === 'string')
      const byId = new Map(list.map((worker) => [worker.id, normalizeTagList(worker.tags)]))
      const map = new Map()
      for (const [turn, ids] of turnWorkerIds(entries, list)) {
        const tags = []
        const seen = new Set()
        for (const id of ids) {
          for (const tag of byId.get(id) || []) {
            const key = tag.toLocaleLowerCase()
            if (seen.has(key)) continue
            seen.add(key)
            tags.push(tag)
          }
        }
        if (tags.length === 0) continue
        const primary = tags[0]
        const secondary = tags.find((tag) => tag.toLocaleLowerCase() !== primary.toLocaleLowerCase()) || ''
        map.set(turn, { turn, tags, primary, secondary })
      }
      return map
    }

    /** The first integer in a localized turn-navigation aria-label. */
    function turnFromLabel(label) {
      const match = /(\d+)/.exec(String(label || ''))
      return match ? Number(match[1]) : undefined
    }

    /** Attributes and CSS custom properties for one decorated rail marker. */
    function markerPresentation(info, t) {
      if (!info || typeof info.primary !== 'string' || info.primary.length === 0) return { attributes: {}, style: {} }
      const attributes = {
        'data-sa-turn-tag': '1',
        'data-sa-tags': info.tags.join(','),
        title: t ? t('turnTagsTitle', { turn: info.turn, tags: info.tags.join(', ') }) : `Turn ${info.turn} · ${info.tags.join(', ')}`,
      }
      if (info.secondary) attributes['data-sa-secondary'] = '1'
      return {
        attributes,
        style: {
          '--sa-tag-primary-hue': String(tagHue(info.primary)),
          '--sa-tag-secondary-hue': String(tagHue(info.secondary || info.primary)),
        },
      }
    }

    /**
     * Decorate the stock turn-rail buttons without touching their handlers.
     * Only attributes, a title tooltip, and two CSS variables are written, so
     * scrolling, jumping, virtualization, and focus behavior stay stock.
     */
    function decorateTurnMarks(root, turnTags, t) {
      const marks = root && typeof root.querySelectorAll === 'function' ? root.querySelectorAll('nav button[data-index]') : []
      const decorate = { marks: marks.length, tagged: 0 }
      for (const mark of marks) {
        if (!mark || typeof mark.getAttribute !== 'function' || typeof mark.setAttribute !== 'function') continue
        const turn = turnFromLabel(mark.getAttribute('aria-label'))
        const info = turn !== undefined && turnTags && typeof turnTags.get === 'function' ? turnTags.get(turn) : undefined
        const wasTagged = mark.getAttribute('data-sa-turn-tag') === '1'
        if (!info) {
          if (wasTagged) {
            for (const name of ['data-sa-turn-tag', 'data-sa-tags', 'data-sa-secondary', 'title']) mark.removeAttribute(name)
            if (mark.style && typeof mark.style.removeProperty === 'function') {
              mark.style.removeProperty('--sa-tag-primary-hue')
              mark.style.removeProperty('--sa-tag-secondary-hue')
            }
          }
          continue
        }
        const { attributes, style } = markerPresentation(info, t)
        // The observer runs on every child insertion, including virtualized
        // rail scrolling; skip DOM writes that would not change anything.
        for (const [name, value] of Object.entries(attributes)) {
          if (mark.getAttribute(name) !== value) mark.setAttribute(name, value)
        }
        if (mark.style && typeof mark.style.setProperty === 'function') {
          for (const [name, value] of Object.entries(style)) {
            const current = typeof mark.style.getPropertyValue === 'function' ? mark.style.getPropertyValue(name) : undefined
            if (current !== value) mark.style.setProperty(name, value)
          }
        }
        decorate.tagged += 1
      }
      return decorate
    }

    /** One-line progress text without breaking the compact strip. */
    function clipText(text, limit = 160) {
      const value = String(text || '').replace(/\s+/g, ' ').trim()
      return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`
    }

    /**
     * Whether one rail section is expanded. A missing value yields `fallback`,
     * so a section can default to collapsed without its own storage reader.
     */
    function readRailExpanded(storage, key, fallback = true) {
      try {
        const raw = storage.getItem(key)
        return raw === null || raw === undefined ? fallback : raw !== '0'
      } catch { return fallback }
    }

    /** Persist one rail section's expanded state; storage errors are harmless. */
    function writeRailExpanded(storage, key, expanded) {
      try { storage.setItem(key, expanded ? '1' : '0') } catch { /* private mode / closed storage */ }
    }

    // ---------------------------------------------------------------------
    // Progress summary
    // ---------------------------------------------------------------------

    /**
     * Mask credentials inside free-form worker text before it reaches the DOM.
     * The rail shows summaries of arbitrary reports, so a token a worker
     * echoed must never be rendered verbatim.
     * @param {string} text Raw report text.
     * @returns {string} The same text with credentials replaced by `•••`.
     */
    function redactSecrets(text) {
      return String(text === null || text === undefined ? '' : text)
        .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '•••')
        .replace(/\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[baprs])[-_][A-Za-z0-9]{12,}/g, '•••')
        .replace(/\bAKIA[0-9A-Z]{12,}/g, '•••')
        .replace(/((?:token|secret|password|passwd|api[_-]?key|access[_-]?key|authorization|cookie)\s*[=:]\s*)(?:(?:Bearer|Basic)\s+)?[^\s,;&'"]+/gi, '$1•••')
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 •••')
    }

    /**
     * Reduce one report to a short plain-text summary: no fenced code blocks,
     * no Markdown markers, no runs of whitespace, no credentials.
     * @param {string} text Raw report text.
     * @param {number} [limit] Maximum characters kept.
     * @returns {string} A single-line summary suitable for the rail.
     */
    function summaryText(text, limit = PROGRESS_SUMMARY_CHARS) {
      const plain = redactSecrets(String(text === null || text === undefined ? '' : text))
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`([^`]*)`/g, '$1')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/^#{1,6}\s*/gm, '')
        .replace(/^>\s*/gm, '')
        .replace(/^\s*[-*+]\s+/gm, '')
        .replace(/^[\s|:-]*-[\s|:-]*$/gm, ' ')
        .replace(/\|/g, ' ')
      return clipText(plain, limit)
    }

    /**
     * The newest progress notice of one conversation, else its last message or
     * output. Notices carry the worker's own report, which is the summary the
     * rail is about; `lastMessage` is the fallback for a worker that never
     * reported.
     * @param {object} conversation One conversation from `/superagent/api/state`.
     * @param {number} [limit] Maximum characters kept for the summary text.
     * @returns {{ text: string, at: number, status: string }} Summary text, its time, and the notice status.
     */
    function latestReport(conversation) {
      const progress = Array.isArray(conversation && conversation.progress) ? conversation.progress : []
      let latest
      for (const entry of progress) {
        if (!entry || typeof entry.text !== 'string' || entry.text.trim() === '') continue
        if (latest === undefined || (Number(entry.at) || 0) >= (Number(latest.at) || 0)) latest = entry
      }
      const raw = (latest && latest.text) || (conversation && conversation.lastMessage) || (conversation && conversation.lastOutput) || ''
      return {
        text: String(raw === null || raw === undefined ? '' : raw),
        at: Number((latest && latest.at) || (conversation && conversation.updatedAt)) || 0,
        status: latest && typeof latest.status === 'string' ? latest.status : '',
      }
    }

    /** The newest report as one plain preview line. */
    function conversationSummary(conversation, limit = PROGRESS_SUMMARY_CHARS) {
      const report = latestReport(conversation)
      return { text: summaryText(report.text, limit), at: report.at, status: report.status }
    }

    /**
     * The newest report with its Markdown intact: only credentials are masked,
     * so headings, lists, tables, and code blocks render as the author wrote
     * them. The rail preview strips Markdown; the dialog does not.
     * @param {object} conversation One conversation from the catalog.
     * @returns {string} Redacted Markdown.
     */
    function conversationMarkdown(conversation) {
      const notice = latestReport(conversation).text
      const output = String((conversation && conversation.lastOutput) || '')
      // Progress notices are stored one line long by the host, so their block
      // Markdown is lost; the worker's last turn output keeps its lines. Prefer
      // whichever source still has line structure, then the longer one.
      const noticeLines = notice.includes('\n')
      const outputLines = output.includes('\n')
      const source = noticeLines ? notice
        : outputLines ? output
          : (output.length > notice.length ? output : notice)
      return redactSecrets(source).trim()
    }

    /**
     * Identity of one item inside a project. Two conversations are the same
     * item when their titles differ only by leading numbering, a copy marker,
     * or a trailing runner hint — the ways a re-dispatch of the same task
     * usually differs.
     * @param {string} title Conversation title.
     * @returns {string} A stable key, lowercased.
     */
    function itemKeyOf(title) {
      const raw = String(title || '').normalize('NFKC').trim()
      const stripped = raw
        .replace(/^[#＃]?\s*\d+\s*[.、:：)）\]]\s*/u, '')
        .replace(/\s*[（(]\d+[）)]\s*$/u, '')
        .replace(/\s*[（(](?:claude|opus|sonnet|gpt|gemini|deepseek|flash|worker|agent|run|v\d+)[^）)]*[）)]\s*$/iu, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLocaleLowerCase()
      return stripped || raw.toLocaleLowerCase()
    }

    /**
     * Word and CJK-bigram tokens of a title, used to decide whether two titles
     * describe the same piece of work. Parenthetical qualifiers are dropped
     * before tokenizing.
     * @param {string} title Conversation title.
     * @returns {Set<string>} Lowercased tokens.
     */
    function titleTokensOf(title) {
      const normalized = String(title || '').normalize('NFKC').toLocaleLowerCase()
        .replace(/[（(][^）)]*[）)]/g, ' ')
      const parts = normalized.replace(/[^\p{L}\p{N}]+/gu, ' ').split(' ').filter(Boolean)
      const tokens = new Set(parts)
      for (const part of parts) {
        const runs = part.match(/[\u4e00-\u9fff]+/g)
        if (!runs) continue
        for (const run of runs) {
          for (let index = 0; index + 1 < run.length; index += 1) tokens.add(run.slice(index, index + 2))
        }
      }
      return tokens
    }

    /**
     * Requirement, file, and table identifiers a title names. Two titles that
     * share one describe the same piece of work even when the wording differs.
     * @param {string} title Conversation title.
     * @returns {Set<string>} Normalized identifiers.
     */
    function titleIdentifiersOf(title) {
      const text = String(title || '').normalize('NFKC')
      const ids = new Set()
      for (const match of text.matchAll(/\d{8,}/g)) ids.add(match[0])
      for (const match of text.matchAll(/[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+/g)) ids.add(match[0].toLocaleLowerCase())
      for (const match of text.matchAll(/[A-Za-z0-9_-]+\.(?:xlsx|csv|sql|md|json|py|ts)/gi)) ids.add(match[0].toLocaleLowerCase())
      return ids
    }

    /**
     * Union-find clusters of conversation indexes. Two conversations join the
     * same cluster when their normalized keys match, when they share an
     * identifier, or when their titles are similar enough.
     * @param {Array<{ title: string }>} entries Conversations of one project.
     * @returns {number[][]} Clusters as arrays of indexes.
     */
    function clusterConversations(entries) {
      const parent = entries.map((_, index) => index)
      const find = (start) => {
        let index = start
        while (parent[index] !== index) {
          parent[index] = parent[parent[index]]
          index = parent[index]
        }
        return index
      }
      const join = (left, right) => {
        const a = find(left)
        const b = find(right)
        if (a !== b) parent[b] = a
      }
      const keys = entries.map((entry) => itemKeyOf(entry.title))
      const tokens = entries.map((entry) => titleTokensOf(entry.title))
      const ids = entries.map((entry) => titleIdentifiersOf(entry.title))
      for (let left = 0; left < entries.length; left += 1) {
        for (let right = left + 1; right < entries.length; right += 1) {
          if (keys[left].length > 0 && keys[left] === keys[right]) {
            join(left, right)
            continue
          }
          let sharedId = false
          for (const id of ids[left]) {
            if (ids[right].has(id)) {
              sharedId = true
              break
            }
          }
          if (sharedId) {
            join(left, right)
            continue
          }
          const a = tokens[left]
          const b = tokens[right]
          if (a.size === 0 || b.size === 0) continue
          let shared = 0
          const [small, large] = a.size <= b.size ? [a, b] : [b, a]
          for (const token of small) if (large.has(token)) shared += 1
          if (shared < PROGRESS_MIN_SHARED_TOKENS) continue
          if (shared / (a.size + b.size - shared) >= PROGRESS_SIMILARITY) join(left, right)
        }
      }
      const clusters = new Map()
      for (let index = 0; index < entries.length; index += 1) {
        const root = find(index)
        const bucket = clusters.get(root)
        if (bucket === undefined) clusters.set(root, [index])
        else bucket.push(index)
      }
      return [...clusters.values()]
    }

    /**
     * Group conversations into projects (workspaces) and keep each item's
     * latest summary. Every workspace in the catalog becomes a project even
     * when it holds no conversation, so an idle project still shows its title;
     * conversations whose workspace is missing from the catalog (a per-dispatch
     * directory) collect in one trailing "other" project instead of adding a
     * dozen one-item groups.
     * @param {object} data The `/superagent/api/state` payload.
     * @param {{ itemLimit?: number, summaryLimit?: number }} [options] Items kept per project and summary length; the dialog passes an unlimited item limit.
     * @returns {{ projects: object[], projectCount: number, itemCount: number, latestAt: number }} Grouped summary.
     */
    function progressSummary(data, options = {}) {
      const itemLimit = options.itemLimit === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY
        : Number.isFinite(options.itemLimit) ? Math.max(0, Math.trunc(options.itemLimit)) : PROGRESS_ITEMS_PER_PROJECT
      const summaryLimit = Number.isFinite(options.summaryLimit) ? Math.max(1, Math.trunc(options.summaryLimit)) : PROGRESS_SUMMARY_CHARS
      const now = Number.isFinite(options.now) ? options.now : Date.now()
      const windowMs = options.windowMs === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY
        : Number.isFinite(options.windowMs) ? options.windowMs : PROGRESS_RECENT_WINDOW_MS
      const cutoff = now - windowMs
      const conversations = Array.isArray(data && data.conversations) ? data.conversations : []
      const workspaces = Array.isArray(data && data.workspaces) ? data.workspaces : []
      const projects = []
      const byWorkspace = new Map()
      // Unknown workspace ids (per-dispatch directories) share one trailing bucket.
      const projectFor = (workspaceId) => {
        const workspace = workspaces.find((item) => item && item.id === workspaceId)
        const key = workspace === undefined ? OTHER_PROJECT_ID : workspace.id
        const existing = byWorkspace.get(key)
        if (existing !== undefined) return existing
        const project = workspace === undefined
          ? { id: OTHER_PROJECT_ID, title: '', path: '', other: true, conversations: 0, items: [], stale: 0 }
          : { id: workspace.id, title: workspace.title || basename(workspace.path || '') || workspace.id, path: workspace.path || '', other: false, conversations: 0, items: [], stale: 0 }
        projects.push(project)
        byWorkspace.set(key, project)
        return project
      }
      for (const workspace of workspaces) {
        if (!workspace || typeof workspace.id !== 'string') continue
        projectFor(workspace.id)
      }
      // One project holds every conversation; each is summarised once, then
      // clustered into items by key, shared identifier, or title similarity.
      const perProject = new Map()
      let latestAt = 0
      let conversationCount = 0
      for (const conversation of conversations) {
        if (!conversation || typeof conversation.id !== 'string') continue
        const project = projectFor(conversation.workspaceId)
        const summary = conversationSummary(conversation, summaryLimit)
        const at = Math.max(Number(conversation.updatedAt) || 0, summary.at)
        let bucket = perProject.get(project.id)
        if (bucket === undefined) {
          bucket = []
          perProject.set(project.id, bucket)
        }
        bucket.push({
          id: conversation.id,
          title: conversation.title || conversation.workspaceTitle || '',
          kind: conversation.kind === 'super' ? 'super' : 'worker',
          status: typeof conversation.status === 'string' ? conversation.status : 'idle',
          updatedAt: at,
          summary: summary.text,
          summaryAt: summary.at,
        })
        project.conversations += 1
        conversationCount += 1
      }
      let staleCount = 0
      for (const project of projects) {
        const entries = perProject.get(project.id) || []
        for (const indexes of clusterConversations(entries)) {
          const members = indexes.map((index) => entries[index])
            .sort((left, right) => (right.summaryAt - left.summaryAt) || (right.updatedAt - left.updatedAt))
          const newest = members[0]
          const updatedAt = Math.max(...members.map((member) => member.updatedAt))
          if (updatedAt < cutoff) {
            project.stale += 1
            staleCount += 1
            continue
          }
          const workers = members.filter((member) => member.kind === 'worker').length
          project.items.push({
            id: `${project.id}::${newest.id}`,
            key: itemKeyOf(newest.title),
            title: newest.title,
            kind: newest.kind,
            status: newest.status,
            updatedAt,
            summary: newest.summary,
            summaryAt: newest.summaryAt,
            conversationCount: members.length,
            workerCount: workers,
            members,
          })
        }
      }
      let itemCount = 0
      for (const project of projects) {
        project.items.sort((left, right) => (right.updatedAt - left.updatedAt) || String(left.title).localeCompare(String(right.title)))
        project.updatedAt = project.items.reduce((max, item) => Math.max(max, item.updatedAt), 0)
        itemCount += project.items.length
        latestAt = Math.max(latestAt, project.updatedAt)
        project.more = Math.max(0, project.items.length - itemLimit)
        project.items = project.items.slice(0, itemLimit)
      }
      const visibleProjects = projects
        .filter((project) => project.items.length > 0)
        .sort((left, right) => (right.updatedAt - left.updatedAt) || String(left.title).localeCompare(String(right.title)))
      visibleProjects.forEach((project, index) => { project.index = index + 1 })
      return {
        projects: visibleProjects,
        projectCount: visibleProjects.length,
        itemCount,
        conversationCount,
        staleCount,
        latestAt,
        windowMs,
        now,
      }
    }


    /**
     * One-line project summary: how many items are in flight, which ones, and
     * the newest item's time. The rail renders it clamped to three lines.
     * @param {Function} t Namespace-bound translate function.
     * @param {object} project One project from {@link progressSummary}.
     * @param {number} now Current time for the relative label.
     * @returns {string} A single paragraph, empty when the project has no items.
     */
    function progressProjectSummaryLine(t, project, now) {
      const items = Array.isArray(project && project.items) ? project.items : []
      if (items.length === 0) return ''
      const head = items.slice(0, 3).map((item) => `${clipText(item.title, 24)}（${t(statusOf(item.status).label)}）`).join('、')
      const rest = items.length - 3
      const base = t('progressProjectLine', { count: items.length, items: head })
      return rest > 0 ? `${base}${t('progressProjectLineMore', { count: rest })}` : base
    }

    /**
     * Markdown body of the project dialog: an overview line plus every item's
     * latest report, newest first.
     * @param {Function} t Namespace-bound translate function.
     * @param {object} project One project from {@link progressSummary}.
     * @param {number} now Current time for relative labels.
     * @param {object} [data] The catalog, used to render each item's newest report as Markdown.
     * @returns {string} Markdown.
     */
    function progressProjectMarkdown(t, project, now, data) {
      const items = Array.isArray(project && project.items) ? project.items : []
      const conversations = Array.isArray(data && data.conversations) ? data.conversations : []
      const lines = [`## ${t('progressProjectOverview')}`, '']
      lines.push(t('progressProjectOverviewLine', {
        count: items.length,
        conversations: project.conversations || 0,
        time: items.length > 0 ? relativeTime(items[0].updatedAt, t, now) : '—',
      }))
      lines.push('')
      for (const [index, item] of items.entries()) {
        const merge = progressMergeLabel(t, item)
        lines.push(`### ${index + 1}. ${item.title || t('untitled')}`)
        lines.push(`- ${t('progressItemStatus')}: ${t(statusOf(item.status).label)} · ${relativeTime(item.updatedAt, t, now)}`)
        if (merge) lines.push(`- ${t('progressItemSessions')}: ${merge}`)
        lines.push('')
        const newest = item.members && item.members[0]
        const source = newest === undefined ? undefined : conversations.find((entry) => entry && entry.id === newest.id)
        const body = source === undefined ? '' : conversationMarkdown(source)
        lines.push(body || item.summary || t('progressNoSummary'))
        lines.push('')
      }
      return lines.join('\n').trim()
    }

    /**
     * How many workers and sessions one merged item stands for.
     * @param {Function} t Namespace-bound translate function.
     * @param {{ workerCount?: number, conversationCount?: number }} item Merged item.
     * @returns {string} A short label, empty when the item has one session.
     */
    function progressMergeLabel(t, item) {
      const sessions = Number(item && item.conversationCount) || 0
      if (sessions <= 1) return ''
      const workers = Number(item && item.workerCount) || 0
      if (workers > 0 && workers !== sessions) return t('progressWorkersAndSessions', { workers, sessions })
      return t('progressWorkers', { count: workers || sessions })
    }

    /**
     * The count line of the progress row: the totals plus the newest update
     * time, so the row carries a summary without being opened.
     * @param {Function} t Namespace-bound translate function.
     * @param {ReturnType<typeof progressSummary>} summary Grouped summary.
     * @param {number} now Current time for the relative label.
     * @returns {string} The headline shown beside the row title.
     */
    function progressHeadline(t, summary, now, compact = false) {
      const counts = `${t('progressProjects', { count: summary.projectCount })} / ${t('progressItems', { count: summary.itemCount })}`
      if (compact || !summary.latestAt) return counts
      return `${counts} · ${relativeTime(summary.latestAt, t, now)}`
    }

    /** Read the persisted multi-select tag filter; malformed values clear it. */
    function readTagFilter(storage) {
      try {
        const raw = storage.getItem(TAG_FILTER_KEY)
        if (!raw) return []
        return normalizeTagList(JSON.parse(raw), { limit: TAG_FILTER_LIMIT })
      } catch {
        return []
      }
    }

    /** Persist the tag filter (same failure-tolerant pattern as rail collapse). */
    function writeTagFilter(storage, tags) {
      const normalized = normalizeTagList(tags, { limit: TAG_FILTER_LIMIT })
      try {
        if (normalized.length === 0) storage.removeItem(TAG_FILTER_KEY)
        else storage.setItem(TAG_FILTER_KEY, JSON.stringify(normalized))
      } catch { /* private mode / closed storage */ }
      return normalized
    }

    /** Unanswered decisions, newest first, for the sidebar and question card. */
    function unresolvedPending(items) {
      return (Array.isArray(items) ? items : [])
        .filter((item) => item && typeof item === 'object' && item.id && item.question)
        .filter((item) => item.status !== 'retracted')
        .filter((item) => item.resolved_at === null || item.resolved_at === undefined)
        .slice()
        .sort((left, right) => (Number(right.created_at) || 0) - (Number(left.created_at) || 0))
    }

    /** Clear the expanded card only when its own answer has been submitted. */
    function answeredCardAfterDismiss(currentId, answeredId) {
      return currentId === answeredId ? '' : currentId
    }

    // ---------------------------------------------------------------------
    // Host API
    // ---------------------------------------------------------------------

    /** Call one plugin API route. */
    async function api(path, options = {}) {
      const headers = { ...REQUEST_HEADER }
      const init = { method: options.method || 'GET', headers }
      if (options.body !== undefined) {
        headers['content-type'] = 'application/json'
        init.body = JSON.stringify(options.body)
      }
      let response
      try {
        response = await fetch(`${API}${path}`, init)
      } catch {
        throw new Error('offline')
      }
      const text = await response.text()
      let value = {}
      try { value = text ? JSON.parse(text) : {} } catch { value = {} }
      if (!response.ok) throw new Error(value.error || `HTTP ${response.status}`)
      return value
    }

    /** Retain a Session and subscribe to its transcript. */
    function useSessionChat(ctx, sessionId) {
      const [nonce, setNonce] = React.useState(0)
      const [state, setState] = React.useState({ sessionId, status: sessionId ? 'loading' : 'idle', binding: undefined, reference: undefined, error: undefined, revision: 0 })
      React.useEffect(() => {
        if (!sessionId) {
          setState({ sessionId, status: 'idle', binding: undefined, reference: undefined, error: undefined, revision: 0 })
          return undefined
        }
        let alive = true
        let reference
        let released = false
        let unsubscribeSession
        let unsubscribeEvents
        setState({ sessionId, status: 'loading', binding: undefined, reference: undefined, error: undefined, revision: 0 })
        const release = () => {
          if (reference && !released) {
            released = true
            reference.release()
          }
        }
        const open = async () => {
          try {
            if (ctx.sessions && typeof ctx.sessions.refresh === 'function') await ctx.sessions.refresh()
            const retained = ctx.sessions.retain(sessionId, { source: 'gateway' })
            reference = retained
            const binding = await retained.ready
            if (!alive) {
              release()
              return
            }
            const bump = () => setState((previous) => ({ ...previous, revision: previous.revision + 1 }))
            unsubscribeSession = binding.session.subscribe(bump)
            unsubscribeEvents = binding.eventSource.subscribe(bump)
            setState({ sessionId, status: 'ready', binding, reference: retained, error: undefined, revision: 0 })
          } catch (error) {
            if (alive) setState({ sessionId, status: 'error', binding: undefined, reference: undefined, error: error instanceof Error ? error : new Error(String(error)), revision: 0 })
          }
        }
        open()
        return () => {
          alive = false
          if (unsubscribeSession) unsubscribeSession()
          if (unsubscribeEvents) unsubscribeEvents()
          release()
        }
      }, [ctx, sessionId, nonce])
      return { ...state, retry: () => setNonce((value) => value + 1) }
    }

    /** Poll the plugin's conversation catalog. */
    function useCatalog() {
      const [state, setState] = React.useState({ status: 'loading', data: undefined, error: undefined })
      const load = React.useCallback(async (bootstrap) => {
        try {
          const data = bootstrap ? await api('/bootstrap', { method: 'POST' }) : await api('/state')
          setState({ status: 'ready', data, error: undefined })
          return data
        } catch (error) {
          setState((previous) => ({ ...previous, status: previous.data ? previous.status : 'error', error: error instanceof Error ? error : new Error(String(error)) }))
          throw error
        }
      }, [])
      React.useEffect(() => {
        let alive = true
        let timer
        const boot = async () => {
          try {
            await load(true)
          } catch {
            if (!alive) return
            timer = setTimeout(boot, 3000)
            return
          }
          timer = setInterval(async () => {
            if (document.hidden) return
            try { await load(false) } catch { /* keep the last good catalog */ }
          }, 2500)
        }
        boot()
        return () => { alive = false; clearTimeout(timer); clearInterval(timer) }
      }, [load])
      return { ...state, reload: () => load(false), bootstrap: () => load(true) }
    }

    /** The panel locale, used for host-rendered copy. */
    function activeLocale(ctx) {
      try {
        const snapshot = ctx && ctx.locale && typeof ctx.locale.getSnapshot === 'function' ? ctx.locale.getSnapshot() : undefined
        if (snapshot && typeof snapshot.active === 'string' && snapshot.active.length > 0) return snapshot.active
      } catch { /* a closed locale service falls back to English */ }
      return 'en'
    }

    /**
     * Poll the optional private-module sections once a minute, keeping the last
     * good payload on failure and skipping ticks while the page is hidden.
     * @param {object} ctx Client context, for the panel locale.
     * @returns {{ status: string, sections: Array<object>, error: Error|undefined, refresh: Function }} Poller state.
     */
    function useExtensions(ctx) {
      const [state, setState] = React.useState({ status: 'loading', sections: [], error: undefined })
      const aliveRef = React.useRef(true)
      React.useEffect(() => () => { aliveRef.current = false }, [])
      const load = React.useCallback(async () => {
        try {
          const payload = await api(`/extensions?locale=${encodeURIComponent(activeLocale(ctx))}`)
          if (!aliveRef.current) return
          const failed = payload && typeof payload.error === 'string'
          setState({
            status: failed ? 'error' : 'ready',
            sections: Array.isArray(payload && payload.sections) ? payload.sections : [],
            error: failed ? new Error(payload.error) : undefined,
          })
        } catch (error) {
          if (aliveRef.current) {
            setState((previous) => ({ status: previous.sections.length > 0 ? previous.status : 'error', sections: previous.sections, error: error instanceof Error ? error : new Error(String(error)) }))
          }
        }
      }, [ctx])
      React.useEffect(() => {
        aliveRef.current = true
        let timer
        const tick = () => { if (typeof document === 'undefined' || !document.hidden) load().catch(() => {}) }
        tick()
        timer = setInterval(tick, EXTENSIONS_POLL_MS)
        return () => { aliveRef.current = false; clearInterval(timer) }
      }, [load])
      return { ...state, refresh: load }
    }

    /**
     * The locale/timezone the host should report to Platform. The account
     * client metadata makes Platform answer as this UI, not the last caller.
     */
    function usageRequestPath(ctx) {
      const locale = activeLocale(ctx)
      const offset = -new Date().getTimezoneOffset() * 60
      return `/usage?locale=${encodeURIComponent(locale)}&tz=${offset}`
    }

    /**
     * Balance + 24-hour usage. Refreshes every 60 seconds and whenever the
     * panel regains window focus or visibility. A failed refresh keeps the last
     * good payload; the widget never surfaces a raw error.
     */
    function useUsage(ctx) {
      const [state, setState] = React.useState({ status: 'loading', data: undefined, error: undefined })
      const aliveRef = React.useRef(true)
      React.useEffect(() => () => { aliveRef.current = false }, [])
      const load = React.useCallback(async () => {
        try {
          const data = await api(usageRequestPath(ctx))
          if (aliveRef.current) setState({ status: 'ready', data, error: undefined })
        } catch (error) {
          if (aliveRef.current) {
            setState((previous) => ({ ...previous, status: previous.data ? 'stale' : 'error', error }))
          }
        }
      }, [ctx])
      React.useEffect(() => {
        aliveRef.current = true
        let timer
        const tick = () => { load().catch(() => {}) }
        tick()
        timer = setInterval(() => {
          if (typeof document === 'undefined' || !document.hidden) tick()
        }, 60_000)
        const onFocus = () => tick()
        const onVisibility = () => {
          if (typeof document === 'undefined' || !document.hidden) tick()
        }
        if (typeof window !== 'undefined') window.addEventListener('focus', onFocus)
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
        return () => {
          aliveRef.current = false
          clearInterval(timer)
          if (typeof window !== 'undefined') window.removeEventListener('focus', onFocus)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [load])
      return { ...state, refresh: load }
    }


    /** A ticking clock for relative labels. */
    function useNow() {
      const [now, setNow] = React.useState(Date.now())
      React.useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 30_000)
        return () => clearInterval(timer)
      }, [])
      return now
    }

    // ---------------------------------------------------------------------
    // Components
    // ---------------------------------------------------------------------

    /** The sidebar glyph. */
    function Icon({ size = 18, active }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { display: 'block', opacity: active ? 1 : 0.9 },
      },
      h('circle', { cx: 12, cy: 12, r: 3.1, fill: 'currentColor', stroke: 'none' }),
      h('path', { d: 'M12 2.8v3.2M12 18v3.2M2.8 12h3.2M18 12h3.2' }),
      h('path', { d: 'M5.5 5.5l2.3 2.3M16.2 16.2l2.3 2.3M18.5 5.5l-2.3 2.3M7.8 16.2l-2.3 2.3' }),
      h('circle', { cx: 12, cy: 12, r: 8.4, opacity: 0.35 }))
    }

    /** Account balance plus the last 24 hours of local usage, in the header. */
    function UsageWidget({ t, usage, now }) {
      const [open, setOpen] = React.useState(false)
      const rootRef = React.useRef(null)
      React.useEffect(() => {
        if (!open) return undefined
        const onPointer = (event) => {
          const node = rootRef.current
          if (node && typeof node.contains === 'function' && !node.contains(event.target)) setOpen(false)
        }
        const onKey = (event) => { if (event.key === 'Escape') setOpen(false) }
        if (typeof document !== 'undefined') {
          document.addEventListener('pointerdown', onPointer)
          document.addEventListener('keydown', onKey)
        }
        return () => {
          if (typeof document !== 'undefined') {
            document.removeEventListener('pointerdown', onPointer)
            document.removeEventListener('keydown', onKey)
          }
        }
      }, [open])

      const data = usage ? usage.data : undefined
      const balance = data ? data.balance : undefined
      const usageData = data ? data.usage : undefined
      const platformData = data ? data.platform : undefined
      const rows = usageKeyRows(usageData)
      const moneyRows = platformRows(platformData)
      const moneyTotal = platformTotal(platformData)
      const readyUsage = !!(usageData && usageData.status === 'ready')
      const usagePartial = !!(usageData && usageData.status === 'ready' && usageData.partial === true)
      const total = totalUsageTokens(usageData)
      const generatedAt = data ? Number(data.generatedAt) : 0
      const updatedLabel = Number.isFinite(generatedAt) && generatedAt > 0
        ? `${t('usageUpdated')} ${relativeTime(generatedAt, t, now)}`
        : ''
      const refresh = () => { if (usage && typeof usage.refresh === 'function') usage.refresh().catch(() => {}) }

      const wallets = balance && balance.status === 'ready' && Array.isArray(balance.wallets) ? balance.wallets : []
      const bonusWallets = balance && balance.status === 'ready' && Array.isArray(balance.bonusWallets) ? balance.bonusWallets : []
      const balanceNote = !balance || balance.status === 'failed' || balance.status === 'unavailable'
        ? t('balanceUnavailable')
        : balance.status === 'signed-out'
          ? t('balanceSignedOut')
          : wallets.length === 0 ? t('balanceUnavailable') : ''
      const usageNote = !usageData || usageData.status === 'unavailable' || usageData.status === 'failed'
        ? t('usageUnavailable')
        : t('noUsage')
      const platformNote = platformData && platformData.status === 'disabled'
        ? t('platformDisabled')
        : !platformData || platformData.status === 'unavailable' || platformData.status === 'failed'
          ? t('platformUnavailable')
          : platformData.status === 'signed-out'
            ? t('platformSignedOut')
            : moneyRows.length === 0 ? t('noPlatformSpend') : ''
      const spendWindow = moneyTotal ? t('today') : t('last24h')
      const spendAmount = moneyTotal ? formatMoney(moneyTotal.cost, moneyTotal.currency) : readyUsage ? formatTokens(total) : '—'
      const spendTitle = moneyTotal ? t('platformSpendTitle') : t('spendTitle')

      const walletRow = (wallet, key) => h('div', { key, className: 'sa-usage-wallet' },
        h('span', null, wallet.currency),
        h('strong', null, formatWallet(wallet)))

      return h('div', { className: 'sa-usage', ref: rootRef },
        h('button', {
          type: 'button',
          className: 'sa-chip sa-usage-chip sa-usage-balance',
          title: `${t('balanceTitle')}${balanceNote ? ` — ${balanceNote}` : ''}`,
          'aria-label': t('balanceTitle'),
          'aria-haspopup': 'dialog',
          'aria-expanded': open ? 'true' : 'false',
          onClick: () => setOpen((value) => !value),
        },
        h('span', { className: 'sa-usage-amount' }, balanceText(balance)),
        h('svg', {
          className: 'sa-usage-caret', width: 10, height: 10, viewBox: '0 0 24 24', fill: 'none',
          stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', 'aria-hidden': true,
        }, h('path', { d: 'M8 10l4 4 4-4' }))),
        h('button', {
          type: 'button',
          className: 'sa-chip sa-usage-chip spend sa-usage-spend',
          title: spendTitle,
          'aria-label': spendTitle,
          'aria-haspopup': 'dialog',
          'aria-expanded': open ? 'true' : 'false',
          onClick: () => setOpen((value) => !value),
        },
        h('span', { className: 'sa-usage-window' }, spendWindow),
        h('span', { className: 'sa-usage-amount' }, spendAmount)),
        open && h('div', { className: 'sa-usage-pop', role: 'dialog', 'aria-label': t('usagePanelTitle') },
          h('div', { className: 'sa-usage-pop-head' },
            h('span', { className: 'sa-usage-pop-title' }, t('usagePanelTitle')),
            updatedLabel && h('span', { className: 'sa-usage-pop-time' }, updatedLabel),
            h('button', {
              type: 'button', className: 'sa-usage-refresh', title: t('usageRefresh'), 'aria-label': t('usageRefresh'), onClick: refresh,
            }, h('svg', { width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', 'aria-hidden': true },
              h('path', { d: 'M20 11a8 8 0 1 0-2.3 5.7' }), h('path', { d: 'M20 4v7h-7' })))),
          h('div', { className: 'sa-usage-window-note' }, t('differentWindows')),
          h('div', { className: 'sa-usage-section' },
            wallets.length > 0
              ? wallets.map((wallet, index) => walletRow(wallet, `wallet-${index}`))
              : h('div', { className: 'sa-usage-empty' }, balanceNote),
            bonusWallets.length > 0 && h('div', { className: 'sa-usage-section' },
              h('div', { className: 'sa-usage-section-title' }, t('bonusBalance')),
              bonusWallets.map((wallet, index) => walletRow(wallet, `bonus-${index}`)))),
          h('div', { className: 'sa-usage-section' },
            h('div', { className: 'sa-usage-section-title' }, t('apiKeysTitle'), h('span', { className: 'sa-usage-tag' }, t('platformPrivateTag'))),
            moneyRows.length > 0
              ? moneyRows.map((row) => h('div', { key: `platform-${row.id}-${row.currency}`, className: 'sa-usage-key' },
                h('div', { className: 'sa-usage-key-head' },
                  h('span', { className: 'sa-usage-key-name', title: row.label || row.id },
                    row.label || t('keyFallback', { id: row.id.slice(0, 6) })),
                  row.keyType && h('span', { className: 'sa-usage-key-kind' }, row.keyType),
                  h('span', { className: 'sa-usage-key-total' }, formatMoney(row.cost, row.currency))),
                row.models.length > 0 && h('div', { className: 'sa-usage-key-detail' }, row.models.join(' · '))))
              : h('div', { className: 'sa-usage-empty' }, platformNote)),
          h('div', { className: 'sa-usage-section' },
            h('div', { className: 'sa-usage-section-title' }, t('rollingLabel'), h('span', { className: 'sa-usage-tag' }, t('localTag'))),
            rows.length > 0
              ? rows.map((row) => h('div', { key: row.provider, className: 'sa-usage-key' },
                h('div', { className: 'sa-usage-key-head' },
                  h('span', { className: 'sa-usage-key-name', title: row.models.join(', ') },
                    row.providerName || (row.provider === 'unknown' ? t('unknownProvider') : row.provider)),
                  h('span', { className: 'sa-usage-key-kind' }, row.kind === 'account' ? t('account') : t('apiKey')),
                  h('span', { className: 'sa-usage-key-total', title: `${row.totalTokens} tokens` }, formatTokens(row.totalTokens))),
                h('div', { className: 'sa-usage-key-detail' }, usageBreakdown(row, t)),
                row.lastAt > 0 && h('div', { className: 'sa-usage-key-detail' }, `${t('usageLastRequest')} ${relativeTime(row.lastAt, t, now)}`)))
              : h('div', { className: 'sa-usage-empty' }, usageNote),
            usagePartial && h('div', { className: 'sa-usage-key-detail' }, t('usagePartial'))),
          h('div', { className: 'sa-usage-note' }, t('usageNote')))
      )
    }

    /**
     * The shared total + running summary used by both the conversation title
     * and the right-rail header. Running=0 renders only the total: no separator.
     */
    function WorkerSummary({ t, stats, placement = 'header', className = 'sa-worker-summary' }) {
      if (!stats || !Number.isFinite(stats.total) || stats.total <= 0) return null
      const running = Number.isFinite(stats.running) && stats.running > 0
      const totalLabel = t('workerCount', { count: stats.total })
      const runningLabel = running ? t('workerRunningCount', { count: stats.running }) : ''
      return h('span', {
        className,
        'data-sa-worker-stats': placement,
        'data-sa-worker-total': String(stats.total),
        'data-sa-worker-running': String(running ? stats.running : 0),
        title: running ? `${totalLabel} · ${runningLabel}` : totalLabel,
      },
      h('span', { className: 'sa-worker-summary-total' }, totalLabel),
      running && h('span', { className: 'sa-worker-summary-sep' }, '·'),
      running && h('span', { className: 'sa-worker-summary-running' }, runningLabel))
    }

    /** The header of the panel. */
    function Header({ t, conversation, statusLabel, usage, now, stats, onNew, onToggleRail, railOpen, onOpenInDsh, onBack }) {
      const isWorker = conversation && conversation.kind === 'worker'
      const title = isWorker ? `${t('worker')} · ${conversation.title}` : (conversation ? conversation.title : t('title'))
      const counts = !isWorker && conversation
        ? h(WorkerSummary, { t, stats, placement: 'header', className: 'sa-title-counts' })
        : null
      return h('div', { className: 'sa-top' },
        h('div', { className: 'sa-brand' },
          h('span', { className: 'sa-brand-mark' }, h(Icon, { size: 20, active: true })),
          h('div', { className: 'sa-brand-text' },
            h('div', { className: 'sa-title', title },
              h('span', { className: 'sa-title-text' }, title),
              counts),
            h('div', { className: 'sa-subtitle' }, isWorker ? t('workerBanner') : t('subtitle')))),
        h('div', { className: 'sa-top-meta' },
          h(UsageWidget, { t, usage, now }),
          conversation && h('span', { className: 'sa-chip', title: conversation.workspacePath || '' },
            h('span', null, t('workspace')),
            h('strong', null, basename(conversation.workspacePath) || t('workspaceFallback'))),
          conversation && h('span', { className: 'sa-chip' }, h('span', { className: `sa-dot ${statusLabel.tone}` }), t(statusLabel.label)),
          isWorker && onBack && h('button', { type: 'button', className: 'sa-button ghost', onClick: onBack }, t('backToSuper')),
          conversation && h('button', { type: 'button', className: 'sa-icon-button', title: t('openInDsh'), onClick: onOpenInDsh, 'aria-label': t('openInDsh') },
            h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
              h('path', { d: 'M14 4h6v6' }), h('path', { d: 'M20 4l-9 9' }), h('path', { d: 'M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5' }))),
          h('button', { type: 'button', className: 'sa-button primary', onClick: onNew }, t('newConversation')),
          h('button', { type: 'button', className: 'sa-icon-button sa-rail-toggle', title: railOpen ? t('hideHistory') : t('showHistory'), onClick: onToggleRail, 'aria-label': railOpen ? t('hideHistory') : t('showHistory') },
            h('svg', { width: 17, height: 17, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' },
              h('path', { d: 'M4 6h16M4 12h16M4 18h16' })))))
    }

    /** Tags plus inline add/remove controls for the selected worker. */
    function WorkerTagsBar({ t, worker, onSave }) {
      const tags = normalizeTagList(worker && worker.tags)
      const [draft, setDraft] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const commit = async (next) => {
        setBusy(true)
        setError('')
        try {
          await onSave(normalizeTagList(next))
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setBusy(false)
        }
      }
      const add = () => {
        const incoming = normalizeTagList(String(draft || '').split(','))
        if (incoming.length === 0) { setDraft(''); return }
        const next = normalizeTagList([...tags, ...incoming])
        if (next.length === tags.length) {
          setError(t('tagLimit', { count: MAX_WORKER_TAGS }))
          return
        }
        setDraft('')
        commit(next)
      }
      const remove = (tag) => commit(tags.filter((value) => value !== tag))
      return h('div', { className: 'sa-worker-tags-bar', 'data-sa-worker-tags': worker.id },
        h('span', { className: 'sa-tags-label' }, t('workerTags')),
        tags.length === 0 && h('span', { className: 'sa-tags-empty' }, t('tagsEmpty')),
        tags.map((tag) => h('span', {
          key: tag, className: 'sa-tag-chip', style: tagStyle(tag), title: tag,
        },
        h('span', { className: 'sa-tag-swatch' }),
        h('span', { className: 'sa-tag-label' }, tag),
        h('button', {
          type: 'button',
          className: 'sa-tag-remove',
          title: t('removeTag'),
          'aria-label': `${t('removeTag')}: ${tag}`,
          disabled: busy,
          onClick: () => remove(tag),
        }, '×'))),
        h('span', { className: 'sa-tag-add' },
          h('input', {
            value: draft,
            placeholder: t('tagPlaceholder'),
            'aria-label': t('workerTags'),
            disabled: busy,
            onChange: (event) => setDraft(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') { event.preventDefault(); add() }
              else if (event.key === 'Escape') setDraft('')
            },
          }),
          h('button', { type: 'button', disabled: busy || draft.trim().length === 0, onClick: add }, t('addTag'))),
        error && h('span', { className: 'sa-tags-error' }, error),
        tags.length >= MAX_WORKER_TAGS && h('span', { className: 'sa-tags-hint' }, t('tagLimit', { count: MAX_WORKER_TAGS })))
    }

    /** Multi-select tag filter with an active indicator and a clear action. */
    function TagFilterBar({ t, tags, active, onToggle, onClear, shown, total }) {
      const index = Array.isArray(tags) ? tags : []
      const selected = normalizeTagList(active, { limit: TAG_FILTER_LIMIT })
      if (index.length === 0 && selected.length === 0) return null
      const isSelected = (tag) => selected.some((value) => value.toLocaleLowerCase() === tag.toLocaleLowerCase())
      return h('div', { className: 'sa-tag-filter', 'data-sa-tag-filter': '1' },
        h('div', { className: 'sa-tag-filter-head' },
          h('span', { className: 'sa-tag-filter-title' }, t('tagFilter')),
          selected.length > 0 && h('span', { className: 'sa-tag-filter-active', 'data-sa-filter-active': String(selected.length) }, t('tagFilterActive', { count: selected.length })),
          selected.length > 0 && h('button', { type: 'button', className: 'sa-tag-filter-clear', onClick: onClear }, t('tagFilterClear'))),
        h('div', { className: 'sa-tag-filter-chips' },
          index.map(({ tag, count }) => h('button', {
            key: tag,
            type: 'button',
            className: 'sa-tag-filter-chip',
            style: tagStyle(tag),
            'aria-pressed': isSelected(tag) ? 'true' : 'false',
            title: tag,
            onClick: () => onToggle(tag),
          },
          h('span', { className: 'sa-tag-swatch' }),
          h('span', { className: 'sa-tag-label' }, tag),
          h('span', { className: 'sa-tag-filter-count' }, String(count))))),
        selected.length > 0 && h('div', { className: 'sa-tag-filter-hint' },
          t('tagFilterHint'),
          typeof shown === 'number' && typeof total === 'number' ? ` ${t('tagFilterWorkers', { shown, total })}` : ''))
    }

    /** Colour legend for the turn rail while a tag filter is active. */
    function TurnTagLegend({ t, tags, onClear }) {
      const selected = normalizeTagList(tags, { limit: TAG_FILTER_LIMIT })
      if (selected.length === 0) return null
      return h('div', { className: 'sa-turn-legend', 'data-sa-turn-legend': '1' },
        h('span', { className: 'sa-turn-legend-title' }, t('turnTagLegend')),
        selected.map((tag) => h('span', { key: tag, className: 'sa-tag-chip', style: tagStyle(tag), title: tag },
          h('span', { className: 'sa-tag-swatch' }),
          h('span', { className: 'sa-tag-label' }, tag))),
        onClear && h('button', { type: 'button', className: 'sa-turn-legend-clear', onClick: onClear }, t('tagFilterClear')))
    }

    /**
     * Decorate the stock turn rail in place. React owns the buttons, so this
     * writes only data attributes/CSS variables and observes child insertion;
     * clicks, focus, intersection, and virtualization behavior stay untouched.
     */
    function TurnTagRail({ rootRef, turnTags, t }) {
      React.useEffect(() => {
        const root = rootRef && rootRef.current
        if (!root) return undefined
        if (typeof MutationObserver === 'undefined') {
          decorateTurnMarks(root, turnTags, t)
          return undefined
        }
        let cancelled = false
        let frame
        const run = () => {
          frame = undefined
          if (!cancelled) decorateTurnMarks(root, turnTags, t)
        }
        const schedule = () => {
          if (cancelled || frame !== undefined) return
          frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : setTimeout(run, 0)
        }
        schedule()
        const observer = new MutationObserver(schedule)
        observer.observe(root, { childList: true, subtree: true })
        return () => {
          cancelled = true
          observer.disconnect()
          if (frame !== undefined) {
            if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
            else clearTimeout(frame)
          }
        }
      }, [rootRef, turnTags, t])
      return null
    }

    const ReactComponent = React.Component || class {}

    /** Keep a broken stock surface from blanking the panel; fall back to the custom transcript. */
    class StockSurfaceBoundary extends ReactComponent {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }

      static getDerivedStateFromError() {
        return { failed: true }
      }

      componentDidCatch(error) {
        try { console.warn('dsh-super-agent: stock conversation surface failed; using the custom transcript', error) } catch { /* ignore */ }
      }

      render() {
        return this.state.failed ? this.props.fallback : this.props.children
      }
    }

    /** Fix the embedded Conversation occurrence to the normal Chat view. */
    function FixedChatConversationView(props) {
      return h(React.Fragment, null, props.renderSlot('conversation.session', { view: 'chat' }))
    }

    /** Embed the stock Conversation content factory for the retained Session. */
    function EmbeddedConversation({ sessionId, fallback, useSession, useConversation, useSessions, renderFactorySlot }) {
      const session = useSession((value) => value)
      const conversation = useConversation((value) => value)
      if (!session || !conversation) return null
      const shellPhase = conversation.activeTargets.size > 0 || !session.blank && !session.awaitingFirstTurn || session.running
        ? 'active'
        : session.promptAttempted ? 'engaging' : 'blank'
      const summaryBlank = useSessions((state) => state.byId[sessionId]?.blank)
      const settling = shellPhase === 'blank' && session.openState === 'loading' && summaryBlank !== true
      const hero = shellPhase === 'blank' && (session.openState === 'open' || summaryBlank === true)
      return renderFactorySlot('conversation.content', {
        variant: 'embedded',
        phase: settling ? 'settling' : hero ? 'hero' : 'active',
        hero,
      }, { slots: { views: FixedChatConversationView }, fallback })
    }

    /** Slim worker activity strip shown above the stock conversation. */
    function ProgressStrip({ t, activity }) {
      const { workers, active, latest } = activity
      if (workers.length === 0) return null
      return h('div', { className: 'sa-stock-progress' },
        h('span', { className: `sa-dot ${active.length > 0 ? 'running' : 'idle'}` }),
        h('span', null, active.length > 0 ? t('workersRunning', { count: active.length }) : t('noWorkersRunning')),
        latest && latest.text && h('span', { className: 'sa-stock-progress-sep' }, '·'),
        latest && latest.text && h('span', { className: 'sa-stock-progress-text' },
          `${latest.title || t('worker')}: ${clipText(latest.text)}`))
    }

    /** Render the conversation transcript. */
    function Transcript({ t, chat, conversation, onEmptyNew }) {
      const scrollRef = React.useRef(null)
      const snapshot = chat.binding ? chat.binding.session.getSnapshot() : undefined
      const entries = chat.binding ? chat.binding.eventSource.getSnapshot().entries : []
      const rows = React.useMemo(() => transcriptRows(entries, t), [entries, t])
      const running = !!(snapshot && snapshot.running)
      React.useEffect(() => {
        const node = scrollRef.current
        if (node) node.scrollTop = node.scrollHeight
      }, [rows.length, running])
      if (!conversation) {
        return h('div', { className: 'sa-empty' },
          h('h2', null, t('emptyTitle')),
          h('p', null, t('emptyBody')),
          h('button', { type: 'button', className: 'sa-button primary', onClick: onEmptyNew }, t('newConversation')))
      }
      if (chat.status === 'loading') {
        return h('div', { className: 'sa-chat' }, h('div', { className: 'sa-empty' }, h('p', null, t('loading'))))
      }
      if (chat.status === 'error') {
        return h('div', { className: 'sa-chat' }, h('div', { className: 'sa-empty' },
          h('h2', null, t('loadFailed')),
          h('p', { className: 'sa-error' }, String(chat.error && chat.error.message ? chat.error.message : chat.error || '')),
          h('button', { type: 'button', className: 'sa-button', onClick: () => chat.retry && chat.retry() }, t('retry'))))
      }
      if (rows.length === 0 && !running) {
        return h('div', { className: 'sa-chat' }, h('div', { className: 'sa-empty' },
          h('h2', null, conversation.kind === 'worker' ? conversation.title : t('emptyTitle')),
          h('p', null, conversation.kind === 'worker' ? t('workerBanner') : t('emptyBody'))))
      }
      return h('div', { className: 'sa-chat', ref: scrollRef },
        h('div', { className: 'sa-thread' },
          rows.map((row, index) => h(Row, { key: rowKey(row, index), t, row, conversation })),
          running && h('div', { className: 'sa-typing' }, h('i'), h('i'), h('i'), h('span', null, t('progress')))))
    }

    /** One transcript row. */
    function Row({ t, row, conversation }) {
      if (row.kind === 'user') {
        return h('div', { className: 'sa-row user' },
          h('div', { className: 'sa-row-label' }, t('you')),
          h('div', { className: 'sa-bubble' }, h('div', { className: 'sa-text' }, renderText(row.text))))
      }
      if (row.kind === 'assistant') {
        return h('div', { className: 'sa-row assistant' },
          h('div', { className: 'sa-row-label' }, conversation && conversation.kind === 'worker' ? t('worker') : t('agent')),
          h('div', { className: 'sa-bubble' }, h('div', { className: 'sa-text sa-markdown' }, renderMarkdown(t, row.text))),
          row.interrupted && h('div', { className: 'sa-row-label' }, t('interrupted')))
      }
      if (row.kind === 'notice') {
        return h('div', { className: 'sa-notice' },
          h('span', { className: 'sa-notice-mark' }, '✦'),
          h('div', { className: 'sa-notice-body' },
            row.summary && h('div', { className: 'sa-notice-summary' }, row.summary),
            row.text && h('div', { className: 'sa-notice-text sa-markdown' }, renderMarkdown(t, row.text, { variant: 'compact' }))))
      }
      if (row.kind === 'tool') {
        return h('div', { className: `sa-tool ${row.status}` },
          h('span', null, row.status === 'running' ? '◌' : row.status === 'error' ? '!' : '✓'),
          h('div', { style: { minWidth: 0 } },
            h('div', { className: 'sa-tool-name' }, row.name),
            row.detail && h('div', { className: 'sa-tool-detail' }, row.detail),
            row.output && h('details', { className: 'sa-tool-details' },
              h('summary', null, t('toolResult')),
              h('pre', { className: 'sa-tool-code' }, row.output))))
      }
      if (row.kind === 'error') {
        return h('div', { className: 'sa-error-row' }, row.text)
      }
      return null
    }

    /** The message composer. */
    function Composer({ t, chat, disabled, placeholder, onSend }) {
      const [text, setText] = React.useState('')
      const [sending, setSending] = React.useState(false)
      const [error, setError] = React.useState('')
      const areaRef = React.useRef(null)
      const resize = () => {
        const node = areaRef.current
        if (!node) return
        node.style.height = 'auto'
        node.style.height = `${Math.min(180, node.scrollHeight)}px`
      }
      const send = async () => {
        const value = text.trim()
        if (!value || sending || disabled) return
        setSending(true)
        setError('')
        try {
          await onSend(value)
          setText('')
          if (areaRef.current) areaRef.current.style.height = '26px'
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setSending(false)
        }
      }
      const keyDown = (event) => {
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault()
          send()
        }
      }
      const snapshot = chat.binding ? chat.binding.session.getSnapshot() : undefined
      const running = !!(snapshot && snapshot.running)
      return h('div', { className: 'sa-composer' },
        h('div', { className: 'sa-composer-inner' },
          h('textarea', {
            ref: areaRef,
            value: text,
            placeholder,
            rows: 1,
            disabled: disabled || sending,
            onChange: (event) => { setText(event.target.value); resize() },
            onKeyDown: keyDown,
          }),
          h('div', { className: 'sa-composer-actions' },
            running && h('button', { type: 'button', className: 'sa-button', onClick: () => { Promise.resolve(chat.binding.session.cancel()).catch(() => {}) } }, t('stop')),
            h('button', { type: 'button', className: 'sa-button primary', disabled: disabled || sending || text.trim().length === 0, onClick: send },
              sending ? t('sending') : t('send')))),
        error && h('div', { className: 'sa-composer-error' }, error),
        h('div', { className: 'sa-composer-hint' }, h('span', null, 'Enter ↵'), h('span', null, 'Shift+Enter')))
    }

    /** Inline question card: choices plus free text, with an answered state. */
    function PendingQuestionCard({ t, item, answer, onAnswer, onDismiss }) {
      const [selected, setSelected] = React.useState('')
      const [text, setText] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const retracted = item && item.status === 'retracted'
      React.useEffect(() => {
        setSelected('')
        setText('')
      }, [item && item.id, item && item.revision])
      if (retracted) return null
      const answered = typeof answer === 'string' && answer.length > 0
      const options = Array.isArray(item.options) ? item.options : []
      const revision = Number.isInteger(item.revision) && item.revision > 0 ? item.revision : 1
      const history = Array.isArray(item.history) ? item.history : []
      const previous = history.at(-1)
      const revisionTitle = previous && revision > 1
        ? t('pendingRevisionTooltip', {
          revision,
          previousRevision: Number(previous.revision) || revision - 1,
          question: clipText(previous.question, 240),
          context: clipText(previous.context, 240) || '—',
          options: Array.isArray(previous.options) && previous.options.length > 0 ? clipText(previous.options.join(' · '), 240) : '—',
        })
        : ''
      const submit = async () => {
        const value = text.trim() || selected
        if (value.length === 0) {
          setError(t('pendingAnswerRequired'))
          return
        }
        setBusy(true)
        setError('')
        try {
          await onAnswer(item, value)
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        } finally {
          setBusy(false)
        }
      }
      return h('section', {
        className: `sa-pending-card${answered ? ' answered' : ''}`,
        'data-sa-pending-card': item.id,
        'data-state': answered ? 'answered' : 'open',
      },
      h('div', { className: 'sa-pending-card-head' },
        h('span', { className: 'sa-pending-card-label' }, answered ? t('pendingAnswered') : t('pending')),
        revision > 1 && h('span', { className: 'sa-pending-updated', title: revisionTitle, 'data-sa-pending-revision': String(revision) }, t('pendingUpdated', { revision })),
        answered && h('span', { className: 'sa-pending-card-check' }, '✓'),
        !answered && h('button', {
          type: 'button',
          className: 'sa-icon-button sa-pending-card-close',
          title: t('pendingDismiss'),
          'aria-label': t('pendingDismiss'),
          onClick: onDismiss,
        }, '×')),
      h('div', { className: 'sa-pending-question sa-markdown' }, renderMarkdown(t, item.question, { variant: 'compact' })),
      item.context && h('div', { className: 'sa-pending-context sa-markdown' }, renderMarkdown(t, item.context, { variant: 'compact' })),
      answered
        ? h('div', { className: 'sa-pending-answer' },
          h('div', { className: 'sa-pending-answer-label' }, t('pendingAnswerLabel')),
          h('div', { className: 'sa-pending-answer-text' }, answer))
        : h(React.Fragment, null,
          options.length > 0 && h('div', { className: 'sa-pending-options' },
            options.map((option, index) => h('button', {
              key: `option-${index}`,
              type: 'button',
              className: `sa-pending-option${selected === option ? ' selected' : ''}`,
              disabled: busy,
              onClick: () => { setSelected(option); setText(option) },
            }, option))),
          h('div', { className: 'sa-pending-free' },
            h('textarea', {
              value: text,
              rows: 2,
              disabled: busy,
              placeholder: t('pendingPlaceholder'),
              'aria-label': t('pendingAnswerLabel'),
              onChange: (event) => { setText(event.target.value); setSelected('') },
            })),
          error && h('div', { className: 'sa-pending-error' }, error),
          h('div', { className: 'sa-pending-actions' },
            h('button', {
              type: 'button',
              className: 'sa-button primary',
              disabled: busy || (text.trim().length === 0 && selected.length === 0),
              onClick: submit,
            }, busy ? t('pendingSubmitting') : t('pendingSubmit')),
            h('span', { className: 'sa-pending-hint' }, t('pendingCardHint')))))
    }

    /** One pending-decision row in the rail. */
    function PendingDecisionItem({ t, item, now, onOpen, expanded }) {
      const optionCount = Array.isArray(item.options) ? item.options.length : 0
      return h('button', {
        type: 'button',
        className: `sa-item sa-pending-item${expanded ? ' selected' : ''}`,
        title: item.question,
        'data-pending-id': item.id,
        onClick: () => onOpen(item),
      },
      h('span', { className: 'sa-pending-mark' }, '?'),
      h('span', { className: 'sa-item-main' },
        h('span', { className: 'sa-item-title' }, item.question),
        item.context && h('span', { className: 'sa-item-message' }, clipText(item.context, 120)),
        h('span', { className: 'sa-item-meta' },
          Number(item.revision) > 1 && h('span', { className: 'sa-badge' }, t('pendingUpdated', { revision: item.revision })),
          Number(item.revision) > 1 && h('span', null, '·'),
          optionCount > 0 && h('span', null, t('pendingOptions', { count: optionCount })),
          optionCount > 0 && h('span', null, '·'),
          h('span', null, relativeTime(item.created_at, t, now)))))
    }

    /** One history row. */
    function HistoryItem({ t, item, selected, now, onSelect, nested }) {
      const status = statusOf(item.status)
      const badge = item.status === 'needs_input' ? h('span', { className: 'sa-badge warn' }, t('statusNeedsInput'))
        : item.status === 'failed' ? h('span', { className: 'sa-badge error' }, t('statusFailed')) : null
      return h('button', {
        type: 'button',
        className: `sa-item${selected ? ' selected' : ''}${nested ? ' worker' : ''}`,
        onClick: () => onSelect(item),
        title: item.workspacePath || '',
      },
      h('span', { className: `sa-dot ${status.tone}` }),
      h('span', { className: 'sa-item-main' },
        h('span', { className: 'sa-item-title' }, item.title || t('untitled'), badge),
        h('span', { className: 'sa-item-meta' },
          h('span', null, basename(item.workspacePath) || t('workspaceFallback')),
          h('span', null, '·'),
          h('span', null, relativeTime(item.updatedAt, t, now))),
        normalizeTagList(item.tags).length > 0 && h('span', { className: 'sa-item-tags' },
          normalizeTagList(item.tags).map((tag) => h('span', {
            key: tag, className: 'sa-tag-chip', style: tagStyle(tag), title: tag,
          },
          h('span', { className: 'sa-tag-swatch' }),
          h('span', { className: 'sa-tag-label' }, tag)))),
        item.lastMessage && h('span', { className: 'sa-item-message' }, item.lastMessage)))
    }

    /** One collapsible rail section header. */
    function RailSectionHead({ t, section, title, note, count, countTitle, expanded, onToggle }) {
      const labels = section === 'pending' ? { expand: 'expandPending', collapse: 'collapsePending' }
        : section === 'progress' ? { expand: 'expandProgress', collapse: 'collapseProgress' }
          : typeof section === 'string' && section.startsWith(EXTENSION_PREFIX) ? { expand: 'expandSection', collapse: 'collapseSection' }
            : { expand: 'expandConversations', collapse: 'collapseConversations' }
      return h('button', {
        type: 'button',
        className: 'sa-rail-section-head',
        'data-section-head': section,
        'aria-expanded': expanded ? 'true' : 'false',
        title: t(expanded ? labels.collapse : labels.expand),
        onClick: () => onToggle(section),
      },
      h('svg', {
        className: 'sa-rail-chevron', width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 2.1, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      }, h('path', { d: 'M6 9l6 6 6-6' })),
      h('span', { className: 'sa-rail-section-title' }, title),
      note && h('span', { className: 'sa-rail-section-note', 'data-sa-window': '48h' }, note),
      h('span', { className: 'sa-rail-section-count', title: countTitle || undefined }, count))
    }

    /**
    /**
     * The rail list: one row per project. Each row carries the project's item
     * count, its newest update, and a short project-level summary; clicking it
     * opens the project dialog. No row selects a conversation.
     */
    function ProgressSummaryBody({ t, summary, now, onOpenProject = () => {} }) {
      return h('div', { className: 'sa-rail-section-list sa-progress-list', 'data-sa-progress': '1' },
        summary.projects.map((project) => h('button', {
          type: 'button',
          className: 'sa-progress-project-row',
          key: project.id,
          'data-project-row': project.other ? '__other__' : project.id,
          title: t('progressOpenProject'),
          onClick: () => onOpenProject(project),
        },
        h('span', { className: 'sa-progress-row-head' },
          h('span', { className: 'sa-progress-index' }, String(project.index)),
          h('span', { className: 'sa-progress-row-title' }, project.other ? t('otherWorkspaces') : project.title),
          h('span', { className: 'sa-progress-row-count' }, t('progressItems', { count: project.items.length }))),
        h('span', { className: 'sa-progress-row-summary' }, progressProjectSummaryLine(t, project, now)),
        h('span', { className: 'sa-progress-row-time' },
          relativeTime(project.updatedAt, t, now),
          project.conversations > 0 && h('span', { className: 'sa-progress-row-conversations' }, t('progressSessions', { count: project.conversations }))))),
        (summary.staleCount || 0) > 0 && h('div', { className: 'sa-progress-stale', 'data-sa-progress-stale': String(summary.staleCount) },
          t('progressStaleHidden', { count: summary.staleCount })))
    }

    /**
     * Resolve one project for the dialog from the same catalog the rail reads.
     * @param {object} data The `/superagent/api/state` payload.
     * @param {string} projectId Workspace id, or `__other__`.
     * @param {number} [now] Current time for the 48-hour window.
     * @returns {object|undefined} Project detail, undefined when it has no recent items.
     */
    function progressProjectDetail(data, projectId, now) {
      const summary = progressSummary(data, { itemLimit: Number.POSITIVE_INFINITY, now })
      const project = summary.projects.find((item) => item.id === projectId)
      if (project === undefined) return undefined
      return {
        id: project.id,
        title: project.other ? '' : project.title,
        other: project.other,
        itemCount: project.items.length,
        conversations: project.conversations,
        updatedAt: project.updatedAt,
        project,
      }
    }

    /** Focusable descendants of the dialog, in tab order. */
    function focusableIn(node) {
      if (!node || typeof node.querySelectorAll !== 'function') return []
      return [...node.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
    }

    /** One contributed rail section: an error line, an empty line, then one row per item. */
    function ExtensionSectionBody({ t, section, onOpenItem = () => {} }) {
      const items = section && Array.isArray(section.items) ? section.items : []
      return h('div', { className: 'sa-rail-section-list sa-ext-list', 'data-sa-extension': section.id },
        section.error && h('div', { className: 'sa-ext-error', 'data-sa-extension-error': '1' }, section.error),
        items.length === 0 && !section.error && h('div', { className: 'sa-rail-empty' }, section.empty || t('loading')),
        items.map((item) => h('button', {
          type: 'button',
          key: item.id,
          className: 'sa-ext-row',
          'data-extension-item': item.id,
          title: item.title,
          onClick: () => onOpenItem(section, item),
        },
        h('span', { className: `sa-ext-dot ${item.tone || 'muted'}` }),
        h('span', { className: 'sa-ext-main' },
          h('span', { className: 'sa-ext-title' }, item.title || t('untitled')),
          item.meta && h('span', { className: `sa-ext-meta${item.urgent ? ' urgent' : ''}` }, item.meta)))))
    }

    /**
     * One contributed item's details: the section it belongs to, the labelled
     * values the host sent, and its note. Read-only. Closing paths: the X
     * button, the backdrop, and Escape.
     */
    function ExtensionItemDialog({ t, section, item, open, onClose }) {
      const panelRef = React.useRef(null)
      const closeRef = React.useRef(null)
      React.useEffect(() => {
        if (!open || typeof document === 'undefined') return undefined
        const previousFocus = document.activeElement
        const bodyOverflow = document.body.style.overflow
        document.body.style.overflow = 'hidden'
        const focusTimer = setTimeout(() => { if (closeRef.current && closeRef.current.focus) closeRef.current.focus() }, 0)
        return () => {
          clearTimeout(focusTimer)
          document.body.style.overflow = bodyOverflow
          if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus()
        }
      }, [open])
      if (!open || !item) return null
      const onKeyDown = (event) => {
        if (!event) return
        if (event.key === 'Escape') {
          event.preventDefault?.()
          event.stopPropagation?.()
          onClose()
          return
        }
        if (event.key !== 'Tab') return
        const nodes = focusableIn(panelRef.current)
        if (nodes.length === 0) return
        const first = nodes[0]
        const last = nodes[nodes.length - 1]
        const active = document.activeElement
        if (event.shiftKey && (active === first || active === panelRef.current)) {
          event.preventDefault?.()
          last.focus()
        } else if (!event.shiftKey && active === last) {
          event.preventDefault?.()
          first.focus()
        }
      }
      const titleId = 'sa-extension-title'
      const fields = Array.isArray(item.fields) ? item.fields : []
      const row = (label, value, className) => h('div', { className: 'sa-ext-field' },
        h('span', { className: 'sa-ext-field-label' }, label),
        h('span', { className: `sa-ext-field-value${className ? ` ${className}` : ''}` }, value))
      return h('div', {
        className: 'sa-modal',
        'data-sa-extension-dialog': String(item.id),
        onClick: (event) => { if (event && event.target === event.currentTarget) onClose() },
        onKeyDown,
      },
      h('div', {
        className: 'sa-modal-panel',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': titleId,
        tabIndex: -1,
        ref: panelRef,
      },
      h('div', { className: 'sa-modal-head' },
        h('div', { className: 'sa-modal-head-text' },
          h('span', { className: 'sa-modal-title', id: titleId }, item.title || t('untitled')),
          h('span', { className: 'sa-modal-subtitle' }, [section && section.title, item.meta].filter(Boolean).join(' · '))),
        h('button', {
          type: 'button',
          className: 'sa-icon-button sa-modal-close',
          'data-sa-extension-close': '1',
          ref: closeRef,
          title: t('close'),
          'aria-label': t('close'),
          onClick: () => onClose(),
        }, '\u00d7')),
      h('div', { className: 'sa-modal-body' },
        h('div', { className: 'sa-ext-fields' },
          fields.map((field, index) => h('div', { key: String(index) },
            row(field.label, field.value, field.tone)))),
        item.note && h('div', { className: 'sa-ext-note sa-markdown', 'data-sa-extension-note': '1' },
          renderMarkdown(t, item.note)))))
    }

    /**
     * One project's full progress. The body is Markdown built from the catalog
     * the panel polls, so a report that lands while the dialog is open replaces
     * the text in place. Closing paths: the X button, the backdrop, and Escape.
     * There is no navigation from here on purpose.
     */
    function ProgressProjectDialog({ t, data, projectId, open, onClose, now }) {
      const detail = React.useMemo(
        () => (open && projectId ? progressProjectDetail(data, projectId, now) : undefined),
        [data, projectId, open, now],
      )
      const markdown = React.useMemo(
        () => (detail ? progressProjectMarkdown(t, detail.project, now, data) : ''),
        [detail, t, now, data],
      )
      const panelRef = React.useRef(null)
      const closeRef = React.useRef(null)
      React.useEffect(() => {
        if (!open || typeof document === 'undefined') return undefined
        const previousFocus = document.activeElement
        const bodyOverflow = document.body.style.overflow
        document.body.style.overflow = 'hidden'
        const focusTimer = setTimeout(() => { if (closeRef.current && closeRef.current.focus) closeRef.current.focus() }, 0)
        return () => {
          clearTimeout(focusTimer)
          document.body.style.overflow = bodyOverflow
          if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus()
        }
      }, [open])
      if (!open) return null
      const onKeyDown = (event) => {
        if (!event) return
        if (event.key === 'Escape') {
          event.preventDefault?.()
          event.stopPropagation?.()
          onClose()
          return
        }
        if (event.key !== 'Tab') return
        const nodes = focusableIn(panelRef.current)
        if (nodes.length === 0) return
        const first = nodes[0]
        const last = nodes[nodes.length - 1]
        const active = document.activeElement
        if (event.shiftKey && (active === first || active === panelRef.current)) {
          event.preventDefault?.()
          last.focus()
        } else if (!event.shiftKey && active === last) {
          event.preventDefault?.()
          first.focus()
        }
      }
      const titleId = 'sa-progress-project-title'
      return h('div', {
        className: 'sa-modal',
        'data-sa-progress-project-dialog': detail ? detail.id : '1',
        onClick: (event) => { if (event && event.target === event.currentTarget) onClose() },
        onKeyDown,
      },
      h('div', {
        className: 'sa-modal-panel',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': titleId,
        tabIndex: -1,
        ref: panelRef,
      },
      h('div', { className: 'sa-modal-head' },
        h('div', { className: 'sa-modal-head-text' },
          h('span', { className: 'sa-modal-title', id: titleId }, detail ? (detail.other ? t('otherWorkspaces') : (detail.title || t('untitled'))) : t('progressMissing')),
          h('span', { className: 'sa-modal-subtitle' }, detail
            ? [t('progressItems', { count: detail.itemCount }), t('progressSessions', { count: detail.conversations }), relativeTime(detail.updatedAt, t, now)].join(' · ')
            : '')),
        h('button', {
          type: 'button',
          className: 'sa-icon-button sa-modal-close',
          'data-sa-progress-close': '1',
          ref: closeRef,
          title: t('close'),
          'aria-label': t('close'),
          onClick: () => onClose(),
        }, '\u00d7')),
      h('div', { className: 'sa-modal-body' },
        detail
          ? h('div', { className: 'sa-progress-detail-markdown sa-markdown', 'data-sa-progress-full': detail.id },
              markdown ? renderMarkdown(t, markdown) : renderText(t('progressNoSummary')))
          : h('div', { className: 'sa-progress-detail-text' }, t('progressMissing')))))
    }

    function HistoryRail({
      t, data, selectedId, now, onSelect, onNew, onRefresh, onClose, stats, onOpenProject = () => {},
      sections = [], onOpenExtensionItem = () => {},
      expanded = {}, onToggleSection = () => {}, pending = [], pendingExpandedId, onOpenPending,
      filterTags = [], onToggleTag = () => {}, onClearFilter = () => {},
    }) {
      const conversations = data ? data.conversations : []
      const activeFilter = normalizeTagList(filterTags, { limit: TAG_FILTER_LIMIT })
      const tagIndex = workerTagIndex(conversations)
      const allWorkers = conversations.filter((item) => item.kind === 'worker')
      const matchedWorkers = filterWorkers(allWorkers, activeFilter)
      const { groups, orphans } = groupConversations(conversations, activeFilter)
      const visibleCount = conversations.filter((item) => item.kind === 'super').length + matchedWorkers.length
      const noTagMatches = activeFilter.length > 0 && matchedWorkers.length === 0
      const pendingItems = unresolvedPending(pending)
      const conversationsOpen = expanded.conversations !== false
      const pendingOpen = expanded.pending !== false
      const progressOpen = expanded.progress === true
      const summary = React.useMemo(() => progressSummary(data, { itemLimit: Number.POSITIVE_INFINITY, now }), [data, now])
      return h('aside', { className: 'sa-rail' },
        h('div', { className: 'sa-rail-head' },
          h('div', { className: 'sa-rail-head-text', 'data-sa-rail-head': '1' },
            h('span', { className: 'sa-rail-title' }, t('title')),
            h(WorkerSummary, { t, stats, placement: 'rail', className: 'sa-rail-worker-summary' })),
          h('span', { style: { flex: 1 } }),
          h('button', { type: 'button', className: 'sa-icon-button', title: t('refresh'), onClick: onRefresh, 'aria-label': t('refresh') },
            h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round' },
              h('path', { d: 'M20 11a8 8 0 1 0-2.3 5.7' }), h('path', { d: 'M20 4v7h-7' }))),
          h('button', { type: 'button', className: 'sa-icon-button sa-rail-toggle', title: t('close'), onClick: onClose, 'aria-label': t('close') }, '×')),
        h('div', { className: 'sa-rail-sections' },
          h('section', {
            className: `sa-rail-section conversations${conversationsOpen ? '' : ' collapsed'}`,
            'data-rail-section': 'conversations',
          },
          h(RailSectionHead, {
            t, section: 'conversations', title: t('conversations'), count: visibleCount,
            expanded: conversationsOpen, onToggle: onToggleSection,
          }),
          conversationsOpen && h('div', { className: 'sa-rail-section-list' },
            h(TagFilterBar, {
              t,
              tags: tagIndex,
              active: activeFilter,
              onToggle: onToggleTag,
              onClear: onClearFilter,
              shown: matchedWorkers.length,
              total: allWorkers.length,
            }),
            noTagMatches && h('div', { className: 'sa-tag-filter-empty', 'data-sa-tag-empty': '1' },
              h('div', null, t('noWorkersWithTags')),
              h('button', { type: 'button', className: 'sa-button', onClick: onClearFilter }, t('tagFilterClear'))),
            conversations.length === 0 && h('div', { className: 'sa-rail-empty' }, t('emptyHistory')),
            groups.map((group) => h('div', { className: 'sa-group', key: group.parent.id },
              h(HistoryItem, { t, item: group.parent, selected: group.parent.id === selectedId, now, onSelect }),
              group.workers.map((worker) => h(HistoryItem, { key: worker.id, t, item: worker, selected: worker.id === selectedId, now, onSelect, nested: true })))),
            orphans.length > 0 && h('div', { className: 'sa-group' },
              h('div', { className: 'sa-group-head' }, t('otherWorkers')),
              orphans.map((worker) => h(HistoryItem, { key: worker.id, t, item: worker, selected: worker.id === selectedId, now, onSelect, nested: true }))),
            h('div', { style: { padding: '10px 8px 0' } },
              h('button', { type: 'button', className: 'sa-button', style: { width: '100%' }, onClick: onNew }, t('newConversation'))))),
          h('section', {
            className: `sa-rail-section pending${pendingOpen ? ' expanded' : ' collapsed'}`,
            'data-rail-section': 'pending',
          },
          h(RailSectionHead, {
            t, section: 'pending', title: t('pending'), count: pendingItems.length,
            expanded: pendingOpen, onToggle: onToggleSection,
          }),
          pendingOpen && h('div', { className: 'sa-rail-section-list' },
            pendingItems.length === 0 && h('div', { className: 'sa-rail-empty' }, t('pendingEmpty')),
            pendingItems.map((item) => h(PendingDecisionItem, {
              key: item.id,
              t,
              item,
              now,
              expanded: item.id === pendingExpandedId,
              onOpen: onOpenPending,
            })))),
          h('section', {
            className: `sa-rail-section progress${progressOpen ? ' expanded' : ' collapsed'}`,
            'data-rail-section': 'progress',
            'data-sa-build': 'two-level',
          },
          h(RailSectionHead, {
            t,
            section: 'progress',
            title: t('progressSummary'),
            note: t('progressWindow'),
            count: progressHeadline(t, summary, now, true),
            countTitle: progressHeadline(t, summary, now),
            expanded: progressOpen,
            onToggle: onToggleSection,
          }),
          progressOpen && h(ProgressSummaryBody, {
            t, summary, now, onOpenProject,
          })),
          sections.map((section) => {
            const key = extensionRailKey(section.id)
            const open = expanded[key] === true
            return h('section', {
              key,
              className: `sa-rail-section extensions${open ? ' expanded' : ' collapsed'}`,
              'data-rail-section': key,
            },
            h(RailSectionHead, {
              t,
              section: key,
              title: section.title,
              note: section.note,
              count: section.count,
              expanded: open,
              onToggle: onToggleSection,
            }),
            open && h(ExtensionSectionBody, { t, section, onOpenItem: onOpenExtensionItem }))
          })))
    }

    /** The new-conversation dialog. */
    function NewConversationDialog({ t, workspaces, currentWorkspaceId, onClose, onCreate }) {
      const [title, setTitle] = React.useState('')
      const [workspaceId, setWorkspaceId] = React.useState(
        workspaces.some((workspace) => workspace.id === currentWorkspaceId)
          ? currentWorkspaceId
          : (workspaces[0] && workspaces[0].id) || '__new__',
      )
      const [path, setPath] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const submit = async () => {
        setBusy(true)
        setError('')
        try {
          await onCreate({
            title: title.trim() || undefined,
            workspaceId: workspaceId !== '__new__' ? workspaceId : undefined,
            path: workspaceId === '__new__' && path.trim() ? path.trim() : undefined,
            newWorkspace: workspaceId === '__new__',
          })
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
          setBusy(false)
        }
      }
      return h('div', { className: 'sa-overlay', onMouseDown: (event) => { if (event.target === event.currentTarget) onClose() } },
        h('div', { className: 'sa-dialog', role: 'dialog', 'aria-modal': 'true' },
          h('h3', null, t('newConversationTitle')),
          h('div', { className: 'sa-field' },
            h('label', null, t('conversationTitle')),
            h('input', { value: title, autoFocus: true, placeholder: t('title'), onChange: (event) => setTitle(event.target.value) })),
          h('div', { className: 'sa-field' },
            h('label', null, t('workspace')),
            h('select', { value: workspaceId, onChange: (event) => setWorkspaceId(event.target.value) },
              workspaces.map((workspace) => h('option', { key: workspace.id, value: workspace.id }, `${workspace.title} — ${workspace.path}`)),
              h('option', { value: '__new__' }, t('newWorkspace')))),
          workspaceId === '__new__' && h('div', { className: 'sa-field' },
            h('label', null, t('workspacePath')),
            h('input', { value: path, placeholder: '~/Projects/…', onChange: (event) => setPath(event.target.value) })),
          error && h('div', { className: 'sa-error' }, error),
          h('div', { className: 'sa-dialog-actions' },
            h('button', { type: 'button', className: 'sa-button', onClick: onClose, disabled: busy }, t('cancel')),
            h('button', { type: 'button', className: 'sa-button primary', onClick: submit, disabled: busy }, busy ? t('loading') : t('create')))))
    }

    /** The whole panel. */
    /** Lazy SheetJS loader (vendored asset served by the md-editor host route). */
    let sheetLibPromise
    function loadSheetLib() {
      if (globalThis.XLSX) return Promise.resolve(globalThis.XLSX)
      if (sheetLibPromise !== undefined) return sheetLibPromise
      sheetLibPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script')
        script.src = '/api/md-editor/assets/xlsx.full.min.js'
        script.async = true
        script.onload = () => (globalThis.XLSX ? resolve(globalThis.XLSX) : reject(new Error('XLSX global unavailable')))
        script.onerror = () => reject(new Error('xlsx asset failed to load'))
        document.head.appendChild(script)
      }).catch((error) => { sheetLibPromise = undefined; throw error })
      return sheetLibPromise
    }

    /** Read-only spreadsheet view: sheet tabs plus the first rows/columns of the sheet. */
    function SheetView({ t, sheet, active, onSelect, onOpenSidebar, path }) {
      const current = sheet.sheets[active] || sheet.sheets[0]
      if (!current) return h('div', { className: 'sa-preview-note' }, t('loadFailed', { error: 'empty workbook' }))
      return h('div', { className: 'sa-preview-sheet' },
        h('div', { className: 'sa-sheet-tabs' },
          sheet.sheets.map((item, index) => h('button', {
            key: item.name, type: 'button', className: 'sa-sheet-tab',
            'data-active': index === active ? 'true' : 'false',
            onClick: () => onSelect(index),
          }, item.name))),
        h('div', { className: 'sa-sheet-scroll' },
          h('table', null,
            h('tbody', null, current.rows.map((row, rowIndex) => h('tr', { key: rowIndex },
              row.map((cell, columnIndex) => (rowIndex === 0
                ? h('th', { key: columnIndex, title: cell }, cell)
                : h('td', { key: columnIndex, title: cell }, cell)))))))),
        current.truncated && h('div', { className: 'sa-sheet-note' }, t('sheetTruncated')),
        h('div', { className: 'sa-sheet-note' },
          h('button', { type: 'button', className: 'sa-button', onClick: () => onOpenSidebar(path) }, t('openInSidebar'))))
    }

    function App({ ctx, t, stockChat, renderSlot, SessionProvider }) {
      const catalog = useCatalog()
      const usage = useUsage(ctx)
      const now = useNow()
      const rootRef = React.useRef(null)
      const [selectedId, setSelectedId] = React.useState(() => {
        try { return window.localStorage.getItem(SELECTED_KEY) || '' } catch { return '' }
      })
      const [railOpen, setRailOpen] = React.useState(() => {
        try { return window.localStorage.getItem(RAIL_VISIBLE_KEY) !== '0' } catch { return true }
      })
      const [railSections, setRailSections] = React.useState(() => ({
        conversations: readRailExpanded(window.localStorage, RAIL_SECTION_KEYS.conversations),
        pending: readRailExpanded(window.localStorage, RAIL_SECTION_KEYS.pending),
        // The item list starts collapsed so the rail keeps its height until
        // the reader asks for it.
        progress: readRailExpanded(window.localStorage, RAIL_SECTION_KEYS.progress, false),
      }))
      // The project whose full progress the dialog shows; null when closed.
      // Reading progress never changes the selected conversation.
      const [detailProjectId, setDetailProjectId] = React.useState(null)
      // The contributed item whose dialog is open; null when closed.
      const [detailItem, setDetailItem] = React.useState(null)
      const extensions = useExtensions(ctx)
      // A contributed section starts collapsed and adopts its stored state the
      // first time it appears; a module that stops contributing keeps its key
      // harmlessly in storage.
      React.useEffect(() => {
        const list = extensions.sections
        if (list.length === 0) return
        setRailSections((value) => {
          let next
          for (const section of list) {
            const key = extensionRailKey(section.id)
            if (value[key] !== undefined) continue
            next = next || { ...value }
            next[key] = readRailExpanded(window.localStorage, extensionStorageKey(key), false)
          }
          return next || value
        })
      }, [extensions.sections])
      const [expandedPendingId, setExpandedPendingId] = React.useState('')
      const [answeredPending, setAnsweredPending] = React.useState({})
      const [tagFilter, setTagFilter] = React.useState(() => readTagFilter(window.localStorage))
      const [newOpen, setNewOpen] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      // The file menu is the panel's own: the browser's native menu has no
      // "open with the default application" entry, so right-click on a file
      // link opens this instead.
      const [fileMenu, setFileMenu] = React.useState(undefined)
      // A failed launch or copy is reported here; silence would read as a
      // dead link.
      const [toast, setToast] = React.useState(undefined)
      const [preview, setPreview] = React.useState(undefined)
      const [previewFull, setPreviewFull] = React.useState(false)
      const [sheet, setSheet] = React.useState(undefined)
      const [sheetActive, setSheetActive] = React.useState(0)
      const [draft, setDraft] = React.useState('')
      const [savedText, setSavedText] = React.useState('')
      const [saveState, setSaveState] = React.useState({ kind: 'idle' })
      const draftRef = React.useRef('')
      const savedRef = React.useRef('')
      const versionRef = React.useRef(undefined)
      const saveTimerRef = React.useRef(0)
      const previewRef = React.useRef(undefined)
      const previewRenderRef = React.useRef(null)
      previewRef.current = preview
      draftRef.current = draft
      savedRef.current = savedText
      const data = catalog.data
      const conversations = data ? data.conversations : []
      const pending = data && Array.isArray(data.pending) ? data.pending : []
      const selected = conversations.find((item) => item.id === selectedId) || null
      const chat = useSessionChat(ctx, selected ? selected.sessionId : undefined)
      // Feed the sidebarRight fallback: this panel's conversation is the session
      // a link click should mount a surface for.
      const selectedSessionId = selected ? selected.sessionId : undefined
      React.useEffect(() => {
        activeSessionId = selectedSessionId
        return () => { if (activeSessionId === selectedSessionId) activeSessionId = undefined }
      }, [selectedSessionId])
      // Record every conversation's workspace so a file mention can be routed
      // to the session whose workspace actually owns that absolute path.
      React.useEffect(() => {
        knownWorkspaces = conversations
          .filter((item) => item && typeof item.workspacePath === 'string' && item.workspacePath.length > 0 && item.sessionId)
          .map((item) => ({ sessionId: item.sessionId, workspacePath: item.workspacePath.replace(/\/+$/, '') }))
      }, [conversations])
      // ---- in-panel preview -------------------------------------------------
      // The built-in right Sidebar only renders beside the default conversation
      // view (with a global panel owning the main column its column is width 0
      // and its session views are display:none), so links clicked here open a
      // panel-local preview instead of switching the main column away.
      const closePreview = () => { setPreview(undefined); setPreviewFull(false) }
      React.useEffect(() => {
        if (!previewFull) return undefined
        const onKey = (event) => { if (event.key === 'Escape') setPreviewFull(false) }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [previewFull])
      const showFilePreview = (path) => {
        const owner = ownerWorkspaceOfPath(path)
        const sessionId = owner ? owner.sessionId : (activeSessionId || (selected ? selected.sessionId : undefined))
        if (/\.(xlsx|xls|csv)$/i.test(path)) {
          void loadSheet(path, sessionId)
          return
        }
        if (!/\.(md|markdown)$/i.test(path)) {
          // Only Markdown has an in-panel renderer; other types keep the
          // built-in sidebar previewer (which needs the conversation view).
          setPreview({ kind: 'file', path, status: 'unsupported' })
          return
        }
        setPreview({ kind: 'file', path, status: 'loading' })
        if (!sessionId) { setPreview({ kind: 'file', path, status: 'error', error: 'no session' }); return }
        fetch('/api/md-editor/load', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, path }),
        }).then(async (response) => {
          const body = await response.json().catch(() => undefined)
          if (!response.ok) throw new Error((body && (body.error || body.code)) || ('HTTP ' + response.status))
          versionRef.current = body.version
          savedRef.current = body.content
          setSavedText(body.content)
          setDraft(body.content)
          setSaveState({ kind: 'idle' })
          setPreview({ kind: 'file', path, status: 'ready', content: body.content })
        }).catch((error) => {
          setPreview({ kind: 'file', path, status: 'error', error: String(error && error.message ? error.message : error) })
        })
      }
      const escapePreview = (text) => String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      const markdownHtmlOf = (path, content) => {
        const renderer = markdownRendererOf(typeof require === 'function' ? require : undefined)
        if (!renderer) {
          console.warn('[dsh-super-agent] md-editor renderer unavailable; falling back to plain text')
          return escapePreview(content)
        }
        try {
          return renderer.renderMarkdown(String(content || ''), {
            resolveImage: (src) => (/^(?:https?:|data:|blob:|dsh-resource:)/i.test(src)
              ? src
              : '/api/file?path=' + encodeURIComponent(absoluteImagePath(path, src))),
          }).html
        } catch (error) {
          console.warn('[dsh-super-agent] markdown render failed', error)
          return escapePreview(content)
        }
      }
      const saveStateLabel = (state) => {
        if (state.kind === 'saving') return t('saveSaving')
        if (state.kind === 'saved') return t('saveSaved')
        if (state.kind === 'conflict') return t('saveConflict')
        if (state.kind === 'error') return t('saveFailed', { error: state.message })
        return t('saveIdle')
      }
      const saveDraft = React.useCallback(async (content, options = {}) => {
        const current = previewRef.current
        if (!current || current.kind !== 'file') return
        const owner = ownerWorkspaceOfPath(current.path)
        const sessionId = owner ? owner.sessionId : activeSessionId
        if (!sessionId) { setSaveState({ kind: 'error', message: 'no session' }); return }
        setSaveState({ kind: 'saving' })
        try {
          const response = await fetch('/api/md-editor/save', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              sessionId,
              path: current.path,
              content,
              baseVersion: options.force ? undefined : versionRef.current,
            }),
          })
          const body = await response.json().catch(() => undefined)
          if (!response.ok) {
            const error = new Error((body && (body.error || body.code)) || ('HTTP ' + response.status))
            error.code = body && body.code
            throw error
          }
          versionRef.current = body.version
          savedRef.current = content
          setSavedText(content)
          setSaveState({ kind: 'saved', at: body.savedAt || Date.now() })
        } catch (error) {
          if (error && error.code === 'stale') setSaveState({ kind: 'conflict' })
          else setSaveState({ kind: 'error', message: String(error && error.message ? error.message : error) })
        }
      }, [])
      React.useEffect(() => {
        if (!preview || preview.kind !== 'file' || preview.status !== 'ready') return undefined
        if (draft === savedText) return undefined
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
        saveTimerRef.current = setTimeout(() => {
          saveTimerRef.current = 0
          if (draftRef.current !== savedRef.current) void saveDraft(draftRef.current)
        }, 800)
        return () => {
          if (saveTimerRef.current) { clearTimeout(saveTimerRef.current); saveTimerRef.current = 0 }
        }
      }, [draft, savedText, preview && preview.path, preview && preview.status, saveDraft])
      React.useEffect(() => {
        if (!preview || preview.kind !== 'file' || preview.status !== 'ready') return undefined
        if (!/\.(md|markdown)$/i.test(preview.path)) return undefined
        const timer = setTimeout(() => {
          const node = previewRenderRef.current
          const renderer = markdownRendererOf(typeof require === 'function' ? require : undefined)
          if (node && renderer && typeof renderer.renderMermaid === 'function') {
            void renderer.renderMermaid(node)
          }
        }, 350)
        return () => clearTimeout(timer)
      }, [draft, preview && preview.path, preview && preview.status, previewFull])
      const loadSheet = async (path, sessionId) => {
        setSheet(undefined)
        setPreview({ kind: 'file', path, status: 'sheet-loading' })
        if (!sessionId) { setPreview({ kind: 'file', path, status: 'sheet-error', error: 'no session' }); return }
        try {
          const query = `sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(path)}`
          const response = await fetch('/api/md-editor/read-bytes?' + query, { credentials: 'same-origin' })
          if (!response.ok) {
            const body = await response.json().catch(() => undefined)
            throw new Error((body && (body.error || body.code)) || ('HTTP ' + response.status))
          }
          const bytes = new Uint8Array(await response.arrayBuffer())
          // Parsing happens on the main thread; a very large workbook would
          // freeze the panel, so send those to the dedicated sidebar previewer.
          if (bytes.byteLength > 20 * 1024 * 1024) {
            throw new Error(t('sheetTooLarge'))
          }
          const XLSX = await loadSheetLib()
          const workbook = XLSX.read(bytes, { type: 'array' })
          const sheets = workbook.SheetNames.map((name) => {
            const worksheet = workbook.Sheets[name]
            const reference = (worksheet && worksheet['!ref']) || 'A1'
            const range = XLSX.utils.decode_range(reference)
            const maxRows = Math.min(range.e.r - range.s.r + 1, 200)
            const maxCols = Math.min(range.e.c - range.s.c + 1, 30)
            const rows = []
            for (let rowIndex = 0; rowIndex < maxRows; rowIndex += 1) {
              const row = []
              for (let columnIndex = 0; columnIndex < maxCols; columnIndex += 1) {
                const address = XLSX.utils.encode_cell({ r: range.s.r + rowIndex, c: range.s.c + columnIndex })
                const cell = worksheet[address]
                row.push(cell === undefined
                  ? ''
                  : (cell.w !== undefined ? String(cell.w) : (cell.v === undefined || cell.v === null ? '' : String(cell.v))))
              }
              rows.push(row)
            }
            return {
              name,
              rows,
              truncated: (range.e.r - range.s.r + 1) > maxRows || (range.e.c - range.s.c + 1) > maxCols,
            }
          })
          setSheet({ sheets })
          setSheetActive(0)
          setPreview({ kind: 'file', path, status: 'sheet-ready' })
        } catch (error) {
          setPreview({ kind: 'file', path, status: 'sheet-error', error: String(error && error.message ? error.message : error) })
        }
      }
      const showUrlPreview = (href) => setPreview({ kind: 'url', href })
      const openInSidebar = (path) => {
        const owner = ownerWorkspaceOfPath(path)
        const sessionId = owner ? owner.sessionId : activeSessionId
        if (!sessionId) return
        try { ctx.sidebarRight.openResource(fileAddressForPath(sessionId, path)) }
        catch (error) { console.error('[dsh-super-agent] open in sidebar failed', error) }
      }
      const showToast = (text, tone) => setToast({ text: String(text || ''), tone: tone || 'info', at: Date.now() })
      React.useEffect(() => {
        if (!toast) return undefined
        const timer = setTimeout(() => setToast(undefined), TOAST_MS)
        return () => clearTimeout(timer)
      }, [toast && toast.at])
      // One click on a file link asks the Host to launch that file with the
      // desktop's own application; the panel never opens anything itself.
      const openPathOnHost = React.useCallback(async (path, action) => {
        let resolved
        try {
          const outcome = await requestHostOpen(path, action)
          resolved = outcome.ok === true ? outcome : await stockOpenPath(ctx, path, action, outcome)
        } catch (error) {
          // A launch never fails silently: an unexpected error becomes the same
          // visible notice as a refused one.
          resolved = { ok: false, code: 'unexpected', error: error && error.message ? error.message : String(error) }
        }
        if (resolved.ok !== true) showToast(t('fileOpenFailed', { error: openFailureText(t, resolved) }), 'error')
        return resolved
      }, [t, ctx])
      const copyPathText = async (path) => {
        try {
          const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
          if (!clipboard || typeof clipboard.writeText !== 'function') throw new Error(t('copyPathUnavailable'))
          await clipboard.writeText(path)
          showToast(t('copyPathDone'), 'info')
        } catch (error) {
          showToast(t('copyPathFailed', { error: error && error.message ? error.message : String(error) }), 'error')
        }
      }
      const pickFileMenu = (id) => {
        const menu = fileMenu
        setFileMenu(undefined)
        if (!menu) return
        if (id === 'open') { void openPathOnHost(menu.path, 'open'); return }
        if (id === 'reveal') { void openPathOnHost(menu.path, 'reveal'); return }
        if (id === 'copy') { void copyPathText(menu.path); return }
        if (id === 'preview') showFilePreview(menu.path)
      }
      // The delegated listeners are installed once; this ref carries the
      // newest handlers so they never close over a stale render.
      const fileActionsRef = React.useRef({})
      fileActionsRef.current = {
        open: (path) => { void openPathOnHost(path, 'open') },
        menu: (path, x, y) => setFileMenu({ path, x, y }),
      }
      React.useEffect(() => {
        const node = rootRef.current
        if (!node) return undefined
        const onClick = (event) => {
          const target = event.target
          if (!target || typeof target.closest !== 'function') return
          if (handleFileLinkEvent(target, event, fileActionsRef.current, 'click')) return
          const anchor = target.closest('a[href^="http"]')
          if (anchor) {
            const href = anchor.getAttribute('href') || ''
            if (href) {
              event.preventDefault()
              event.stopPropagation()
              showUrlPreview(href)
            }
          }
        }
        const onContextMenu = (event) => {
          const target = event.target
          if (!target || typeof target.closest !== 'function') return
          handleFileLinkEvent(target, event, fileActionsRef.current, 'contextmenu')
        }
        node.addEventListener('click', onClick, true)
        node.addEventListener('contextmenu', onContextMenu, true)
        return () => {
          node.removeEventListener('click', onClick, true)
          node.removeEventListener('contextmenu', onContextMenu, true)
        }
      }, [])
      const statusLabel = statusOf(selected ? selected.status : 'idle')
      const selectedWorkers = selected && selected.kind === 'super'
        ? conversations.filter((item) => item.kind === 'worker' && item.parentId === selected.id)
        : []
      const stats = selected && selected.kind === 'super' ? workerStats(selectedWorkers) : undefined
      const railOwner = selected
        ? (selected.kind === 'super' ? selected : conversations.find((item) => item.id === selected.parentId))
        : conversations.find((item) => item.kind === 'super' && item.id === (data && data.activeConversationId))
      const railStats = railOwner && railOwner.kind === 'super'
        ? workerStats(conversations.filter((item) => item.kind === 'worker' && item.parentId === railOwner.id))
        : undefined
      const workerTagsSignature = React.useMemo(() => conversations
        .filter((item) => item && item.kind === 'worker')
        .map((item) => `${item.id}:${normalizeTagList(item.tags).join(',')}`)
        .join('|'), [conversations])
      const chatEntries = chat.binding ? chat.binding.eventSource.getSnapshot().entries : []
      const turnTags = React.useMemo(
        () => turnTagMap(chatEntries, conversations.filter((item) => item && item.kind === 'worker')),
        [chat.revision, chat.status, selectedId, workerTagsSignature],
      )
      const surface = selectConversationSurface({
        flag: stockChat,
        status: chat.status,
        kind: selected ? selected.kind : undefined,
        sessionId: selected ? selected.sessionId : undefined,
        chatSessionId: chat.sessionId,
        reference: chat.reference,
        SessionProvider,
        renderSlot,
      })
      const activity = workerActivity(conversations, selected ? selected.id : undefined)

      React.useEffect(() => {
        if (conversations.length === 0) return
        if (selectedId && conversations.some((item) => item.id === selectedId)) return
        const fallback = (data && data.activeConversationId) || (conversations.find((item) => item.kind === 'super') || conversations[0]).id
        setSelectedId(fallback)
        try { window.localStorage.setItem(SELECTED_KEY, fallback) } catch { /* ignore */ }
      }, [conversations, selectedId, data])

      const select = (item) => {
        setSelectedId(item.id)
        try { window.localStorage.setItem(SELECTED_KEY, item.id) } catch { /* ignore */ }
        setNotice('')
      }
      const toggleRail = () => {
        setRailOpen((value) => {
          try { window.localStorage.setItem(RAIL_VISIBLE_KEY, value ? '0' : '1') } catch { /* ignore */ }
          return !value
        })
      }
      const toggleRailSection = (section) => {
        const known = section === 'conversations' || section === 'pending' || section === 'progress'
          || (typeof section === 'string' && section.startsWith(EXTENSION_PREFIX))
        if (!known) return
        setRailSections((value) => {
          const next = { ...value, [section]: !value[section] }
          writeRailExpanded(window.localStorage, RAIL_SECTION_KEYS[section] || extensionStorageKey(section), next[section])
          return next
        })
      }
      const openPending = (item) => {
        if (!item) return
        const owner = conversations.find((conversation) => conversation.id === item.conversation_id)
        if (owner) select(owner)
        setExpandedPendingId(item.id)
      }
      const answerPending = async (item, answer) => {
        const response = await api(`/pending/${encodeURIComponent(item.id)}/resolve`, {
          method: 'POST',
          body: { answer },
        })
        const resolved = response.item || { ...item, answer, resolved_at: Date.now() }
        setAnsweredPending((value) => ({ ...value, [item.id]: { item: resolved, answer } }))
        await catalog.reload()
        // Show the answered state briefly, then collapse the inline card even
        // if the user never touches the X. Only clear this item if the user has
        // not opened another pending card in the meantime.
        setTimeout(() => {
          setExpandedPendingId((current) => answeredCardAfterDismiss(current, item.id))
        }, PENDING_ANSWER_DISMISS_MS)
        return resolved
      }
      const dismissPending = () => setExpandedPendingId('')
      const toggleTagFilter = (tag) => {
        const normalized = normalizeTagList([tag], { limit: 1 })[0]
        if (!normalized) return
        setTagFilter((current) => {
          const key = normalized.toLocaleLowerCase()
          const exists = current.some((value) => value.toLocaleLowerCase() === key)
          const next = normalizeTagList(exists ? current.filter((value) => value.toLocaleLowerCase() !== key) : [...current, normalized], { limit: TAG_FILTER_LIMIT })
          writeTagFilter(window.localStorage, next)
          return next
        })
      }
      const clearTagFilter = () => {
        setTagFilter([])
        writeTagFilter(window.localStorage, [])
      }
      const saveWorkerTags = async (worker, tags) => {
        try {
          await api(`/workers/${encodeURIComponent(worker.id)}/tags`, { method: 'POST', body: { tags } })
          await catalog.reload()
        } catch (failure) {
          setNotice(`${t('tagSaveFailed')}: ${failure instanceof Error ? failure.message : String(failure)}`)
          throw failure
        }
      }
      const openInDsh = async (id) => {
        try {
          const list = ctx.sessions.list.getSnapshot()
          if (list.phase !== 'ready' || !list.byId[id]) await ctx.sessions.refresh()
          const next = ctx.sessions.list.getSnapshot()
          if (next.phase === 'ready' && next.byId[id]) ctx.uiWorkspace.openSession(id)
          else setNotice(t('openFailed'))
        } catch {
          setNotice(t('openFailed'))
        }
      }
      const create = async (input) => {
        const response = await api('/conversations', { method: 'POST', body: input })
        const conversation = response.conversation
        await catalog.reload()
        if (conversation) select(conversation)
        setNewOpen(false)
      }
      const send = async (text) => {
        if (!chat.binding) throw new Error(t('loadFailed'))
        const result = await chat.binding.session.prompt([{ type: 'text', text }], 'queue')
        if (result && result.ok === false) throw new Error(result.error && result.error.message ? result.error.message : t('sendFailed'))
      }
      const emptyNew = () => setNewOpen(true)
      const backToSuper = () => {
        const parent = selected && conversations.find((item) => item.id === selected.parentId)
          || conversations.find((item) => item.kind === 'super')
        if (parent) select(parent)
      }
      const openFull = () => { if (selected) openInDsh(selected.sessionId) }
      const customCenter = h(React.Fragment, null,
        h(Transcript, { t, chat, conversation: selected, onEmptyNew: emptyNew }),
        selected && selected.kind === 'super' && h(Composer, { t, chat, disabled: !chat.binding, placeholder: t('placeholder'), onSend: send }),
        selected && selected.kind === 'worker' && h('div', { className: 'sa-composer' },
          h('div', { className: 'sa-worker-banner' },
            h('p', null, t('workerBanner')),
            h('button', { type: 'button', className: 'sa-button', onClick: openFull }, t('openFull')),
            h('button', { type: 'button', className: 'sa-button', onClick: backToSuper }, t('backToSuper')))))
      const center = surface === SURFACE_STOCK
        ? h(StockSurfaceBoundary, { key: `stock:${selected.sessionId}`, fallback: customCenter },
          h('div', { className: 'sa-stock' },
            h(ProgressStrip, { t, activity }),
            h(SessionProvider, { session: chat.reference },
              h('div', { className: 'sa-stock-surface' }, renderSlot('superagent.conversation', { sessionId: selected.sessionId, fallback: customCenter }, { fallback: customCenter })))))
        : customCenter

      const pendingCardItem = expandedPendingId
        ? (pending.find((item) => item.id === expandedPendingId) || (answeredPending[expandedPendingId] && answeredPending[expandedPendingId].item))
        : undefined
      const pendingCardAnswer = expandedPendingId && answeredPending[expandedPendingId]
        ? answeredPending[expandedPendingId].answer
        : ''
      const pendingCard = pendingCardItem && selected && pendingCardItem.conversation_id === selected.id
        ? h(PendingQuestionCard, {
          t,
          item: pendingCardItem,
          answer: pendingCardAnswer,
          onAnswer: answerPending,
          onDismiss: dismissPending,
        })
        : null

      return h('div', { className: 'sa-root', ref: rootRef, 'data-sa-markdown': MarkdownText ? '1' : '0' },
        h('style', null, CSS),
        toast && h('div', {
          className: 'sa-toast', 'data-tone': toast.tone, role: 'status', 'aria-live': 'polite',
        }, toast.text),
        fileMenu && h(FileMenu, {
          t,
          menu: fileMenu,
          onClose: () => setFileMenu(undefined),
          onPick: pickFileMenu,
        }),
        h(Header, {
          t,
          conversation: selected,
          statusLabel,
          usage,
          now,
          stats,
          railOpen,
          onNew: () => setNewOpen(true),
          onToggleRail: toggleRail,
          onOpenInDsh: () => { if (selected) openInDsh(selected.sessionId) },
          onBack: backToSuper,
        }),
        selected && selected.kind === 'worker' && h(WorkerTagsBar, {
          t,
          worker: selected,
          onSave: (tags) => saveWorkerTags(selected, tags),
        }),
        notice && h('div', { className: 'sa-error', style: { padding: '8px 18px 0' } }, notice),
        h('div', { className: 'sa-body' },
          h('main', { className: 'sa-main' },
            pendingCard && h('div', { className: 'sa-pending-inline' }, pendingCard),
            surface === SURFACE_STOCK && h(TurnTagLegend, { t, tags: tagFilter, onClear: clearTagFilter }),
            catalog.status === 'loading' && !data
              ? h('div', { className: 'sa-empty' }, h('p', null, t('loading')))
              : catalog.status === 'error' && !data
                ? h('div', { className: 'sa-empty' }, h('h2', null, t('loadFailed')), h('p', { className: 'sa-error' }, String(catalog.error && catalog.error.message || '')),
                  h('button', { type: 'button', className: 'sa-button primary', onClick: () => { catalog.bootstrap().catch(() => {}) } }, t('retry')))
                : center,
            h(TurnTagRail, { rootRef, turnTags, t })),
          preview && h('section', { className: 'sa-preview', 'data-fullscreen': previewFull ? 'true' : 'false' },
            h('div', { className: 'sa-preview-head' },
              h('span', { className: 'sa-preview-title', title: preview.kind === 'file' ? preview.path : preview.href },
                basename(preview.kind === 'file' ? preview.path : preview.href)),
              preview.kind === 'file' && h('button', {
                type: 'button', className: 'sa-icon-button', title: t('openFile'),
                'data-sa-open-preview': preview.path,
                onClick: () => { void openPathOnHost(preview.path, 'open') },
              }, '\u2197'),
              h('button', {
                type: 'button', className: 'sa-icon-button', title: previewFull ? t('previewRestore') : t('previewFullscreen'),
                onClick: () => setPreviewFull((value) => !value),
              }, previewFull ? '\u2715' : '\u26f6'),
              h('button', { type: 'button', className: 'sa-icon-button', title: t('close'), onClick: closePreview }, '\u00d7')),
            h('div', { className: 'sa-preview-body' },
              preview.kind === 'url'
                ? h('iframe', { src: preview.href, title: preview.href })
                : preview.status === 'loading'
                  ? h('div', { className: 'sa-preview-note' }, t('loading'))
                  : preview.status === 'error'
                    ? h('div', { className: 'sa-preview-note' }, t('previewLoadFailed', { error: preview.error }))
                    : preview.status === 'sheet-loading'
                      ? h('div', { className: 'sa-preview-note' }, t('loading'))
                      : preview.status === 'sheet-error'
                        ? h('div', { className: 'sa-preview-note' },
                            t('previewLoadFailed', { error: preview.error }),
                            h('div', { style: { marginTop: '8px' } },
                              h('button', { type: 'button', className: 'sa-button', onClick: () => openInSidebar(preview.path) }, t('openInSidebar'))))
                        : preview.status === 'sheet-ready' && sheet
                          ? h(SheetView, { t, sheet, active: sheetActive, onSelect: setSheetActive, onOpenSidebar: openInSidebar, path: preview.path })
                          : preview.status === 'unsupported'
                      ? h('div', { className: 'sa-preview-note' },
                          h('strong', null, basename(preview.path)),
                          h('div', { style: { margin: '6px 0 10px' } }, t('previewUnsupported')),
                          h('button', { type: 'button', className: 'sa-button', onClick: () => openInSidebar(preview.path) }, t('openInSidebar')))
                    : /\.(md|markdown)$/i.test(preview.path)
                      ? h('div', { className: 'sa-preview-editor', style: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 } },
                          h('div', { className: 'sa-preview-toolbar' },
                            h('span', {
                              className: 'sa-save-state',
                              'data-kind': saveState.kind,
                              title: saveState.kind === 'error' ? saveState.message : undefined,
                            }, saveStateLabel(saveState)),
                            saveState.kind === 'conflict' && h('button', {
                              type: 'button', className: 'sa-button', onClick: () => { void saveDraft(draft, { force: true }) },
                            }, t('overwriteSave'))),
                          h('div', { className: 'sa-preview-split' },
                            h('textarea', {
                              className: 'sa-preview-source', value: draft, spellCheck: false,
                              onChange: (event) => setDraft(event.target.value),
                            }),
                            h('div', { className: 'sa-preview-render', ref: previewRenderRef, dangerouslySetInnerHTML: { __html: markdownHtmlOf(preview.path, draft) } })))
                      : h('div', { className: 'sa-preview-md', dangerouslySetInnerHTML: { __html: escapePreview(markdownHtmlOf(preview.path, preview.content)) } }))),
          railOpen && h(HistoryRail, {
            t,
            data,
            selectedId,
            now,
            stats: railStats,
            pending,
            filterTags: tagFilter,
            onToggleTag: toggleTagFilter,
            onClearFilter: clearTagFilter,
            pendingExpandedId: expandedPendingId,
            onOpenPending: openPending,
            expanded: railSections,
            onToggleSection: toggleRailSection,
            onSelect: select,
            onNew: () => setNewOpen(true),
            onRefresh: () => { catalog.reload().catch(() => {}) },
            onClose: toggleRail,
            onOpenProject: (project) => setDetailProjectId(project.id),
            sections: extensions.sections,
            onOpenExtensionItem: (section, item) => setDetailItem({ section, item }),
          })),

        !railOpen && h('button', {
          type: 'button', className: 'sa-rail-restore', title: t('showHistory'),
          onClick: () => { setRailOpen(true); try { window.localStorage.setItem(RAIL_VISIBLE_KEY, '1') } catch { /* ignore */ } },
        }, t('showHistoryShort')),
        h(ExtensionItemDialog, {
          t,
          section: detailItem && detailItem.section,
          item: detailItem && detailItem.item,
          open: detailItem !== null,
          onClose: () => setDetailItem(null),
        }),
        h(ProgressProjectDialog, {
          t,
          data,
          projectId: detailProjectId || '',
          open: detailProjectId !== null,
          now,
          onClose: () => setDetailProjectId(null),
        }),
        newOpen && h(NewConversationDialog, {
          t,
          workspaces: data ? data.workspaces : [],
          currentWorkspaceId: selected ? selected.workspaceId : undefined,
          onClose: () => setNewOpen(false),
          onCreate: create,
        }))
    }

    return {
      // `remote.session` opens the stock native opener: a Host that predates
      // this panel's own route still opens the file instead of reporting a
      // missing endpoint.
      inject: ['slots', 'locale', 'sessions', 'uiWorkspace', 'sidebarRight', 'remote', 'remote.session'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en }), 'dsh-super-agent: locale')
        const translate = ctx.locale.bind(NS)
        const t = (key, values) => {
          const text = translate(key)
          if (!values) return text
          return String(text).replace(/\{(\w+)\}/g, (_, name) => values[name] === undefined ? '' : String(values[name]))
        }
        // ---- sidebarRight surface fallback ----
        // This panel owns the main column (layout.panelInfo.activePanelId ===
        // 'superagent'), and dsh-client-ui-sidebar-right only mounts a session
        // surface while the default conversation view owns the column
        // (activePanelId === null). File links (openResource) and web links
        // (openTab('browser')) therefore throw 'sidebarRight: no session
        // surface is mounted' and nothing opens. Catch exactly that case,
        // switch the default conversation view to the panel's session (which
        // mounts its surface), then retry the same call. Every other error
        // passes through untouched.
        const __sb = ctx.sidebarRight
        if (__sb && typeof __sb === 'object') {
          const __sessionOfAddress = (address) => {
            const match = /^dsh-resource:\/\/file\/session\/([^/]+)(?:\/|$)/.exec(String(address || ''))
            if (!match) return undefined
            try { return decodeURIComponent(match[1]) } catch { return match[1] }
          }
          // Route an absolute file address to the session whose workspace owns
          // the path. The address's own session is the viewing conversation in
          // this panel (often the Super Agent session), while a worker-produced
          // file lives under that worker's workspace — the previewer would
          // refuse it as `outside-workspace`.
          const __ownerSessionOfPath = (absolutePath) => {
            const path = String(absolutePath || '').replace(/\/+$/, '')
            if (!path.startsWith('/')) return undefined
            let best
            for (const entry of knownWorkspaces) {
              if (path === entry.workspacePath || path.startsWith(entry.workspacePath + '/')) {
                if (best === undefined || entry.workspacePath.length > best.workspacePath.length) best = entry
              }
            }
            return best
          }
          const __rewriteAddress = (address) => {
            const value = String(address || '')
            const match = /^dsh-resource:\/\/file\/session\/([^/]+)\/(.*)$/.exec(value)
            if (match === null) return value
            let currentSession
            let rawPath
            try { currentSession = decodeURIComponent(match[1]) } catch { currentSession = match[1] }
            try { rawPath = match[2].split('/').map((segment) => decodeURIComponent(segment)).join('/') } catch { rawPath = match[2] }
            const owner = __ownerSessionOfPath(rawPath)
            if (owner === undefined || owner.sessionId === currentSession) return value
            const encodedId = encodeURIComponent(owner.sessionId).replace(/%3A/gi, ':')
            const encodedPath = rawPath.split('/').map((segment) => encodeURIComponent(segment).replace(/%3A/gi, ':')).join('/')
            return `dsh-resource://file/session/${encodedId}/${encodedPath}`
          }
          const __fallbackSession = (address) => __sessionOfAddress(address)
            ?? activeSessionId
            ?? ctx.sessions.list.getSnapshot().current
          const __mountThen = (sessionId, retry) => {
            let attempts = 0
            const attempt = () => {
              attempts += 1
              try {
                const list = ctx.sessions.list.getSnapshot()
                if (list.phase === 'ready' && list.byId[sessionId]) ctx.uiWorkspace.openSession(sessionId)
                else if (typeof ctx.sessions.refresh === 'function') void ctx.sessions.refresh()
              } catch (openError) {
                console.error('[dsh-super-agent] session view switch failed', openError, { sessionId })
              }
              try { retry() }
              catch (retryError) {
                const msg = retryError instanceof Error ? retryError.message : String(retryError)
                if (/no session surface is mounted/.test(msg) && attempts < 8) setTimeout(attempt, 200)
                else console.error('[dsh-super-agent] sidebar open fallback exhausted', retryError, { sessionId })
              }
            }
            setTimeout(attempt, 0)
          }
          const __wrapSidebarCall = (name) => {
            const original = __sb[name]
            if (typeof original !== 'function') return
            const bound = original.bind(__sb)
            __sb[name] = (...args) => {
              const rawAddress = typeof args[0] === 'string' ? args[0] : undefined
              const address = rawAddress === undefined ? rawAddress : __rewriteAddress(rawAddress)
              if (address !== rawAddress) args[0] = address
              try {
                return bound(...args)
              } catch (error) {
                const msg = error instanceof Error ? error.message : String(error)
                if (!/no session surface is mounted/.test(msg)) throw error
                const sessionId = __fallbackSession(address)
                console.warn(`[dsh-super-agent] sidebarRight.${name} has no session surface; opening via the session view`, { sessionId, address })
                if (sessionId === undefined) throw error
                __mountThen(sessionId, () => bound(...args))
                return undefined
              }
            }
          }
          __wrapSidebarCall('openResource')
          __wrapSidebarCall('openTab')
        }
        let stockChat = readStockChatFlag()
        ctx.slots.inject('main', () => ctx.slots.register(
          {
            name: 'main',
            key: PANEL_ID,
            locale: NS,
            children: { 'superagent.conversation': { kind: 'single', scope: 'session' } },
          },
          (props) => h(App, { ...props, ctx, t, stockChat }),
        ))
        try {
          ctx.slots.inject('superagent.conversation', () => ctx.slots.register(
            { name: 'superagent.conversation' },
            EmbeddedConversation,
          ))
        } catch (error) {
          stockChat = false
          console.warn('dsh-super-agent: could not register the embedded conversation slot', error)
        }
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
          { name: 'sidebar.panellist', id: PANEL_ID, order: -10, label: () => t('title'), locale: NS },
          Icon,
        ))
      },
      __internals: {
        textOfMessage,
        parseToolArgs,
        toolDetail,
        transcriptRows,
        basename,
        relativeTime,
        groupConversations,
        statusOf,
        renderText,
        renderMarkdown,
        isFilePathToken,
        resourcePathOf,
        filePathOfTarget,
        handleFileLinkEvent,
        requestHostOpen,
        stockOpenPath,
        openFailureText,
        hostPlatform,
        FileMenu,
        markdownLabels,
        hasMarkdownRenderer: MarkdownText !== undefined,
        resolveStockChatFlag,
        selectConversationSurface,
        workerActivity,
        normalizeTagList,
        stableHash,
        tagHue,
        tagStyle,
        isWorkerRunning,
        workerStats,
        workerTagIndex,
        filterWorkers,
        readTagFilter,
        writeTagFilter,
        turnWorkerIds,
        turnTagMap,
        turnFromLabel,
        markerPresentation,
        decorateTurnMarks,
        clipText,
        unresolvedPending,
        answeredCardAfterDismiss,
        readRailExpanded,
        writeRailExpanded,
        redactSecrets,
        summaryText,
        conversationSummary,
        progressSummary,
        progressHeadline,
        ProgressSummaryBody,
        CSS_TEXT: CSS,
        ProgressProjectDialog,
        ExtensionSectionBody,
        ExtensionItemDialog,
        useExtensions,
        activeLocale,
        extensionRailKey,
        extensionStorageKey,
        EXTENSION_PREFIX,
        progressProjectDetail,
        progressProjectSummaryLine,
        progressProjectMarkdown,
        progressMergeLabel,
        titleTokensOf,
        titleIdentifiersOf,
        clusterConversations,
        itemKeyOf,
        conversationMarkdown,
        latestReport,
        formatTokens,
        formatWallet,
        formatMoney,
        platformRows,
        platformTotal,
        balanceText,
        totalUsageTokens,
        usageKeyRows,
        usageBreakdown,
        usageRequestPath,
        UsageWidget,
        WorkerSummary,
        Header,
        WorkerTagsBar,
        TagFilterBar,
        TurnTagLegend,
        TurnTagRail,
        HistoryRail,
        HistoryItem,
        PendingDecisionItem,
        PendingQuestionCard,
        EmbeddedConversation,
        RAIL_VISIBLE_KEY,
        RAIL_SECTION_KEYS,
        PROGRESS_SUMMARY_CHARS,
        PROGRESS_ITEMS_PER_PROJECT,
        TAG_FILTER_KEY,
        TAG_HUES,
        MAX_WORKER_TAGS,
        MAX_TAG_CHARS,
        TAG_FILTER_LIMIT,
        PENDING_ANSWER_DISMISS_MS,
        SURFACE_STOCK,
        SURFACE_CUSTOM,
        STOCK_CHAT_KEY,
        DICT,
      },
    }
  },
})
