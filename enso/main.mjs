// BCE credentials stay in the user's Enso MCP entry. This plugin only sees tool text.
//
// Abort limitation (Enso 0.2.13): `enso.mcp.call(server, tool, args)` takes no
// AbortSignal. An in-flight call is cancelled only when the host aborts the
// invocation — the renderer method timing out, an explicit cancel, or Enso's
// own 120s MCP timer (`plugin-mcp-cancel`). The manifest caps this method at
// 90s, and index plus rewrite share that budget. The plugin stops waiting
// HOST_LEAD_MS early and returns `index_timeout` or `timeout`, so the UI can
// show that message before Enso cancels the call and surfaces a generic
// TIMEOUT. Returning does not itself abort the MCP call. Throwing would,
// because a failed UI call runs `invocations.cancel`, but that failure also
// counts toward the 5-strike / 30s UI circuit breaker.

export const ENHANCE_TIMEOUT_MS = 90_000
/** Settle before the host's matching 90s cancel so the friendly code wins. */
export const HOST_LEAD_MS = 1_500

const INDEX_TIMEOUT_MESSAGE = 'Indexing used up the 90s limit shared with enhancement.'
const ENHANCE_TIMEOUT_MESSAGE = `Enhancement timed out (${ENHANCE_TIMEOUT_MS / 1000}s). Indexing and rewriting share this limit. Add --no-webbrowser-enhance-prompt to the bce-tool MCP args if the review page is blocking.`

/** Milliseconds left in the shared 90s budget, excluding the host lead. */
export function waitBudget(elapsedMs) {
  return Math.max(0, ENHANCE_TIMEOUT_MS - HOST_LEAD_MS - elapsedMs)
}

const ENHANCE_TOOL = 'enhance_prompt'
const SEARCH_TOOL = 'search_context'
const ENHANCE_SUFFIX = `__${ENHANCE_TOOL}`
const SEARCH_SUFFIX = `__${SEARCH_TOOL}`
const FIND_TOOLS = 'find_tools'
const CALL_TOOL = 'call_tool'

/** Positive on-demand hub discoveries keyed by Enso MCP server name. */
const hubCache = new Map()

/**
 * Servers that expose `enhance_prompt`: configured name, else a name containing
 * "bce", else the first. `search_context` counts only on the chosen server.
 */
export function pickServer(tools, preferred) {
  const enhanceServers = []
  const searchServers = new Set()
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (tool === null || typeof tool !== 'object') continue
    const server = tool.server
    const name = tool.name
    if (typeof server !== 'string' || server.length === 0 || typeof name !== 'string') continue
    if (name === ENHANCE_TOOL && !enhanceServers.includes(server)) enhanceServers.push(server)
    if (name === SEARCH_TOOL) searchServers.add(server)
  }
  if (enhanceServers.length === 0) return null
  const wanted = typeof preferred === 'string' ? preferred.trim() : ''
  const server = (wanted && enhanceServers.find((item) => item === wanted))
    || enhanceServers.find((item) => item.toLowerCase().includes('bce'))
    || enhanceServers[0]
  return {
    server,
    hasSearch: searchServers.has(server),
  }
}

/** Prefixed hub tools (`<downstream>__enhance_prompt` / `<downstream>__search_context`). */
function pickPrefixedTarget(tools, preferred) {
  const candidates = []
  const searchByKey = new Map()
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (tool === null || typeof tool !== 'object') continue
    const server = tool.server
    const name = tool.name
    if (typeof server !== 'string' || server.length === 0 || typeof name !== 'string') continue
    if (name.endsWith(ENHANCE_SUFFIX) && name.length > ENHANCE_SUFFIX.length) {
      const prefix = name.slice(0, name.length - ENHANCE_SUFFIX.length)
      candidates.push({ server, prefix, enhance: name })
    } else if (name.endsWith(SEARCH_SUFFIX) && name.length > SEARCH_SUFFIX.length) {
      const prefix = name.slice(0, name.length - SEARCH_SUFFIX.length)
      searchByKey.set(`${server}\0${prefix}`, name)
    }
  }
  if (candidates.length === 0) return null
  const wanted = typeof preferred === 'string' ? preferred.trim() : ''
  const chosen = (wanted && candidates.find((item) => item.server === wanted && item.prefix.toLowerCase().includes('bce')))
    || (wanted && candidates.find((item) => item.server === wanted))
    || candidates.find((item) => item.prefix.toLowerCase().includes('bce') || item.server.toLowerCase().includes('bce'))
    || candidates[0]
  const search = searchByKey.get(`${chosen.server}\0${chosen.prefix}`)
  return {
    mode: 'direct',
    server: chosen.server,
    enhance: chosen.enhance,
    ...(search === undefined ? {} : { search }),
  }
}

/** Servers exposing both `find_tools` and `call_tool` (MCP Hub on-demand mode). */
function pickHubProxies(tools, preferred) {
  const hasFind = new Set()
  const hasCall = new Set()
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (tool === null || typeof tool !== 'object') continue
    const server = tool.server
    const name = tool.name
    if (typeof server !== 'string' || server.length === 0 || typeof name !== 'string') continue
    if (name === FIND_TOOLS) hasFind.add(server)
    if (name === CALL_TOOL) hasCall.add(server)
  }
  const proxies = [...hasFind].filter((server) => hasCall.has(server))
  const wanted = typeof preferred === 'string' ? preferred.trim() : ''
  proxies.sort((a, b) => {
    const rank = (s) => (wanted && s === wanted ? 0 : s.toLowerCase().includes('magpie') ? 1 : 2)
    return rank(a) - rank(b)
  })
  return proxies
}

function extractHubToolNames(text) {
  const found = []
  const seen = new Set()
  const add = (value) => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) return
    seen.add(trimmed)
    found.push(trimmed)
  }

  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1))
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item !== null && typeof item === 'object') add(item.name)
        }
      }
    } catch { /* fall through to line scan */ }
  }

  for (const line of text.split('\n')) {
    const match = /^\s*[-*]\s+([A-Za-z0-9_.:/-]+)(?:\s*:|\s|$)/.exec(line)
    if (match !== null) add(match[1])
  }
  return found
}

function matchHubTool(name, target) {
  if (name === target) return { matched: true, server: undefined }
  const suffix = `__${target}`
  if (name.endsWith(suffix) && name.length > suffix.length) {
    return { matched: true, server: name.slice(0, name.length - suffix.length) }
  }
  return { matched: false, server: undefined }
}

function pickHubEnhance(names) {
  const candidates = []
  for (const name of names) {
    const match = matchHubTool(name, ENHANCE_TOOL)
    if (match.matched) candidates.push({ name, server: match.server })
  }
  if (candidates.length === 0) return null
  return candidates.find((item) => item.server?.toLowerCase().includes('bce')) ?? candidates[0]
}

function pickHubSearch(names, server) {
  const expected = server === undefined ? SEARCH_TOOL : `${server}__${SEARCH_TOOL}`
  if (names.includes(expected)) return expected
  for (const name of names) {
    const match = matchHubTool(name, SEARCH_TOOL)
    if (match.matched && match.server === server) return name
  }
  return undefined
}

function isHubToolMissing(text) {
  const lower = String(text).toLowerCase()
  return lower.includes('unknown tool') || lower.includes('tool not found') || lower.includes('no tool named')
}

/** Only meaningful for failed results: successful text may quote these phrases. */
export function classifyFailure(text) {
  const lower = String(text).toLowerCase()
  if (lower.includes('not managed by git') || lower.includes('not a git repository')) return 'not_git'
  if (lower.includes('too large to index') || (lower.includes('exceeds the') && lower.includes('mb'))) return 'too_large'
  if (lower.includes('timed out') || lower.includes('timeout') || lower.includes('tool call aborted')) return 'timeout'
  return undefined
}

function fail(code, message) {
  return { ok: false, code, message }
}

function contentOf(result) {
  return result !== null && typeof result === 'object' && typeof result.content === 'string'
    ? result.content.trim()
    : ''
}

/** `mcp.call` reports tool failures as results. Some hosts also prefix text with `Error:`. */
function isFailure(result, text) {
  return Boolean(result?.isError) || text.startsWith('Error:')
}

export function isTimeoutError(error) {
  if (typeof error === 'object' && error !== null) {
    if (error.name === 'AbortError') return true
    if (error.code === 'TIMEOUT' || error.code === 'ABORTED' || error.code === 'timeout') return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return /abort|timeout/i.test(message)
}

function watchAbort(signal) {
  if (signal === undefined || signal === null) return { promise: new Promise(() => {}), cancel() {} }
  let onAbort = () => {}
  const promise = new Promise((_, reject) => {
    onAbort = () => {
      reject(Object.assign(new Error('aborted'), { code: 'ABORTED', name: 'AbortError' }))
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  return {
    promise,
    cancel() {
      signal.removeEventListener('abort', onAbort)
    },
  }
}

/**
 * Stop waiting after `ms`. This does not abort `work`: Enso's mcp.call has no
 * cancel handle, and failing the renderer method on purpose would trip the UI
 * circuit breaker. See the file header.
 */
function raceTimeout(work, ms, signal) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error('timed out'), { code: 'TIMEOUT' }))
    }, ms)
  })
  const aborted = watchAbort(signal)
  return Promise.race([work, timeout, aborted.promise]).finally(() => {
    clearTimeout(timer)
    aborted.cancel()
  })
}

async function preferredServer(enso) {
  const config = await enso.config.get()
  return config !== null && typeof config === 'object' && typeof config.server === 'string'
    ? config.server
    : ''
}

export async function copyText(enso, args) {
  const text = typeof args?.text === 'string' ? args.text : ''
  if (text.trim().length === 0) return fail('empty_prompt', 'nothing to copy')
  try {
    await enso.ui.clipboard.writeText(text)
  } catch (error) {
    const code = typeof error === 'object' && error !== null && typeof error.code === 'string'
      ? error.code
      : 'upstream'
    const message = error instanceof Error ? error.message : String(error)
    return fail(code, message)
  }
  return { ok: true }
}

async function queryHubTools(enso, server, queryArgs, started, signal) {
  const budget = waitBudget(Date.now() - started)
  if (budget <= 0) return []
  try {
    const result = await raceTimeout(
      enso.mcp.call(server, FIND_TOOLS, queryArgs),
      Math.min(budget, 15_000),
      signal,
    )
    const text = contentOf(result)
    if (isFailure(result, text)) return []
    return extractHubToolNames(text)
  } catch {
    return []
  }
}

async function discoverViaHub(enso, proxies, started, signal, bypassCache) {
  for (const server of proxies) {
    if (!bypassCache && hubCache.has(server)) {
      return { target: hubCache.get(server), fromCache: true }
    }
    const enhanceNames = await queryHubTools(enso, server, { query: ENHANCE_TOOL }, started, signal)
    const enhance = pickHubEnhance(enhanceNames)
    if (enhance === null) continue

    let search = pickHubSearch(enhanceNames, enhance.server)
    if (search === undefined) {
      const searchArgs = enhance.server === undefined
        ? { query: SEARCH_TOOL }
        : { server: enhance.server, query: SEARCH_TOOL }
      const searchNames = await queryHubTools(enso, server, searchArgs, started, signal)
      search = pickHubSearch(searchNames, enhance.server)
    }

    const target = {
      mode: 'proxy',
      server,
      enhance: enhance.name,
      ...(search === undefined ? {} : { search }),
    }
    hubCache.set(server, target)
    return { target, fromCache: false }
  }
  return null
}

function invokeTarget(enso, target, toolName, args) {
  if (target.mode === 'proxy') {
    return enso.mcp.call(target.server, CALL_TOOL, { name: toolName, arguments: args })
  }
  return enso.mcp.call(target.server, toolName, args)
}

async function runEnhance(enso, target, prompt, ctx, started) {
  let warning
  if (target.search !== undefined) {
    const indexBudget = waitBudget(Date.now() - started)
    if (indexBudget <= 0) return { result: fail('index_timeout', INDEX_TIMEOUT_MESSAGE) }
    let searched
    try {
      searched = await raceTimeout(
        invokeTarget(enso, target, target.search, {
          project_root_path: ctx.projectRoot,
          query: prompt,
        }),
        indexBudget,
        ctx.signal,
      )
    } catch (error) {
      if (isTimeoutError(error)) return { result: fail('index_timeout', INDEX_TIMEOUT_MESSAGE) }
      const message = error instanceof Error ? error.message : String(error)
      return { result: fail('index_failed', message) }
    }
    const searchText = contentOf(searched)
    if (isFailure(searched, searchText)) {
      if (target.mode === 'proxy' && isHubToolMissing(searchText)) {
        return { result: fail('mcp_missing', searchText), staleHub: true }
      }
      const searchCode = classifyFailure(searchText)
      if (searchCode === 'timeout') return { result: fail('index_timeout', INDEX_TIMEOUT_MESSAGE) }
      if (searchCode !== undefined) return { result: fail(searchCode, searchText) }
      return { result: fail('index_failed', searchText || 'search_context failed') }
    }
  } else {
    warning = 'no_index'
  }

  const enhanceBudget = waitBudget(Date.now() - started)
  if (enhanceBudget <= 0) return { result: fail('timeout', ENHANCE_TIMEOUT_MESSAGE) }
  let enhanced
  try {
    enhanced = await raceTimeout(
      invokeTarget(enso, target, target.enhance, {
        project_root_path: ctx.projectRoot,
        prompt,
        conversation_history: '',
      }),
      enhanceBudget,
      ctx.signal,
    )
  } catch (error) {
    if (isTimeoutError(error)) return { result: fail('timeout', ENHANCE_TIMEOUT_MESSAGE) }
    const message = error instanceof Error ? error.message : String(error)
    return { result: fail('upstream', message) }
  }

  const text = contentOf(enhanced)
  if (isFailure(enhanced, text)) {
    if (target.mode === 'proxy' && isHubToolMissing(text)) {
      return { result: fail('mcp_missing', text), staleHub: true }
    }
    const enhanceCode = classifyFailure(text)
    if (enhanceCode === 'timeout') return { result: fail('timeout', ENHANCE_TIMEOUT_MESSAGE) }
    if (enhanceCode !== undefined) return { result: fail(enhanceCode, text) }
    return { result: fail('upstream', text || 'enhance_prompt failed') }
  }
  if (text.length === 0) return { result: fail('upstream', 'enhance_prompt returned empty text') }
  return { result: warning === undefined ? { ok: true, text } : { ok: true, text, warning } }
}

const MCP_MISSING_MESSAGE =
  'BCE MCP enhance_prompt was not found. Configure bce-tool in this profile with --no-webbrowser-enhance-prompt.'

export async function enhance(enso, args, ctx) {
  const started = Date.now()
  const prompt = typeof args?.prompt === 'string' ? args.prompt.trim() : ''
  if (prompt.length === 0) return fail('empty_prompt', 'prompt is empty')
  if (typeof ctx?.projectRoot !== 'string' || ctx.projectRoot.length === 0) {
    return fail('no_workspace', 'workspace path is missing')
  }

  let preferred = ''
  try {
    preferred = await preferredServer(enso)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return fail('upstream', message)
  }

  let listed
  try {
    listed = await enso.mcp.tools()
  } catch (error) {
    if (isTimeoutError(error)) return fail('index_timeout', INDEX_TIMEOUT_MESSAGE)
    const message = error instanceof Error ? error.message : String(error)
    return fail('upstream', message)
  }

  let target = null
  let fromCache = false
  let proxies = []

  const direct = pickServer(listed, preferred)
  if (direct !== null) {
    target = {
      mode: 'direct',
      server: direct.server,
      enhance: ENHANCE_TOOL,
      ...(direct.hasSearch ? { search: SEARCH_TOOL } : {}),
    }
  } else {
    target = pickPrefixedTarget(listed, preferred)
  }

  if (target === null) {
    proxies = pickHubProxies(listed, preferred)
    if (proxies.length > 0) {
      const discovered = await discoverViaHub(enso, proxies, started, ctx.signal, false)
      if (discovered !== null) {
        target = discovered.target
        fromCache = discovered.fromCache
      }
    }
  }

  if (target === null) {
    return fail('mcp_missing', MCP_MISSING_MESSAGE)
  }

  const first = await runEnhance(enso, target, prompt, ctx, started)
  if (first.staleHub && fromCache && target.mode === 'proxy') {
    hubCache.delete(target.server)
    const refreshed = await discoverViaHub(enso, proxies, started, ctx.signal, true)
    if (refreshed === null) return fail('mcp_missing', MCP_MISSING_MESSAGE)
    return (await runEnhance(enso, refreshed.target, prompt, ctx, started)).result
  }
  return first.result
}

export function activate(enso) {
  enso.renderer.handle('enhance', (args, ctx) => enhance(enso, args, ctx))
  enso.renderer.handle('copy', (args) => copyText(enso, args))
}
