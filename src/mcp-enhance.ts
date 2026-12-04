import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import {
  ENHANCE_TIMEOUT_MS,
  type EnhanceErrorCode,
  type EnhanceOk,
  type EnhanceRequest,
  type RpcResult,
} from './protocol.ts'

const ENHANCE_TOOL = 'enhance_prompt'
const SEARCH_TOOL = 'search_context'
const ENHANCE_SUFFIX = `__${ENHANCE_TOOL}`
const SEARCH_SUFFIX = `__${SEARCH_TOOL}`
const FIND_TOOLS_SUFFIX = '__find_tools'
const CALL_TOOL_SUFFIX = '__call_tool'
const MCP_PREFIX = 'mcp__'
const HUB_DISCOVER_TIMEOUT_MS = 15_000

interface DiscoveredTools {
  enhance: string
  search?: string
  /** Set when tools are invoked through an MCP Hub on-demand proxy (`call_tool`). */
  proxyCallTool?: string
}

interface HubProxy {
  server: string
  findTools: string
  callTool: string
}

/** Positive hub discoveries keyed by the hub's `call_tool` name. */
const hubCache = new Map<string, DiscoveredTools>()

function fail(code: EnhanceErrorCode, message: string): RpcResult<EnhanceOk> {
  return { ok: false, error: { code, message, details: {} } }
}

function ok(value: EnhanceOk): RpcResult<EnhanceOk> {
  return { ok: true, value }
}

function toolNames(ctx: Context): string[] {
  const names = new Set<string>()
  const runtime = ctx.tools as {
    schemas?: () => readonly { name?: string }[]
    definitions?: (scope?: unknown, toolSet?: unknown) => readonly { name?: string }[]
  }
  try {
    for (const schema of runtime.schemas?.() ?? []) {
      if (typeof schema?.name === 'string' && schema.name.length > 0) names.add(schema.name)
    }
  } catch { /* older runtimes */ }
  try {
    for (const definition of runtime.definitions?.() ?? []) {
      if (typeof definition?.name === 'string' && definition.name.length > 0) names.add(definition.name)
    }
  } catch { /* 0.1.1 has no definitions() */ }
  return [...names]
}

function serverOf(name: string, suffix: string): string | undefined {
  if (!name.endsWith(suffix)) return undefined
  const index = name.length - suffix.length
  if (index <= 0) return undefined
  if (name.startsWith(MCP_PREFIX)) {
    return name.slice(MCP_PREFIX.length, index)
  }
  return name.slice(0, index).replace(/_+$/g, '') || undefined
}

function preferServer(servers: string[], keyword: string): string | undefined {
  if (servers.length === 0) return undefined
  const ranked = servers.filter((server) => server.toLowerCase().includes(keyword))
  return ranked[0] ?? servers[0]
}

export function discoverBceTools(ctx: Context): DiscoveredTools | undefined {
  const names = toolNames(ctx)
  const enhanceByServer = new Map<string, string>()
  const searchByServer = new Map<string, string>()

  for (const name of names) {
    const enhanceServer = serverOf(name, ENHANCE_SUFFIX)
    if (enhanceServer !== undefined) enhanceByServer.set(enhanceServer, name)
    const searchServer = serverOf(name, SEARCH_SUFFIX)
    if (searchServer !== undefined) searchByServer.set(searchServer, name)
  }

  const server = preferServer([...enhanceByServer.keys()], 'bce')
  if (server === undefined) return undefined
  const enhance = enhanceByServer.get(server)
  if (enhance === undefined) return undefined
  const search = searchByServer.get(server)
  return {
    enhance,
    ...(search === undefined ? {} : { search }),
  }
}

function discoverHubProxies(ctx: Context): HubProxy[] {
  const names = toolNames(ctx)
  const findByServer = new Map<string, string>()
  const callByServer = new Map<string, string>()

  for (const name of names) {
    const findServer = serverOf(name, FIND_TOOLS_SUFFIX)
    if (findServer !== undefined) findByServer.set(findServer, name)
    const callServer = serverOf(name, CALL_TOOL_SUFFIX)
    if (callServer !== undefined) callByServer.set(callServer, name)
  }

  const proxies: HubProxy[] = []
  for (const [server, findTools] of findByServer) {
    const callToolName = callByServer.get(server)
    if (callToolName !== undefined) proxies.push({ server, findTools, callTool: callToolName })
  }
  proxies.sort((a, b) => {
    const aMagpie = a.server.toLowerCase().includes('magpie') ? 0 : 1
    const bMagpie = b.server.toLowerCase().includes('magpie') ? 0 : 1
    return aMagpie - bMagpie
  })
  return proxies
}

/** Parse downstream tool names from a hub `find_tools` JSON array or bullet list. */
function extractHubToolNames(text: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  const add = (value: unknown) => {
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
      const parsed: unknown = JSON.parse(text.slice(start, end + 1))
      if (Array.isArray(parsed)) {
        for (const item of parsed) add(asRecord(item)?.name)
      }
    } catch { /* fall through to line scan */ }
  }

  for (const line of text.split('\n')) {
    const match = /^\s*[-*]\s+([A-Za-z0-9_.:/-]+)(?:\s*:|\s|$)/.exec(line)
    if (match !== null) add(match[1])
  }
  return found
}

function matchHubTool(name: string, target: string): { matched: boolean; server?: string } {
  if (name === target) return { matched: true }
  const suffix = `__${target}`
  if (name.endsWith(suffix) && name.length > suffix.length) {
    return { matched: true, server: name.slice(0, name.length - suffix.length) }
  }
  return { matched: false }
}

function pickHubEnhance(names: string[]): { name: string; server?: string | undefined } | undefined {
  const candidates: { name: string; server?: string | undefined }[] = []
  for (const name of names) {
    const match = matchHubTool(name, ENHANCE_TOOL)
    if (match.matched) candidates.push({ name, server: match.server })
  }
  if (candidates.length === 0) return undefined
  return candidates.find((item) => item.server?.toLowerCase().includes('bce')) ?? candidates[0]
}

function pickHubSearch(names: string[], server: string | undefined): string | undefined {
  const expected = server === undefined ? SEARCH_TOOL : `${server}__${SEARCH_TOOL}`
  if (names.includes(expected)) return expected
  for (const name of names) {
    const match = matchHubTool(name, SEARCH_TOOL)
    if (match.matched && match.server === server) return name
  }
  return undefined
}

function isHubToolMissing(text: string): boolean {
  const lower = text.toLowerCase()
  return lower.includes('unknown tool') || lower.includes('tool not found') || lower.includes('no tool named')
}

function contentText(result: ToolExecutionResult): string {
  return result.content
    .map((block) => {
      if (block && typeof block === 'object' && 'type' in block && block.type === 'text' && 'text' in block) {
        return typeof block.text === 'string' ? block.text : ''
      }
      return ''
    })
    .filter((part) => part.length > 0)
    .join('\n')
    .trim()
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object') return value as Record<string, unknown>
  return undefined
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function workspacePathFromRegistry(ctx: Context, sessionId: string): string | undefined {
  const registry = ctx.get('workspaceRegistry') as { list?: () => unknown } | undefined
  const listed = typeof registry?.list === 'function' ? registry.list() : undefined
  const rows = Array.isArray(listed) ? listed : []
  for (const row of rows) {
    const rec = asRecord(row)
    if (rec === undefined) continue
    const ids = rec.sessionIds
    if (!Array.isArray(ids) || !ids.includes(sessionId)) continue
    const path = nonEmpty(rec.path)
    if (path !== undefined) return path
  }
  return undefined
}

function resolveWorkspacePath(ctx: Context, record: EnhanceRequest): string | undefined {
  const direct = nonEmpty(record.workspacePath)
  if (direct !== undefined) return direct
  const sessionId = nonEmpty(record.sessionId)
  if (sessionId === undefined) return undefined
  return workspacePathFromRegistry(ctx, sessionId)
}

/** `ctx.tools.execute` reports tool failures and aborts as results, never by throwing. */
function isFailure(result: ToolExecutionResult, text: string): boolean {
  return result.isError || text.startsWith('Error:')
}

/** Only meaningful for failed results: successful text may quote these phrases. */
function classifyFailure(text: string): 'not_git' | 'too_large' | 'timeout' | undefined {
  const lower = text.toLowerCase()
  if (lower.includes('not managed by git') || lower.includes('not a git repository')) return 'not_git'
  if (lower.includes('too large to index') || (lower.includes('exceeds the') && lower.includes('mb'))) return 'too_large'
  if (lower.includes('timed out') || lower.includes('timeout') || lower.includes('tool call aborted')) return 'timeout'
  return undefined
}

const INDEX_TIMEOUT_MESSAGE = 'Indexing timed out. Raise toolCallTimeoutMs on the bce-tool MCP entry.'
const ENHANCE_TIMEOUT_MESSAGE = `Enhancement timed out (${ENHANCE_TIMEOUT_MS / 1000}s). Add --no-webbrowser-enhance-prompt to the bce-tool MCP args if the review page is blocking.`

function isAbortError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return true
  if (typeof error === 'object' && error !== null && 'name' in error && (error as { name: unknown }).name === 'AbortError') {
    return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return /abort|timeout/i.test(message)
}

interface LegacyToolRuntime {
  execute(exec: { callId: string; name: string; arguments: Record<string, unknown>; signal: AbortSignal }): Promise<ToolExecutionResult>
}

/** DSH 0.2.2+: `execute` takes a raw call batch whose arguments are JSON strings. */
interface BatchToolRuntime {
  execute(input: {
    calls: readonly { type: 'tool-call'; id: string; name: string; arguments: string }[]
    signal: AbortSignal
  }): Promise<unknown>
}

/** `executable` and `resolve` ship together with the batch-only `execute` (0.2.2-alpha.2). */
function usesBatchExecute(tools: unknown): boolean {
  const runtime = tools as { executable?: unknown; resolve?: unknown }
  return typeof runtime.executable === 'function' || typeof runtime.resolve === 'function'
}

function batchResultFor(batch: unknown, callId: string): ToolExecutionResult | undefined {
  const results = asRecord(batch)?.results
  if (!Array.isArray(results)) return undefined
  const row = results.find((entry) => asRecord(entry)?.callId === callId) ?? (results.length === 1 ? results[0] : undefined)
  const result = asRecord(row)?.result
  return asRecord(result) === undefined ? undefined : result as ToolExecutionResult
}

async function callTool(
  ctx: Context,
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<ToolExecutionResult> {
  const callId = `dsh-bce-${Date.now()}-${Math.random().toString(16).slice(2)}`
  if (!usesBatchExecute(ctx.tools)) {
    return (ctx.tools as unknown as LegacyToolRuntime).execute({ callId, name, arguments: args, signal })
  }
  let batch: unknown
  try {
    batch = await (ctx.tools as unknown as BatchToolRuntime).execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
      signal,
    })
  } catch (error) {
    // ToolBatchExecutionError keeps already committed outcomes on `partial`.
    const partial = batchResultFor(asRecord(error)?.partial, callId)
    if (partial !== undefined) return partial
    throw error
  }
  const result = batchResultFor(batch, callId)
  if (result === undefined) throw new Error(`${name}: tool batch returned no result`)
  return result
}

function invokeBceTool(
  ctx: Context,
  tools: DiscoveredTools,
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<ToolExecutionResult> {
  if (tools.proxyCallTool !== undefined) {
    return callTool(ctx, tools.proxyCallTool, { name, arguments: args }, signal)
  }
  return callTool(ctx, name, args, signal)
}

async function queryHub(
  ctx: Context,
  findToolsName: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<string[]> {
  const abort = new AbortController()
  const onParentAbort = () => abort.abort()
  if (signal.aborted) abort.abort()
  else signal.addEventListener('abort', onParentAbort, { once: true })
  const timer = setTimeout(() => abort.abort(), HUB_DISCOVER_TIMEOUT_MS)
  try {
    const result = await callTool(ctx, findToolsName, args, abort.signal)
    const text = contentText(result)
    if (isFailure(result, text)) return []
    return extractHubToolNames(text)
  } catch {
    return []
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onParentAbort)
  }
}

async function discoverViaHub(
  ctx: Context,
  signal: AbortSignal,
  bypassCache: boolean,
): Promise<{ tools: DiscoveredTools; fromCache: boolean } | undefined> {
  const proxies = discoverHubProxies(ctx)
  for (const proxy of proxies) {
    if (!bypassCache) {
      const cached = hubCache.get(proxy.callTool)
      if (cached !== undefined) return { tools: cached, fromCache: true }
    }
    if (signal.aborted) return undefined

    const enhanceNames = await queryHub(ctx, proxy.findTools, { query: ENHANCE_TOOL }, signal)
    const enhance = pickHubEnhance(enhanceNames)
    if (enhance === undefined) continue

    let search = pickHubSearch(enhanceNames, enhance.server)
    if (search === undefined && !signal.aborted) {
      const searchArgs = enhance.server === undefined
        ? { query: SEARCH_TOOL }
        : { server: enhance.server, query: SEARCH_TOOL }
      const searchNames = await queryHub(ctx, proxy.findTools, searchArgs, signal)
      search = pickHubSearch(searchNames, enhance.server)
    }

    const discovered: DiscoveredTools = {
      enhance: enhance.name,
      ...(search === undefined ? {} : { search }),
      proxyCallTool: proxy.callTool,
    }
    hubCache.set(proxy.callTool, discovered)
    return { tools: discovered, fromCache: false }
  }
  return undefined
}

async function runEnhance(
  ctx: Context,
  tools: DiscoveredTools,
  workspacePath: string,
  prompt: string,
  signal: AbortSignal,
): Promise<{ result: RpcResult<EnhanceOk>; staleHub?: boolean }> {
  let warning: EnhanceOk['warning']
  if (tools.search !== undefined) {
    let searchResult: ToolExecutionResult
    try {
      searchResult = await invokeBceTool(ctx, tools, tools.search, {
        project_root_path: workspacePath,
        query: prompt,
      }, signal)
    } catch (error) {
      if (isAbortError(error)) return { result: fail('index_timeout', INDEX_TIMEOUT_MESSAGE) }
      const message = error instanceof Error ? error.message : String(error)
      return { result: fail('index_failed', message) }
    }
    const searchText = contentText(searchResult)
    if (isFailure(searchResult, searchText)) {
      if (tools.proxyCallTool !== undefined && isHubToolMissing(searchText)) {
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

  const enhanceAbort = new AbortController()
  const onParentAbort = () => enhanceAbort.abort()
  if (signal.aborted) enhanceAbort.abort()
  else signal.addEventListener('abort', onParentAbort, { once: true })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    enhanceAbort.abort()
  }, ENHANCE_TIMEOUT_MS)

  let enhanceResult: ToolExecutionResult
  try {
    enhanceResult = await invokeBceTool(ctx, tools, tools.enhance, {
      project_root_path: workspacePath,
      prompt,
      conversation_history: '',
    }, enhanceAbort.signal)
  } catch (error) {
    if (timedOut || isAbortError(error)) return { result: fail('timeout', ENHANCE_TIMEOUT_MESSAGE) }
    const message = error instanceof Error ? error.message : String(error)
    return { result: fail('upstream', message) }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onParentAbort)
  }

  if (timedOut) return { result: fail('timeout', ENHANCE_TIMEOUT_MESSAGE) }
  const text = contentText(enhanceResult)
  if (isFailure(enhanceResult, text)) {
    if (tools.proxyCallTool !== undefined && isHubToolMissing(text)) {
      return { result: fail('mcp_missing', text), staleHub: true }
    }
    const enhanceCode = classifyFailure(text)
    if (enhanceCode === 'timeout') return { result: fail('timeout', ENHANCE_TIMEOUT_MESSAGE) }
    if (enhanceCode !== undefined) return { result: fail(enhanceCode, text) }
    return { result: fail('upstream', text || 'enhance_prompt failed') }
  }
  if (text.length === 0) return { result: fail('upstream', 'enhance_prompt returned empty text') }

  return { result: ok(warning === undefined ? { text } : { text, warning }) }
}

const MCP_MISSING_MESSAGE =
  'BCE MCP enhance_prompt was not found. Configure bce-tool in this profile (or enable bce for dsh in MCP Hub) with --no-webbrowser-enhance-prompt.'

export async function enhancePrompt(
  ctx: Context,
  payload: unknown,
  signal: AbortSignal,
): Promise<RpcResult<EnhanceOk>> {
  if (typeof payload !== 'object' || payload === null) {
    return fail('empty_prompt', 'payload must be an object')
  }
  const record = payload as EnhanceRequest
  const prompt = typeof record.prompt === 'string' ? record.prompt.trim() : ''
  if (prompt.length === 0) return fail('empty_prompt', 'prompt is empty')

  const workspacePath = resolveWorkspacePath(ctx, record) ?? ''
  if (workspacePath.length === 0) return fail('no_workspace', 'workspace path is missing')

  let tools = discoverBceTools(ctx)
  let fromCache = false
  if (tools === undefined) {
    const discovered = await discoverViaHub(ctx, signal, false)
    if (discovered !== undefined) {
      tools = discovered.tools
      fromCache = discovered.fromCache
    }
  }
  if (tools === undefined) {
    return fail('mcp_missing', MCP_MISSING_MESSAGE)
  }

  const first = await runEnhance(ctx, tools, workspacePath, prompt, signal)
  if (first.staleHub && fromCache && tools.proxyCallTool !== undefined) {
    hubCache.delete(tools.proxyCallTool)
    const refreshed = await discoverViaHub(ctx, signal, true)
    if (refreshed === undefined) return fail('mcp_missing', MCP_MISSING_MESSAGE)
    return (await runEnhance(ctx, refreshed.tools, workspacePath, prompt, signal)).result
  }
  return first.result
}
