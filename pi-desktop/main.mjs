// PI-Desktop plugin entry for BCE Prompt Enhance (`dsh.bce`).
//
// Uses the native `composerTransforms` contract (`composer.transform` permission)
// so PI-Desktop handles one-click async replacement, inline @file-reference
// preservation, stale-draft guard, spinner, and one-step undo natively.

import { resolvePiDesktopDataDir } from "./lib/launch.mjs";
import { BceService } from "./lib/service.mjs";

const DETECT_COMMAND_ID = "dsh.bce.detect";

const MESSAGES = {
  en: {
    empty: "Enter a prompt first.",
    noWorkspace: "Open a local project first.",
    remoteWorkspace: "Remote SSH projects are not supported by local bce-tool indexing.",
    mcpMissing: "BCE MCP was not found. Add bce-tool in PI-Desktop MCP, Magpie, Claude Code, or Codex, or set a custom command in plugin settings.",
    mcpMissingNamed: (name) => `MCP server "${name}" was not found in PI-Desktop, Claude Code, Codex, or Magpie config.`,
    launchFailed: "Could not start or connect to BCE MCP.",
    notGit: "This folder is not a Git repository. Add --allow-non-git to bce-tool to index non-Git folders.",
    tooLarge: "This project is too large to index. Trim it with .gitignore or .bceignore.",
    indexFailed: "Workspace indexing failed.",
    indexTimeout: "Indexing used up the 90s limit shared with enhancement.",
    timeout: "Timed out (90s). Confirm --no-webbrowser-enhance-prompt is set, or switch to a faster enhancement model in BCE.",
    upstream: "Prompt enhancement failed.",
    noIndex: "Enhanced without a fresh index (search_context was not found).",
    detectFound: (info, fallbackCount) =>
      `Detected (${info.source} · ${info.server} · ${info.transport}): ${info.target}` +
      (fallbackCount > 0 ? ` (+${fallbackCount} fallback)` : ""),
  },
  zh: {
    empty: "请先输入提示词。",
    noWorkspace: "请先打开一个本地项目。",
    remoteWorkspace: "当前为 SSH 远程项目，bce-tool 仅支持本地工作区索引。",
    mcpMissing: "未检测到 BCE MCP。请在 PI-Desktop MCP、Magpie、Claude Code 或 Codex 中配置 bce-tool（或 Magpie 网关），或在插件设置中填写启动命令。",
    mcpMissingNamed: (name) => `在 PI-Desktop、Claude Code、Codex 与 Magpie 配置中均未找到名为「${name}」的 MCP 服务。`,
    launchFailed: "无法启动或连接 BCE MCP。",
    notGit: "当前目录不是 Git 仓库。如需索引非 Git 目录，请给 bce-tool 加上 --allow-non-git。",
    tooLarge: "项目过大，无法索引。请用 .gitignore 或 .bceignore 排除大目录后再试。",
    indexFailed: "工作区索引失败。",
    indexTimeout: "索引用尽了与增强共用的 90 秒。",
    timeout: "已超时（90 秒）。请确认已配置 --no-webbrowser-enhance-prompt，或在 BCE 中换用更快的增强模型。",
    upstream: "提示词增强失败。",
    noIndex: "已增强，但未做索引（未找到 search_context）。",
    detectFound: (info, fallbackCount) =>
      `已检测到（${info.source} · ${info.server} · ${info.transport}）：${info.target}` +
      (fallbackCount > 0 ? `（另有 ${fallbackCount} 个兜底源）` : ""),
  },
};

async function getLang() {
  try {
    const appearance = await pi.app?.getAppearance?.();
    const locale = typeof appearance?.locale === "string"
      ? appearance.locale
      : typeof pi.app?.getLocale === "function"
        ? await pi.app.getLocale()
        : "";
    return typeof locale === "string" && locale.trim().toLowerCase().startsWith("zh") ? "zh" : "en";
  } catch {
    return "en";
  }
}

function formatFailure(lang, code, detail) {
  const table = MESSAGES[lang] ?? MESSAGES.en;
  switch (code) {
    case "empty_prompt": return table.empty;
    case "no_workspace": return table.noWorkspace;
    case "remote_workspace": return table.remoteWorkspace;
    case "mcp_missing": return table.mcpMissing;
    case "not_git": return table.notGit;
    case "too_large": return table.tooLarge;
    case "index_timeout": return table.indexTimeout;
    case "timeout": return table.timeout;
    case "launch_failed": return detail ? `${table.launchFailed} ${detail}` : table.launchFailed;
    case "index_failed": return detail ? `${table.indexFailed} ${detail}` : table.indexFailed;
    default: return detail ? `${table.upstream} ${detail}` : table.upstream;
  }
}

let cachedDataDir;
async function getDataDir() {
  if (cachedDataDir !== undefined) return cachedDataDir;
  try {
    const pluginDataPath = await pi.plugin.getDataPath();
    cachedDataDir = await resolvePiDesktopDataDir(pluginDataPath);
  } catch {
    cachedDataDir = undefined;
  }
  return cachedDataDir;
}

const service = new BceService(
  () => pi.plugin.getSettings(),
  () => getDataDir(),
);

async function resolveProjectRoot() {
  let active = null;
  try {
    active = await pi.session.getActive();
  } catch { /* fall back to workspace */ }
  const sessionPath = typeof active?.projectPath === "string" ? active.projectPath.trim() : "";
  if (sessionPath.length > 0) {
    if (sessionPath.startsWith("remote-project:")) return { ok: false, code: "remote_workspace" };
    return { ok: true, path: sessionPath };
  }

  let workspace = null;
  try {
    workspace = await pi.workspace.get();
  } catch { /* ignore */ }
  if (workspace?.remote) return { ok: false, code: "remote_workspace" };
  const workspacePath = typeof workspace?.path === "string" ? workspace.path.trim() : "";
  if (workspacePath.startsWith("remote-project:")) return { ok: false, code: "remote_workspace" };
  if (workspacePath.length > 0) return { ok: true, path: workspacePath };
  return { ok: false, code: "no_workspace" };
}

function onSettingsChanged() {
  service.reset();
}

export async function onLoad() {
  pi.events.on("plugin:settingsChanged", onSettingsChanged);
  await pi.commands.register({
    id: DETECT_COMMAND_ID,
    title: "BCE: Check detected MCP server",
    keywords: ["bce", "mcp", "enhance", "magpie", "检测", "提示词增强"],
    category: "BCE",
    run: async () => {
      const lang = await getLang();
      const root = await resolveProjectRoot();
      const detected = await service.detect(root.ok ? root.path : undefined);
      if (detected.ok) {
        await pi.ui.showToast(
          MESSAGES[lang].detectFound(detected.primary, detected.fallbackCount),
          "info",
        );
      } else {
        const message = detected.named
          ? MESSAGES[lang].mcpMissingNamed(detected.named)
          : MESSAGES[lang].mcpMissing;
        await pi.ui.showToast(message, "warn");
      }
    },
  });
}

export async function onUnload() {
  pi.events.off("plugin:settingsChanged", onSettingsChanged);
  try {
    await pi.commands.unregister(DETECT_COMMAND_ID);
  } catch { /* ignore on unload */ }
  await service.dispose();
}

export async function onComposerTransform(input) {
  if (typeof input?.id === "string" && input.id.length > 0 && input.id !== "enhance") {
    throw new Error(`Unknown composer transform: ${input.id}`);
  }
  const lang = await getLang();
  const prompt = typeof input?.text === "string" ? input.text.replace(/\uFFFC/g, "").trim() : "";
  if (prompt.length === 0) {
    throw new Error(MESSAGES[lang].empty);
  }
  const root = await resolveProjectRoot();
  if (!root.ok) {
    throw new Error(formatFailure(lang, root.code));
  }
  const result = await service.enhance(root.path, prompt);
  if (!result.ok) {
    throw new Error(formatFailure(lang, result.code, result.message));
  }
  if (result.warning === "no_index") {
    void pi.ui.showToast(MESSAGES[lang].noIndex, "warn").catch(() => undefined);
  }
  return result.text;
}

export default {
  onLoad,
  onUnload,
  onComposerTransform,
};
