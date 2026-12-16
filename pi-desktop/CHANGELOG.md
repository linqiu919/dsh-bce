# Changelog

## 0.1.0 - 2026-12-16

- Initial PI-Desktop release (`dsh.bce`) using the native `composerTransforms` contract (`composer.transform` permission).
- Zero-dependency `stdio` and Streamable `http` MCP clients supporting `tools/list` pagination, multi-line SSE responses, and automatic reconnect on HTTP `404`/`410` session expiry.
- Multi-source MCP discovery with ordered fallback across PI-Desktop (`.agents/servers/*.json` + `agent-capabilities/mcp.json`), Claude Code (`~/.claude.json`), Codex (`~/.codex/config.toml`), and Magpie (`~/.config/magpie/library.json`), supporting direct, prefixed (`bce__*`), and Magpie MCP Hub on-demand (`find_tools` + `call_tool`) modes.
- Added `BCE: Check detected MCP server` (`dsh.bce.detect`) command, `server` / `command` settings, bilingual (`en` / `zh-CN`) error & toast localization, Windows `.cmd`/`npx` spawn support, and automatic secret redaction.
