// Shared BCE enhancement service for PI-Desktop.
//
// Keeps one active MCP client (stdio bce-tool or Streamable HTTP MCP Hub)
// across requests, serializes calls per project, stops idle connections after
// 10 minutes, and resolves tools across direct, prefixed (`bce__*`), and
// on-demand proxy (`find_tools` + `call_tool`) modes.

import { childEnv, describeLaunch, redact, resolveCandidates, secretsOf } from "./launch.mjs";
import { McpExitError, McpHttpClient, McpStdioClient, McpTimeoutError } from "./mcp-client.mjs";

export const ENHANCE_TIMEOUT_MS = 90_000;
export const START_TIMEOUT_MS = 60_000;
const HTTP_START_TIMEOUT_MS = 15_000;
const HUB_DISCOVER_TIMEOUT_MS = 15_000;
const IDLE_MS = 10 * 60_000;
const CLIENT_VERSION = "0.1.0";

const ENHANCE_TOOL = "enhance_prompt";
const SEARCH_TOOL = "search_context";
const ENHANCE_SUFFIX = `__${ENHANCE_TOOL}`;
const SEARCH_SUFFIX = `__${SEARCH_TOOL}`;
const FIND_TOOLS = "find_tools";
const CALL_TOOL = "call_tool";

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function classifyFailure(text) {
  const lower = String(text ?? "").toLowerCase();
  if (lower.includes("not managed by git") || lower.includes("not a git repository")) return "not_git";
  if (lower.includes("too large to index") || (lower.includes("exceeds the") && lower.includes("mb"))) return "too_large";
  if (lower.includes("timed out") || lower.includes("timeout") || lower.includes("tool call aborted")) return "timeout";
  return undefined;
}

function isFailure(result) {
  return result.isError || result.text.startsWith("Error:");
}

function isHubToolMissing(text) {
  const lower = String(text ?? "").toLowerCase();
  return lower.includes("unknown tool") || lower.includes("tool not found") || lower.includes("no tool named");
}

function extractHubToolNames(text) {
  const found = [];
  const seen = new Set();
  const add = (value) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) return;
    seen.add(trimmed);
    found.push(trimmed);
  };

  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (isRecord(item)) add(item.name);
        }
      }
    } catch { /* fall through to bullet list */ }
  }

  for (const line of text.split("\n")) {
    const match = /^\s*[-*]\s+([A-Za-z0-9_.:/-]+)(?:\s*:|\s|$)/.exec(line);
    if (match !== null) add(match[1]);
  }
  return found;
}

function matchHubTool(name, target) {
  if (name === target) return { matched: true, server: undefined };
  const suffix = `__${target}`;
  if (name.endsWith(suffix) && name.length > suffix.length) {
    return { matched: true, server: name.slice(0, name.length - suffix.length) };
  }
  return { matched: false, server: undefined };
}

function pickDirectOrPrefixed(tools) {
  if (tools.has(ENHANCE_TOOL)) {
    return {
      mode: "direct",
      enhance: ENHANCE_TOOL,
      ...(tools.has(SEARCH_TOOL) ? { search: SEARCH_TOOL } : {}),
    };
  }
  const prefixed = [];
  for (const name of tools) {
    if (name.endsWith(ENHANCE_SUFFIX) && name.length > ENHANCE_SUFFIX.length) {
      prefixed.push({ name, prefix: name.slice(0, name.length - ENHANCE_SUFFIX.length) });
    }
  }
  if (prefixed.length === 0) return null;
  const chosen = prefixed.find((item) => item.prefix.toLowerCase().includes("bce")) ?? prefixed[0];
  const searchName = `${chosen.prefix}${SEARCH_SUFFIX}`;
  return {
    mode: "direct",
    enhance: chosen.name,
    ...(tools.has(searchName) ? { search: searchName } : {}),
  };
}

function pickHubEnhance(names) {
  const candidates = [];
  for (const name of names) {
    const match = matchHubTool(name, ENHANCE_TOOL);
    if (match.matched) candidates.push({ name, server: match.server });
  }
  if (candidates.length === 0) return null;
  return candidates.find((item) => item.server?.toLowerCase().includes("bce")) ?? candidates[0];
}

function pickHubSearch(names, server) {
  const expected = server === undefined ? SEARCH_TOOL : `${server}__${SEARCH_TOOL}`;
  if (names.includes(expected)) return expected;
  for (const name of names) {
    const match = matchHubTool(name, SEARCH_TOOL);
    if (match.matched && match.server === server) return name;
  }
  return undefined;
}

export class BceService {
  constructor(readSettings, resolveDataDir) {
    this.readSettings = readSettings;
    this.resolveDataDir = resolveDataDir;
    this.client = null;
    this.clientKey = "";
    this.starting = null;
    this.hubTargetCache = new Map();
    this.inflight = 0;
    this.idleTimer = undefined;
    this.queue = Promise.resolve();
    this.disposed = false;
  }

  reset() {
    this.hubTargetCache.clear();
    void this.stopClient();
  }

  async dispose() {
    this.disposed = true;
    clearTimeout(this.idleTimer);
    this.hubTargetCache.clear();
    await this.stopClient();
  }

  async readConfig() {
    try {
      const raw = await this.readSettings();
      return {
        server: typeof raw?.server === "string" ? raw.server : "",
        command: typeof raw?.command === "string" ? raw.command : "",
      };
    } catch {
      return { server: "", command: "" };
    }
  }

  async detect(projectRoot) {
    const [settings, dataDir] = await Promise.all([this.readConfig(), this.resolveDataDir()]);
    const specs = await resolveCandidates(settings, projectRoot, dataDir);
    if (specs.length === 0) {
      return {
        ok: false,
        code: "mcp_missing",
        named: settings.server.trim(),
      };
    }
    return {
      ok: true,
      primary: {
        source: specs[0].source,
        server: specs[0].server,
        transport: specs[0].transport,
        target: describeLaunch(specs[0]),
      },
      fallbackCount: specs.length - 1,
    };
  }

  async enhance(projectRoot, prompt) {
    const trimmed = String(prompt ?? "").trim();
    if (trimmed.length === 0) return { ok: false, code: "empty_prompt", message: "prompt is empty" };
    if (typeof projectRoot !== "string" || projectRoot.length === 0) {
      return { ok: false, code: "no_workspace", message: "workspace path is missing" };
    }

    const run = this.queue.catch(() => undefined).then(() => this.enhanceIn(projectRoot, trimmed));
    this.queue = run;
    return await run;
  }

  async enhanceIn(projectRoot, prompt) {
    const [settings, dataDir] = await Promise.all([this.readConfig(), this.resolveDataDir()]);
    const specs = await resolveCandidates(settings, projectRoot, dataDir);
    if (specs.length === 0) {
      return {
        ok: false,
        code: "mcp_missing",
        message: "No BCE MCP server found.",
      };
    }

    this.inflight += 1;
    clearTimeout(this.idleTimer);
    try {
      const resolved = await this.connectAndResolveTarget(specs);
      if (!resolved.ok) return resolved;

      const started = Date.now();
      let { client, spec, target, fromHubCache, reused } = resolved;
      let secrets = secretsOf(spec);
      let first = await this.runWithTarget(client, target, projectRoot, prompt, secrets, started);

      // Reconnect once if a reused HTTP MCP session expired (HTTP 404/410).
      if (first.sessionExpired && reused) {
        this.hubTargetCache.delete(spec.key);
        await this.stopClient();
        const reconnected = await this.connectAndResolveTarget(specs);
        if (!reconnected.ok) return reconnected;
        ({ client, spec, target, fromHubCache } = reconnected);
        secrets = secretsOf(spec);
        first = await this.runWithTarget(client, target, projectRoot, prompt, secrets, started);
      }

      if (first.staleHub && fromHubCache) {
        this.hubTargetCache.delete(spec.key);
        const refreshed = await this.discoverHubTarget(client, spec.key, true);
        if (!refreshed) {
          return { ok: false, code: "mcp_missing", message: `MCP server "${spec.server}" does not expose enhance_prompt.` };
        }
        return (await this.runWithTarget(client, refreshed.target, projectRoot, prompt, secrets, started)).result;
      }
      return first.result;
    } finally {
      this.inflight -= 1;
      this.scheduleIdle();
    }
  }

  /** Try candidates in priority order so an offline/unconfigured HTTP gateway falls back cleanly. */
  async connectAndResolveTarget(specs) {
    let lastError = null;
    for (const spec of specs) {
      const secrets = secretsOf(spec);
      const reused = Boolean(this.client?.alive && this.clientKey === spec.key);
      let client;
      try {
        client = await this.ensureClient(spec);
      } catch (error) {
        const detail = redact(errorText(error), secrets);
        lastError = { ok: false, code: "launch_failed", message: detail };
        continue;
      }

      const direct = pickDirectOrPrefixed(client.tools);
      if (direct) {
        return { ok: true, client, spec, target: direct, fromHubCache: false, reused };
      }
      if (client.tools.has(FIND_TOOLS) && client.tools.has(CALL_TOOL)) {
        const discovered = await this.discoverHubTarget(client, spec.key, false);
        if (discovered) {
          return { ok: true, client, spec, target: discovered.target, fromHubCache: discovered.fromCache, reused };
        }
      }
      // Do not keep a non-BCE client running idle when it lacks enhance_prompt.
      await this.stopClient();
      lastError = {
        ok: false,
        code: "mcp_missing",
        message: `MCP server "${spec.server}" does not expose enhance_prompt.`,
      };
    }
    return lastError ?? { ok: false, code: "mcp_missing", message: "No BCE MCP server found." };
  }

  async discoverHubTarget(client, cacheKey, bypassCache) {
    if (!bypassCache && this.hubTargetCache.has(cacheKey)) {
      return { target: this.hubTargetCache.get(cacheKey), fromCache: true };
    }
    let enhanceNames = [];
    try {
      const res = await client.callTool(FIND_TOOLS, { query: ENHANCE_TOOL }, HUB_DISCOVER_TIMEOUT_MS);
      if (!isFailure(res)) enhanceNames = extractHubToolNames(res.text);
    } catch {
      return null;
    }
    const enhance = pickHubEnhance(enhanceNames);
    if (!enhance) return null;

    let search = pickHubSearch(enhanceNames, enhance.server);
    if (!search) {
      const searchArgs = enhance.server === undefined
        ? { query: SEARCH_TOOL }
        : { server: enhance.server, query: SEARCH_TOOL };
      try {
        const res = await client.callTool(FIND_TOOLS, searchArgs, HUB_DISCOVER_TIMEOUT_MS);
        if (!isFailure(res)) search = pickHubSearch(extractHubToolNames(res.text), enhance.server);
      } catch {
        // Proceed without search_context if lookup fails.
      }
    }

    const target = {
      mode: "proxy",
      enhance: enhance.name,
      ...(search ? { search } : {}),
    };
    this.hubTargetCache.set(cacheKey, target);
    return { target, fromCache: false };
  }

  invokeTarget(client, target, toolName, args, timeoutMs) {
    if (target.mode === "proxy") {
      return client.callTool(CALL_TOOL, { name: toolName, arguments: args }, timeoutMs);
    }
    return client.callTool(toolName, args, timeoutMs);
  }

  async runWithTarget(client, target, projectRoot, prompt, secrets, started) {
    const budget = () => Math.max(0, ENHANCE_TIMEOUT_MS - (Date.now() - started));
    let warning;

    if (target.search) {
      const indexBudget = budget();
      if (indexBudget <= 0) return { result: { ok: false, code: "index_timeout", message: "index timed out" } };
      try {
        const searched = await this.invokeTarget(
          client,
          target,
          target.search,
          { project_root_path: projectRoot, query: prompt },
          indexBudget,
        );
        if (isFailure(searched)) {
          const text = redact(searched.text, secrets);
          if (target.mode === "proxy" && isHubToolMissing(text)) {
            return { result: { ok: false, code: "mcp_missing", message: text }, staleHub: true };
          }
          const code = classifyFailure(text);
          if (code === "timeout") return { result: { ok: false, code: "index_timeout", message: text } };
          if (code !== undefined) return { result: { ok: false, code, message: text } };
          return { result: { ok: false, code: "index_failed", message: text || "search_context failed" } };
        }
      } catch (error) {
        if (error instanceof McpTimeoutError) {
          return { result: { ok: false, code: "index_timeout", message: "index timed out" } };
        }
        return {
          result: { ok: false, code: "index_failed", message: redact(this.exitDetail(error, client), secrets) },
          ...(error instanceof McpExitError && error.sessionExpired ? { sessionExpired: true } : {}),
        };
      }
    } else {
      warning = "no_index";
    }

    const enhanceBudget = budget();
    if (enhanceBudget <= 0) return { result: { ok: false, code: "timeout", message: "enhance timed out" } };
    let enhanced;
    try {
      enhanced = await this.invokeTarget(
        client,
        target,
        target.enhance,
        { project_root_path: projectRoot, prompt, conversation_history: "" },
        enhanceBudget,
      );
    } catch (error) {
      if (error instanceof McpTimeoutError) {
        return { result: { ok: false, code: "timeout", message: "enhance timed out" } };
      }
      return {
        result: { ok: false, code: "upstream", message: redact(this.exitDetail(error, client), secrets) },
        ...(error instanceof McpExitError && error.sessionExpired ? { sessionExpired: true } : {}),
      };
    }

    if (isFailure(enhanced)) {
      const text = redact(enhanced.text, secrets);
      if (target.mode === "proxy" && isHubToolMissing(text)) {
        return { result: { ok: false, code: "mcp_missing", message: text }, staleHub: true };
      }
      const code = classifyFailure(text);
      if (code === "timeout") return { result: { ok: false, code: "timeout", message: text } };
      if (code !== undefined) return { result: { ok: false, code, message: text } };
      return { result: { ok: false, code: "upstream", message: text || "enhance_prompt failed" } };
    }
    if (enhanced.text.length === 0) {
      return { result: { ok: false, code: "upstream", message: "enhance_prompt returned empty text" } };
    }
    return {
      result: warning === undefined ? { ok: true, text: enhanced.text } : { ok: true, text: enhanced.text, warning },
    };
  }

  ensureClient(spec) {
    if (this.disposed) return Promise.reject(new McpExitError("plugin is stopping"));
    if (this.client?.alive && this.clientKey === spec.key) return Promise.resolve(this.client);
    if (this.starting && this.clientKey === spec.key) return this.starting;

    const previous = this.client;
    this.client = null;
    this.clientKey = spec.key;
    const starting = this.startClient(spec, previous);
    this.starting = starting;
    const settle = () => {
      if (this.starting === starting) this.starting = null;
    };
    starting.then(settle, settle);
    return starting;
  }

  async startClient(spec, previous) {
    const replaced = () => this.disposed || this.clientKey !== spec.key;
    if (previous) await previous.close();

    let client;
    let timeoutMs;
    if (spec.transport === "http") {
      timeoutMs = HTTP_START_TIMEOUT_MS;
      client = new McpHttpClient(
        { url: spec.url, headers: spec.headers },
        CLIENT_VERSION,
        () => {
          if (this.client === client) this.client = null;
        },
      );
    } else {
      const env = await childEnv(spec);
      if (replaced()) throw new McpExitError("bce-tool was replaced while starting");
      timeoutMs = START_TIMEOUT_MS;
      client = new McpStdioClient(
        { command: spec.command, args: spec.args, env },
        CLIENT_VERSION,
        () => {
          if (this.client === client) this.client = null;
        },
      );
    }

    try {
      await client.start(timeoutMs);
    } catch (error) {
      const stderr = client.stderr;
      await client.close();
      const reason = error instanceof McpTimeoutError
        ? `startup timed out (${timeoutMs / 1000}s)`
        : errorText(error);
      throw new McpExitError(stderr.length > 0 ? `${reason}\n${stderr}` : reason);
    }
    if (replaced()) {
      await client.close();
      throw new McpExitError("bce-tool was replaced while starting");
    }
    this.client = client;
    return client;
  }

  exitDetail(error, client) {
    const stderr = error instanceof McpExitError ? client.stderr : "";
    const reason = errorText(error);
    return stderr.length > 0 ? `${reason}\n${stderr}` : reason;
  }

  scheduleIdle() {
    clearTimeout(this.idleTimer);
    if (this.inflight > 0 || this.disposed) return;
    this.idleTimer = setTimeout(() => {
      if (this.inflight === 0) void this.stopClient();
    }, IDLE_MS);
    this.idleTimer.unref?.();
  }

  async stopClient() {
    const client = this.client;
    this.client = null;
    this.starting = null;
    this.clientKey = "";
    if (client) await client.close();
  }
}
