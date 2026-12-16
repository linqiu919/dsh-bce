// Zero-dependency MCP clients over stdio (newline-delimited JSON-RPC 2.0) and
// Streamable HTTP (JSON / SSE over Node built-in fetch).

import { spawn } from "node:child_process";

const PROTOCOL_VERSION = "2025-06-18";
const STDERR_TAIL_BYTES = 4_096;

export class McpTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = "McpTimeoutError";
  }
}

export class McpExitError extends Error {
  constructor(message, options) {
    super(message);
    this.name = "McpExitError";
    this.sessionExpired = options?.sessionExpired === true;
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractToolResult(result) {
  if (!isRecord(result)) return { text: "", isError: true };
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .map((item) => (isRecord(item) && item.type === "text" && typeof item.text === "string" ? item.text : ""))
    .filter((part) => part.length > 0)
    .join("\n")
    .trim();
  return { text, isError: result.isError === true };
}

function collectToolNames(listed, out) {
  const tools = isRecord(listed) && Array.isArray(listed.tools) ? listed.tools : [];
  for (const tool of tools) {
    if (isRecord(tool) && typeof tool.name === "string" && tool.name.length > 0) {
      out.add(tool.name);
    }
  }
  return isRecord(listed) && typeof listed.nextCursor === "string" && listed.nextCursor.length > 0
    ? listed.nextCursor
    : undefined;
}

const MAX_TOOL_LIST_PAGES = 20;

async function listAllTools(requestFn, deadline) {
  const names = new Set();
  let cursor;
  for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
    const params = cursor ? { cursor } : {};
    const listed = await requestFn("tools/list", params, Math.max(1, deadline - Date.now()));
    const next = collectToolNames(listed, names);
    if (!next || next === cursor) break;
    cursor = next;
  }
  return names;
}

/** Quote one argument for Windows cmd.exe when spawning .cmd/.bat shims like npx. */
function quoteWindowsArg(arg) {
  const str = String(arg);
  if (str.length === 0) return '""';
  if (!/[\s"&|<>^%]/.test(str)) return str;
  return `"${str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

function spawnStdioChild(command, args, env) {
  if (process.platform === "win32" && !/\.exe$/i.test(command.trim())) {
    const cmdLine = [command, ...args].map(quoteWindowsArg).join(" ");
    return spawn(cmdLine, [], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
      shell: true,
      windowsHide: true,
    });
  }
  return spawn(command, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env,
    windowsHide: true,
  });
}

function terminateChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolveDone) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolveDone();
    };
    child.once("exit", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }
    const killTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch { /* already gone */ }
      finish();
    }, 3_000);
    killTimer.unref?.();
  });
}

// ---------------------------------------------------------------------------
// Stdio MCP client (for bce-tool child processes)

export class McpStdioClient {
  constructor(launch, clientVersion, onExit) {
    this.launch = launch;
    this.clientVersion = clientVersion;
    this.onExit = onExit;
    this.child = null;
    this.pending = new Map();
    this.nextId = 1;
    this.buffer = "";
    this.stderrTail = "";
    this.exited = false;
    this.toolNames = new Set();
  }

  get alive() {
    return this.child !== null && !this.exited;
  }

  get tools() {
    return this.toolNames;
  }

  get stderr() {
    return this.stderrTail.trim();
  }

  async start(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    const child = spawnStdioChild(this.launch.command, this.launch.args, this.launch.env);
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.onStdout(chunk));
    child.stderr.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
    });
    child.stdin.on("error", () => {
      // EPIPE after child exit; exit handler reports it.
    });

    const spawnFailure = new Promise((_, reject) => {
      child.once("error", (error) => {
        this.handleExit(`bce-tool could not start: ${error.message}`);
        reject(new McpExitError(`could not start "${this.launch.command}": ${error.message}`));
      });
      child.once("exit", (code, signal) => {
        this.handleExit(`bce-tool exited (${signal ?? code ?? "unknown"})`);
        reject(new McpExitError(`bce-tool exited (${signal ?? code ?? "unknown"})`));
      });
    });
    spawnFailure.catch(() => undefined);

    const handshake = (async () => {
      await this.request(
        "initialize",
        {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "dsh-bce-pi-desktop", version: this.clientVersion },
        },
        Math.max(1, deadline - Date.now()),
      );
      this.notify("notifications/initialized", {});
      this.toolNames = await listAllTools(
        (method, params, ms) => this.request(method, params, ms),
        deadline,
      );
    })();

    await Promise.race([handshake, spawnFailure]);
  }

  async callTool(name, args, timeoutMs) {
    const result = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    return extractToolResult(result);
  }

  async close() {
    const child = this.child;
    if (!child || this.exited) return;
    this.handleExit("bce-tool was stopped");
    try {
      child.stdin.end();
    } catch { /* ignore */ }
    await terminateChild(child);
  }

  request(method, params, timeoutMs) {
    if (!this.child || this.exited) {
      return Promise.reject(new McpExitError("bce-tool is not running"));
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.notify("notifications/cancelled", { requestId: id, reason: "timeout" });
        reject(new McpTimeoutError(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new McpExitError(error instanceof Error ? error.message : String(error)));
      }
    });
  }

  notify(method, params) {
    this.write({ jsonrpc: "2.0", method, params });
  }

  write(message) {
    if (!this.child || this.exited) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  onStdout(chunk) {
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length > 0) this.onLine(line);
      newline = this.buffer.indexOf("\n");
    }
  }

  onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(message)) return;
    const id = message.id;
    if (typeof message.method === "string") {
      if (id !== undefined && id !== null) this.answerServerRequest(id, message.method);
      return;
    }
    if (typeof id !== "number") return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (isRecord(message.error)) {
      const text = typeof message.error.message === "string" ? message.error.message : "MCP error";
      pending.reject(new Error(text));
    } else {
      pending.resolve(message.result);
    }
  }

  answerServerRequest(id, method) {
    if (method === "ping") {
      this.write({ jsonrpc: "2.0", id, result: {} });
    } else if (method === "roots/list") {
      this.write({ jsonrpc: "2.0", id, result: { roots: [] } });
    } else {
      this.write({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  }

  handleExit(reason) {
    if (this.exited) return;
    this.exited = true;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new McpExitError(reason));
      this.pending.delete(id);
    }
    this.onExit?.();
  }
}

// ---------------------------------------------------------------------------
// Streamable HTTP MCP client (for Magpie MCP Hub and HTTP MCP servers)

function parseHttpJsonRpc(raw, expectedId) {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.find((item) => isRecord(item) && item.id === expectedId) ?? parsed[0] ?? null;
    }
    return parsed;
  }
  let lastMessage = null;
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const value = line.slice(5);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (payload.length === 0 || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload);
      if (isRecord(parsed)) {
        if (parsed.id === expectedId) return parsed;
        if ("result" in parsed || "error" in parsed) lastMessage = parsed;
      }
    } catch { /* ignore non-JSON SSE chunks */ }
  }
  return lastMessage;
}

export class McpHttpClient {
  constructor(config, clientVersion, onExit) {
    this.url = config.url;
    this.headers = config.headers ?? {};
    this.clientVersion = clientVersion;
    this.onExit = onExit;
    this.sessionId = null;
    this.nextId = 1;
    this.connected = false;
    this.closed = false;
    this.toolNames = new Set();
  }

  get alive() {
    return this.connected && !this.closed;
  }

  get tools() {
    return this.toolNames;
  }

  get stderr() {
    return "";
  }

  async start(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    await this.request(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "dsh-bce-pi-desktop", version: this.clientVersion },
      },
      Math.max(1, deadline - Date.now()),
    );
    await this.notify("notifications/initialized", {}, Math.min(3_000, Math.max(1, deadline - Date.now())));
    this.toolNames = await listAllTools(
      (method, params, ms) => this.request(method, params, ms),
      deadline,
    );
    this.connected = true;
  }

  async callTool(name, args, timeoutMs) {
    const result = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    return extractToolResult(result);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    this.onExit?.();
  }

  buildHeaders() {
    const headers = {
      ...this.headers,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    return headers;
  }

  async notify(method, params, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      await fetch(this.url, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", method, params }),
        signal: controller.signal,
      });
    } catch {
      // Best-effort notification.
    } finally {
      clearTimeout(timer);
    }
  }

  async request(method, params, timeoutMs) {
    if (this.closed) throw new McpExitError("MCP HTTP client is closed");
    const id = this.nextId;
    this.nextId += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    let bodyText;
    try {
      response = await fetch(this.url, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: controller.signal,
      });
      const sid = response.headers.get("mcp-session-id");
      if (sid) this.sessionId = sid;
      bodyText = await response.text();
    } catch (error) {
      if (controller.signal.aborted || error?.name === "AbortError") {
        throw new McpTimeoutError(`${method} timed out`);
      }
      this.connected = false;
      this.onExit?.();
      throw new McpExitError(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const sessionExpired = response.status === 404 || response.status === 410;
      if (sessionExpired) {
        // Session expired on gateway; drop cached client so caller can reconnect.
        this.connected = false;
        this.sessionId = null;
        this.onExit?.();
      }
      const snippet = bodyText.trim().slice(0, 300);
      throw new McpExitError(
        `HTTP ${response.status}${snippet ? `: ${snippet}` : ""}`,
        { sessionExpired },
      );
    }

    let message;
    try {
      message = parseHttpJsonRpc(bodyText, id);
    } catch (error) {
      throw new McpExitError(`invalid MCP HTTP response: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!isRecord(message)) {
      throw new McpExitError(`empty MCP HTTP response for ${method}`);
    }
    if (isRecord(message.error)) {
      const text = typeof message.error.message === "string" ? message.error.message : "MCP error";
      throw new Error(text);
    }
    return message.result;
  }
}
