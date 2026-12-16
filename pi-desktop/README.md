# BCE Prompt Enhance (`dsh.bce`)

Context-aware prompt enhancement for PI-Desktop, powered by your configured **Better Context Engine (BCE)** MCP server (`search_context` + `enhance_prompt`).

复用已配置的 **Better Context Engine（BCE）** MCP 服务，在 PI-Desktop 输入框中一键增量索引当前本地项目并改写提示词。

## Features / 功能特性

- **One-click native composer transform / 一键原生增强**：Integrates via PI-Desktop's native `composerTransforms` (`composer.transform` permission only) with automatic draft replacement, `@` file-reference preservation, stale-draft guard, and one-step undo.
- **Zero duplicate credentials / 零重复配置**：Automatically reuses your existing BCE MCP configuration without storing or persisting your BCE token.
- **Multi-source & Magpie MCP Hub compatible / 多源与 Magpie 网关兼容**：Supports both `stdio` (`bce-tool`) and Streamable `http` gateways (including Magpie MCP Hub full-exposure `bce__*` and on-demand `find_tools` + `call_tool` modes).
- **Zero runtime dependencies / 零外部依赖**：Pure ESM Node modules with built-in stdio and Streamable HTTP MCP clients, automatic idle cleanup (10 min), and 90s shared timeout.

## Requirements / 环境要求

- **PI-Desktop**: `>= 0.25.0-beta.2`
- **BCE MCP**: A configured `bce-tool` MCP server (standalone or behind Magpie MCP Hub)
  - For `stdio` entries, `--no-webbrowser-enhance-prompt` is appended automatically by the plugin.
  - For Streamable `http` gateways (e.g. Magpie MCP Hub), make sure the gateway's `bce` args include `--no-webbrowser-enhance-prompt`.
  - For non-Git folders, add `--allow-non-git` to your `bce-tool` arguments.

## MCP Discovery Order / MCP 自动发现顺序

Because PI-Desktop does not expose a host API for plugins to call user-configured MCP servers directly, this plugin discovers and falls back across your existing local MCP configurations in order:

1. **Plugin settings custom command** (`command`) — stdio `bce-tool`
2. **PI-Desktop user MCP servers** (`<project>/.agents/servers/*.json`, then `~/.agents/servers/*.json`, honoring `<dataDir>/agent-capabilities/mcp.json`) — direct `bce` entries first, then MCP Hub HTTP gateways
3. **Claude Code / Codex / Magpie** (`~/.claude.json`, `~/.codex/config.toml`, `~/.config/magpie/library.json`) — direct `bce` entries first, then HTTP gateways as fallback

## Commands / 命令

| Command ID | Title | Description |
| :--- | :--- | :--- |
| `dsh.bce.detect` | `BCE: Check detected MCP server` | Shows which MCP source (`pi-desktop`, `claude`, `codex`, `magpie`, or `settings`), transport (`stdio` / `http`), and redacted command/URL will be used. |

## Settings / 插件设置

| Key | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `server` | `string` | `""` | Optional. Specific MCP server id/name to pick across PI-Desktop, Claude Code, Codex, and Magpie configs. Leave empty for automatic discovery. |
| `command` | `string` | `""` | Optional. Full custom stdio command line (e.g. `npx -y bce-tool --base-url ... --token ...`). Leave empty to reuse your existing MCP config without duplicating tokens. |

## Permissions & External Services / 权限与外部服务说明

- **Declared permission**: `composer.transform` (medium risk) — runs `onComposerTransform` only when you explicitly click **Enhance prompt with BCE** / **用 BCE 增强提示词** in the composer.
- **Local files read**: Reads your existing local MCP configuration files (`.agents/servers/*.json`, `~/.claude.json`, `~/.codex/config.toml`, `~/.config/magpie/library.json`) strictly to locate your `bce-tool` launch command or local MCP Hub endpoint.
- **External service**: Communicates only with the BCE MCP server / MCP Hub endpoint you already configured (invoking `search_context` and `enhance_prompt`).
- **Privacy & redaction**: Tokens, API keys, and Authorization headers are never persisted by this plugin and are automatically redacted (`***`) from error messages, logs, and detection toasts.

## Usage / 使用方法

1. Open a local project in PI-Desktop.
2. Run **BCE: Check detected MCP server** from the command palette to verify detection.
3. Type a prompt in the composer and click the **Enhance prompt with BCE** (**用 BCE 增强提示词**) button next to the send button.
4. Use PI-Desktop's native undo button to restore the original draft if needed.

> Tip: If you only want BCE prompt enhancement and want to hide PI-Desktop's built-in enhance button, you can disable prompt enhancement in PI-Desktop's **Official Enhancements** settings.

## License

[MIT](LICENSE)
