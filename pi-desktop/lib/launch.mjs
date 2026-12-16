// Resolve BCE MCP candidates for PI-Desktop.
//
// PI-Desktop plugins do not have a host API to invoke user-configured MCP
// servers directly, so the plugin reuses the user's existing MCP config:
//   1. Plugin settings custom command (stdio)
//   2. PI-Desktop user MCP servers (<project>/.agents/servers/*.json, ~/.agents/servers/*.json)
//   3. Claude Code (~/.claude.json)
//   4. Codex (~/.codex/config.toml)
//   5. Magpie (~/.config/magpie/library.json)
//
// Both stdio (direct bce-tool) and Streamable HTTP (e.g. Magpie MCP Hub) entries
// are supported. Tokens stay in the user's config and are redacted in logs/UI.

import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

const NO_BROWSER_FLAG = "--no-webbrowser-enhance-prompt";
const SECRET_NAME = /token|secret|password|passwd|api[-_]?key|auth|cookie/i;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringArray(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

function stringRecord(value) {
  const out = {};
  if (!isRecord(value)) return out;
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") out[key] = item;
  }
  return out;
}

function normalizePath(pathValue) {
  if (typeof pathValue !== "string") return "";
  const trimmed = pathValue.trim();
  if (trimmed.length === 0) return "";
  return resolve(trimmed).replace(/\\/g, "/").replace(/\/+$/, "");
}

function normalizeTransport(entry) {
  const raw = typeof entry.type === "string"
    ? entry.type
    : typeof entry.transport === "string"
      ? entry.transport
      : "";
  const lower = raw.trim().toLowerCase();
  if (lower === "http" || lower === "streamable-http" || lower === "streamable_http") return "http";
  if (lower === "stdio") return "stdio";
  if (typeof entry.url === "string" && /^https?:\/\//i.test(entry.url.trim())) return "http";
  if (typeof entry.command === "string" && entry.command.trim().length > 0) return "stdio";
  return "";
}

function fromEntry(source, server, entry, label) {
  if (!isRecord(entry)) return null;
  if (entry.enabled === false || entry.disabled === true) return null;
  const transport = normalizeTransport(entry);
  if (transport === "stdio") {
    if (typeof entry.command !== "string" || entry.command.trim().length === 0) return null;
    return {
      source,
      server,
      label: typeof label === "string" && label.trim().length > 0 ? label.trim() : server,
      transport: "stdio",
      command: entry.command.trim(),
      args: stringArray(entry.args),
      env: stringRecord(entry.env),
    };
  }
  if (transport === "http") {
    if (typeof entry.url !== "string" || !/^https?:\/\//i.test(entry.url.trim())) return null;
    const headers = {
      ...stringRecord(entry.http_headers),
      ...stringRecord(entry.headers),
    };
    return {
      source,
      server,
      label: typeof label === "string" && label.trim().length > 0 ? label.trim() : server,
      transport: "http",
      url: entry.url.trim(),
      headers,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// PI-Desktop: <project>/.agents/servers/*.json and ~/.agents/servers/*.json
// Enable/disable overrides live in <dataDir>/agent-capabilities/mcp.json.

async function readPiDesktopCapabilityState(dataDir) {
  if (!dataDir) return {};
  try {
    const raw = await readFile(join(dataDir, "agent-capabilities", "mcp.json"), "utf8");
    const parsed = JSON.parse(raw);
    return isRecord(parsed) && isRecord(parsed.values) ? parsed.values : {};
  } catch {
    return {};
  }
}

function isPiDesktopServerEnabled(values, level, id, projectRoot) {
  const normalizedProject = normalizePath(projectRoot);
  const lookup = (proj) => {
    const key = proj
      ? JSON.stringify({ kind: "mcp", level, id, project_path: proj })
      : JSON.stringify({ kind: "mcp", level, id });
    if (typeof values[key] === "boolean") return values[key];
    // Case-insensitive path fallback (macOS/Windows).
    if (proj) {
      const targetLower = proj.toLowerCase();
      for (const [rawKey, flag] of Object.entries(values)) {
        if (typeof flag !== "boolean") continue;
        try {
          const parsed = JSON.parse(rawKey);
          if (
            parsed?.kind === "mcp" &&
            parsed?.level === level &&
            parsed?.id === id &&
            typeof parsed?.project_path === "string" &&
            normalizePath(parsed.project_path).toLowerCase() === targetLower
          ) {
            return flag;
          }
        } catch { /* ignore malformed keys */ }
      }
    }
    return undefined;
  };

  if (level === "global") {
    const perProject = normalizedProject ? lookup(normalizedProject) : undefined;
    if (perProject !== undefined) return perProject;
    const globalDefault = lookup("");
    return globalDefault ?? true;
  }
  return (normalizedProject ? lookup(normalizedProject) : undefined) ?? true;
}

function piDesktopGlobalAgentsDir() {
  const configured = process.env.PI_DESKTOP_AGENTS_DIR?.trim();
  if (configured) return configured;
  return join(homedir(), ".agents");
}

async function scanPiDesktopServerDir(dir, level, projectRoot, stateValues) {
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const files = entries.filter((name) => name.toLowerCase().endsWith(".json")).sort();
  const out = [];
  const seen = new Set();
  for (const file of files) {
    let parsed;
    try {
      parsed = JSON.parse(await readFile(join(dir, file), "utf8"));
    } catch {
      continue;
    }
    if (!isRecord(parsed) || typeof parsed.id !== "string" || parsed.id.trim().length === 0) continue;
    const id = parsed.id.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    if (!isPiDesktopServerEnabled(stateValues, level, id, projectRoot)) continue;
    const candidate = fromEntry("pi-desktop", id, parsed, parsed.label);
    if (candidate) out.push(candidate);
  }
  return out;
}

async function piDesktopCandidates(projectRoot, dataDir) {
  const stateValues = await readPiDesktopCapabilityState(dataDir);
  const projectList = projectRoot
    ? await scanPiDesktopServerDir(join(projectRoot, ".agents", "servers"), "project", projectRoot, stateValues)
    : [];
  const globalList = await scanPiDesktopServerDir(
    join(piDesktopGlobalAgentsDir(), "servers"),
    "global",
    projectRoot,
    stateValues,
  );
  // Project definitions shadow global definitions by id or label, matching host-core.
  const projectIds = new Set(projectList.map((item) => item.server));
  const projectLabels = new Set(projectList.map((item) => item.label.toLowerCase()));
  const merged = [
    ...projectList,
    ...globalList.filter(
      (item) => !projectIds.has(item.server) && !projectLabels.has(item.label.toLowerCase()),
    ),
  ];
  return merged;
}

// ---------------------------------------------------------------------------
// Claude Code: ~/.claude.json

async function claudeCandidates(projectRoot) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(join(homedir(), ".claude.json"), "utf8"));
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  const out = [];
  const collect = (servers) => {
    if (!isRecord(servers)) return;
    for (const [name, entry] of Object.entries(servers)) {
      const candidate = fromEntry("claude", name, entry);
      if (candidate) out.push(candidate);
    }
  };
  if (projectRoot && isRecord(parsed.projects)) {
    const normalizedRoot = normalizePath(projectRoot);
    const caseInsensitive = process.platform === "darwin" || process.platform === "win32";
    const directProject = parsed.projects[projectRoot];
    if (isRecord(directProject)) {
      collect(directProject.mcpServers);
    } else if (normalizedRoot.length > 0) {
      const target = caseInsensitive ? normalizedRoot.toLowerCase() : normalizedRoot;
      for (const [key, project] of Object.entries(parsed.projects)) {
        if (!isRecord(project)) continue;
        const normalizedKey = normalizePath(key);
        const comparable = caseInsensitive ? normalizedKey.toLowerCase() : normalizedKey;
        if (comparable === target) {
          collect(project.mcpServers);
          break;
        }
      }
    }
  }
  collect(parsed.mcpServers);
  return out;
}

// ---------------------------------------------------------------------------
// Codex: ~/.codex/config.toml (minimal TOML subset parser)

class TomlReader {
  constructor(src) {
    this.src = src;
    this.pos = 0;
  }

  value() {
    this.skipSpace(true);
    const ch = this.src[this.pos];
    if (ch === '"') return this.src.startsWith('"""', this.pos) ? this.multiline('"""') : this.basic();
    if (ch === "'") return this.src.startsWith("'''", this.pos) ? this.multiline("'''") : this.literal();
    if (ch === "[") return this.array();
    if (ch === "{") return this.inlineTable();
    const match = /^[^\s,\]}#]+/.exec(this.src.slice(this.pos));
    if (!match) return undefined;
    this.pos += match[0].length;
    if (match[0] === "true") return true;
    if (match[0] === "false") return false;
    const num = Number(match[0].replace(/_/g, ""));
    return Number.isNaN(num) ? match[0] : num;
  }

  key() {
    this.skipSpace(false);
    const ch = this.src[this.pos];
    if (ch === '"') return this.basic();
    if (ch === "'") return this.literal();
    const match = /^[A-Za-z0-9_-]+/.exec(this.src.slice(this.pos));
    if (!match) return undefined;
    this.pos += match[0].length;
    return match[0];
  }

  dottedKey() {
    const parts = [];
    for (;;) {
      const part = this.key();
      if (part === undefined) break;
      parts.push(part);
      this.skipSpace(false);
      if (this.src[this.pos] !== ".") break;
      this.pos += 1;
    }
    return parts;
  }

  expect(ch) {
    this.skipSpace(false);
    if (this.src[this.pos] !== ch) return false;
    this.pos += 1;
    return true;
  }

  get offset() {
    return this.pos;
  }

  skipSpace(newlines) {
    for (;;) {
      const ch = this.src[this.pos];
      if (ch === " " || ch === "\t" || (newlines && (ch === "\n" || ch === "\r"))) {
        this.pos += 1;
      } else if (newlines && ch === "#") {
        while (this.pos < this.src.length && this.src[this.pos] !== "\n") this.pos += 1;
      } else {
        return;
      }
    }
  }

  basic() {
    this.pos += 1;
    let out = "";
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos];
      if (ch === '"') {
        this.pos += 1;
        return out;
      }
      if (ch === "\\") {
        out += this.escape();
        continue;
      }
      out += ch;
      this.pos += 1;
    }
    return out;
  }

  escape() {
    const next = this.src[this.pos + 1];
    this.pos += 2;
    switch (next) {
      case "n": return "\n";
      case "t": return "\t";
      case "r": return "\r";
      case "b": return "\b";
      case "f": return "\f";
      case '"': return '"';
      case "\\": return "\\";
      case "u":
      case "U": {
        const len = next === "u" ? 4 : 8;
        const hex = this.src.slice(this.pos, this.pos + len);
        this.pos += len;
        const code = Number.parseInt(hex, 16);
        return Number.isNaN(code) ? "" : String.fromCodePoint(code);
      }
      default: return next ?? "";
    }
  }

  literal() {
    this.pos += 1;
    const end = this.src.indexOf("'", this.pos);
    const stop = end === -1 ? this.src.length : end;
    const out = this.src.slice(this.pos, stop);
    this.pos = stop + 1;
    return out;
  }

  multiline(fence) {
    this.pos += 3;
    if (this.src[this.pos] === "\r" && this.src[this.pos + 1] === "\n") this.pos += 2;
    else if (this.src[this.pos] === "\n") this.pos += 1;
    const end = this.src.indexOf(fence, this.pos);
    const stop = end === -1 ? this.src.length : end;
    const out = this.src.slice(this.pos, stop);
    this.pos = stop + 3;
    return out;
  }

  array() {
    this.pos += 1;
    const out = [];
    for (;;) {
      this.skipSpace(true);
      if (this.src[this.pos] === "]") {
        this.pos += 1;
        return out;
      }
      if (this.pos >= this.src.length) return out;
      const item = this.value();
      if (item === undefined) {
        this.pos += 1;
        continue;
      }
      out.push(item);
      this.skipSpace(true);
      if (this.src[this.pos] === ",") this.pos += 1;
    }
  }

  inlineTable() {
    this.pos += 1;
    const out = {};
    for (;;) {
      this.skipSpace(true);
      if (this.src[this.pos] === "}") {
        this.pos += 1;
        return out;
      }
      if (this.pos >= this.src.length) return out;
      const path = this.dottedKey();
      if (path.length === 0 || !this.expect("=")) {
        this.pos += 1;
        continue;
      }
      const item = this.value();
      if (item !== undefined) assignToml(out, path, item);
      this.skipSpace(true);
      if (this.src[this.pos] === ",") this.pos += 1;
    }
  }
}

function assignToml(root, path, value) {
  let node = root;
  for (const part of path.slice(0, -1)) {
    const next = node[part];
    if (next === undefined || typeof next !== "object" || Array.isArray(next)) {
      const created = {};
      node[part] = created;
      node = created;
    } else {
      node = next;
    }
  }
  node[path[path.length - 1]] = value;
}

export function parseTomlSubset(src) {
  const root = {};
  let table = [];
  let i = 0;
  while (i < src.length) {
    const lineEnd = src.indexOf("\n", i);
    const line = src.slice(i, lineEnd === -1 ? src.length : lineEnd).trim();
    if (line.length === 0 || line.startsWith("#")) {
      i = lineEnd === -1 ? src.length : lineEnd + 1;
      continue;
    }
    if (line.startsWith("[[")) {
      table = ["\u0000skip"];
      i = lineEnd === -1 ? src.length : lineEnd + 1;
      continue;
    }
    if (line.startsWith("[")) {
      const reader = new TomlReader(line.slice(1));
      table = reader.dottedKey();
      i = lineEnd === -1 ? src.length : lineEnd + 1;
      continue;
    }
    const reader = new TomlReader(src.slice(i));
    const path = reader.dottedKey();
    if (path.length > 0 && reader.expect("=")) {
      const item = reader.value();
      if (item !== undefined && table[0] !== "\u0000skip") assignToml(root, [...table, ...path], item);
      const consumed = i + reader.offset;
      const next = src.indexOf("\n", consumed);
      i = next === -1 ? src.length : next + 1;
    } else {
      i = lineEnd === -1 ? src.length : lineEnd + 1;
    }
  }
  return root;
}

async function codexCandidates() {
  const home = process.env.CODEX_HOME && process.env.CODEX_HOME.length > 0
    ? process.env.CODEX_HOME
    : join(homedir(), ".codex");
  let src;
  try {
    src = await readFile(join(home, "config.toml"), "utf8");
  } catch {
    return [];
  }
  const parsed = parseTomlSubset(src);
  const servers = parsed.mcp_servers;
  if (!isRecord(servers)) return [];
  const out = [];
  for (const [name, entry] of Object.entries(servers)) {
    const candidate = fromEntry("codex", name, entry);
    if (candidate) out.push(candidate);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Magpie: ~/.config/magpie/library.json (or $XDG_CONFIG_HOME / %APPDATA%)

function magpieLibraryPaths() {
  const paths = [];
  if (process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.length > 0) {
    paths.push(join(process.env.XDG_CONFIG_HOME, "magpie", "library.json"));
  }
  if (process.platform === "win32" && process.env.APPDATA && process.env.APPDATA.length > 0) {
    paths.push(join(process.env.APPDATA, "magpie", "library.json"));
  }
  paths.push(join(homedir(), ".config", "magpie", "library.json"));
  return [...new Set(paths)];
}

async function magpieCandidates() {
  for (const filePath of magpieLibraryPaths()) {
    let parsed;
    try {
      parsed = JSON.parse(await readFile(filePath, "utf8"));
    } catch {
      continue;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.mcp)) continue;
    const out = [];
    for (const entry of parsed.mcp) {
      if (!isRecord(entry) || typeof entry.name !== "string" || entry.name.trim().length === 0) continue;
      const candidate = fromEntry("magpie", entry.name.trim(), entry);
      if (candidate) out.push(candidate);
    }
    return out;
  }
  return [];
}

// ---------------------------------------------------------------------------
// Candidate classification, command splitting, and LaunchSpec construction

function isBceCandidate(candidate) {
  if (/bce/i.test(candidate.server) || /bce/i.test(candidate.label)) return true;
  if (candidate.transport === "stdio") {
    return [candidate.command, ...candidate.args].some((part) => /bce-tool/i.test(part));
  }
  if (candidate.transport === "http") {
    return /bce/i.test(candidate.url);
  }
  return false;
}

function isHubGatewayCandidate(candidate) {
  if (candidate.transport !== "http") return false;
  return (
    /magpie|hub|gateway/i.test(candidate.server) ||
    /magpie|hub|gateway/i.test(candidate.label) ||
    /\/mcp\/magpie\/hub\//i.test(candidate.url)
  );
}

export function splitCommandLine(line) {
  const out = [];
  let current = "";
  let quote = null;
  let started = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < line.length && (process.platform !== "win32" || line[i + 1] === '"')) {
      current += line[i + 1];
      i += 1;
      started = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) out.push(current);
      current = "";
      started = false;
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) out.push(current);
  return out;
}

function mentionsBceTool(command, args) {
  return [command, ...args].some((part) => /bce-tool/i.test(part));
}

function withNoBrowser(command, args) {
  if (!mentionsBceTool(command, args)) return args;
  return args.includes(NO_BROWSER_FLAG) ? args : [...args, NO_BROWSER_FLAG];
}

function toLaunchSpec(candidate) {
  if (candidate.transport === "stdio") {
    const args = withNoBrowser(candidate.command, candidate.args);
    const sortedEnv = Object.keys(candidate.env).sort().map((key) => [key, candidate.env[key]]);
    return {
      source: candidate.source,
      server: candidate.server,
      transport: "stdio",
      command: candidate.command,
      args,
      env: candidate.env,
      key: JSON.stringify(["stdio", candidate.command, args, sortedEnv]),
    };
  }
  const sortedHeaders = Object.keys(candidate.headers).sort().map((key) => [key, candidate.headers[key]]);
  return {
    source: candidate.source,
    server: candidate.server,
    transport: "http",
    url: candidate.url,
    headers: candidate.headers,
    key: JSON.stringify(["http", candidate.url, sortedHeaders]),
  };
}

/**
 * Resolve ordered BCE launch/connection candidates:
 * 1. Explicit custom command in settings (stdio)
 * 2. Named server from settings across PI-Desktop -> Claude -> Codex -> Magpie
 * 3. Auto-discovery:
 *    - Direct BCE entries in PI-Desktop (.agents/servers)
 *    - MCP Hub HTTP gateways in PI-Desktop (e.g. Magpie gateway)
 *    - Direct BCE entries in Claude Code -> Codex -> Magpie library.json
 *    - MCP Hub HTTP gateways in Claude Code -> Codex
 */
export async function resolveCandidates(settings, projectRoot, dataDir) {
  const custom = splitCommandLine(String(settings?.command ?? "").trim());
  if (custom.length > 0) {
    const [command, ...rest] = custom;
    const args = withNoBrowser(command, rest);
    return [{
      source: "settings",
      server: "settings",
      transport: "stdio",
      command,
      args,
      env: {},
      key: JSON.stringify(["stdio", command, args, []]),
    }];
  }

  const [piDesktop, claude, codex, magpie] = await Promise.all([
    piDesktopCandidates(projectRoot, dataDir),
    claudeCandidates(projectRoot),
    codexCandidates(),
    magpieCandidates(),
  ]);

  const wanted = String(settings?.server ?? "").trim();
  const ordered = [];
  if (wanted.length > 0) {
    const wantedLower = wanted.toLowerCase();
    for (const group of [piDesktop, claude, codex, magpie]) {
      for (const item of group) {
        if (item.server === wanted || item.label === wanted) ordered.push(item);
      }
    }
    if (ordered.length === 0) {
      for (const group of [piDesktop, claude, codex, magpie]) {
        for (const item of group) {
          if (item.server.toLowerCase() === wantedLower || item.label.toLowerCase() === wantedLower) {
            ordered.push(item);
          }
        }
      }
    }
  } else {
    ordered.push(
      ...piDesktop.filter(isBceCandidate),
      ...piDesktop.filter((item) => !isBceCandidate(item) && isHubGatewayCandidate(item)),
      ...claude.filter(isBceCandidate),
      ...codex.filter(isBceCandidate),
      ...magpie.filter(isBceCandidate),
      ...claude.filter((item) => !isBceCandidate(item) && isHubGatewayCandidate(item)),
      ...codex.filter((item) => !isBceCandidate(item) && isHubGatewayCandidate(item)),
    );
  }

  const specs = [];
  const seenKeys = new Set();
  for (const candidate of ordered) {
    const spec = toLaunchSpec(candidate);
    if (seenKeys.has(spec.key)) continue;
    seenKeys.add(spec.key);
    specs.push(spec);
  }
  return specs;
}

/** Walk up from `pi.plugin.getDataPath()` to locate PI-Desktop's data directory. */
export async function resolvePiDesktopDataDir(pluginDataPath) {
  const explicit = process.env.PI_DESKTOP_DATA_DIR?.trim();
  if (explicit) return explicit;
  if (typeof pluginDataPath !== "string" || pluginDataPath.trim().length === 0) return undefined;
  let current = resolve(pluginDataPath);
  for (let depth = 0; depth < 6; depth += 1) {
    for (const marker of [join("plugins", "registry.json"), join("agent-capabilities", "mcp.json")]) {
      try {
        await readFile(join(current, marker), "utf8");
        return current;
      } catch { /* try next marker */ }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// PATH widening for GUI-launched Electron processes (macOS/Linux)

let loginPathPromise;

function baseUserEnv() {
  const env = { ...process.env };
  const home = homedir();
  if (home) {
    if (process.platform === "win32") {
      if (!env.USERPROFILE) env.USERPROFILE = home;
    } else if (!env.HOME) {
      env.HOME = home;
    }
  }
  if (process.platform !== "win32" && !env.USER) {
    try {
      const name = userInfo().username;
      if (name) env.USER = name;
    } catch { /* ignore */ }
  }
  return env;
}

function readLoginShellPath() {
  if (process.platform === "win32") return Promise.resolve("");
  const env = baseUserEnv();
  const shell = env.SHELL && env.SHELL.length > 0 ? env.SHELL : "/bin/zsh";
  return new Promise((resolvePath) => {
    execFile(
      shell,
      ["-ilc", 'printf "__DSHBCE__%s__DSHBCE__" "$PATH"'],
      { env, timeout: 5_000, maxBuffer: 256 * 1024 },
      (error, stdout) => {
        if (error) {
          resolvePath("");
          return;
        }
        const match = /__DSHBCE__(.*?)__DSHBCE__/s.exec(String(stdout));
        resolvePath(match ? match[1] : "");
      },
    );
  });
}

function commonDirs() {
  if (process.platform === "win32") return [];
  const home = homedir();
  return [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    join(home, ".local", "bin"),
    join(home, ".volta", "bin"),
    join(home, ".bun", "bin"),
    join(home, "Library", "pnpm"),
  ];
}

export async function childEnv(spec) {
  loginPathPromise ??= readLoginShellPath();
  const shellPath = await loginPathPromise;
  const base = baseUserEnv();
  const pathKey = Object.keys(base).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const parts = [
    ...(spec.env?.[pathKey] ?? "").split(delimiter),
    ...(base[pathKey] ?? "").split(delimiter),
    ...shellPath.split(delimiter),
    ...commonDirs(),
  ].filter((part) => part.length > 0);
  const merged = [...new Set(parts)].join(delimiter);
  return { ...base, ...(spec.env ?? {}), [pathKey]: merged };
}

// ---------------------------------------------------------------------------
// Secret redaction

function collectUrlSecrets(rawUrl, out) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) out.push(parsed.password);
    for (const [key, value] of parsed.searchParams.entries()) {
      if (SECRET_NAME.test(key)) out.push(value);
    }
  } catch { /* ignore invalid URL */ }
}

function collectSecretValue(value, out) {
  if (typeof value !== "string") return;
  out.push(value);
  const authMatch = /^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(value.trim());
  if (authMatch && authMatch[1]) out.push(authMatch[1].trim());
}

export function secretsOf(spec) {
  const out = [];
  if (spec.transport === "stdio") {
    spec.args.forEach((arg, index) => {
      const eq = arg.indexOf("=");
      if (arg.startsWith("-") && eq > 0 && SECRET_NAME.test(arg.slice(0, eq))) {
        collectSecretValue(arg.slice(eq + 1), out);
      } else if (arg.startsWith("-") && SECRET_NAME.test(arg) && index + 1 < spec.args.length) {
        collectSecretValue(spec.args[index + 1], out);
      }
      if (/^https?:\/\//i.test(arg)) collectUrlSecrets(arg, out);
    });
    for (const [key, value] of Object.entries(spec.env)) {
      if (SECRET_NAME.test(key)) collectSecretValue(value, out);
    }
  } else if (spec.transport === "http") {
    for (const [key, value] of Object.entries(spec.headers)) {
      if (SECRET_NAME.test(key)) collectSecretValue(value, out);
    }
    collectUrlSecrets(spec.url, out);
  }
  return [...new Set(out.filter((item) => typeof item === "string" && item.length >= 4))];
}

export function redact(text, secrets) {
  let out = String(text ?? "");
  for (const secret of secrets) out = out.split(secret).join("***");
  return out;
}

export function describeLaunch(spec) {
  if (spec.transport === "http") {
    return redact(spec.url, secretsOf(spec));
  }
  const quote = (part) => (/[\s"']/.test(part) ? JSON.stringify(part) : part);
  return redact([spec.command, ...spec.args].map(quote).join(" "), secretsOf(spec));
}
