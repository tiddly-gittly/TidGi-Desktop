# MCP in TidGi Desktop

## Agent tool names

`mcpClient` is a settings group, not a callable tool. After `tools/list`, the desktop agent uses the same names for native calls and `tools.call()` in scripts:

| Connection | MCP wire name | Agent tool name |
| --- | --- | --- |
| This app's MCP server | `ui-snapshot` | `tidgi-ui-snapshot` |
| External HTTP or stdio | `ui-snapshot` | `mcp-server-ui-snapshot` |
| External HTTP or stdio | `tidgi-ui-snapshot` | `mcp-server-tidgi-ui-snapshot` |
| External HTTP or stdio | `read_file` | `mcp-server-read_file` |

Desktop defaults to `useHostServer: true`, which follows the app's enabled state, port and token. If the app server is off, no host tools are registered. For legacy `memeloop:` profiles without this flag, only the original `http://127.0.0.1:38385/mcp` configuration without a command follows the app. Set `useHostServer: false` to treat even that endpoint as external. A tool's name never identifies its server.

Only names registered on the current connection can be called. The agent checks approval before sending the exact original name to `tools/call`; reconnecting cannot transfer a pending approval.

Saved exclusions such as `mcp-ui_snapshot` and `mcp-server-ui-snapshot` also block `tidgi-ui-snapshot`. Old approval deny patterns still apply, but allow patterns must match the current name. The old names are not callable aliases for the host tool.

Direct MCP clients such as [VS Code](McpVsCodeSetup.md) still use `ui-snapshot`, not `tidgi-ui-snapshot`.

## Chrome DevTools quick start

This repo ships a ready-to-use [chrome-devtools-mcp](https://github.com/ChromeDevTools/mcp) config at `.vscode/mcp.json` that points to `http://localhost:9222`.

### Prerequisites

- Install deps: `pnpm install`
- Ensure no other Chrome is occupying `9222` (close Chrome if needed)

### Start Electron with DevTools port

- Run `pnpm run start:dev` (check active terminal see if it is already running)
- Enable the TidGi MCP server from **Settings → Developer Tools** when needed
- Ports: `9222` for Chrome DevTools (renderer), `9229` for Node Inspector (main process)

### Connect from VS Code MCP

- Open Command Palette → `MCP: Start Servers` (uses `.vscode/mcp.json`)
- The Chrome MCP server will attach to `http://localhost:9222`
- Use `list_pages` to see all open windows/pages (including main app and preference windows)
- Use `select_page` with page index to switch between different windows
- Use `take_snapshot` to inspect the current page's UI elements
- Use `close_page` to close a specific window

### Troubleshooting

- If browser pages do not show, app main window react part is shown, but wiki browser view is white or not shown: Seems it is not working with browser view.
- If you see `Debugger listening on ws://127.0.0.1:9229/...`, that is the main-process Node inspector; keep using `9222` for renderer DevTools
- Multiple windows (e.g., preferences dialog) appear as separate pages in `list_pages` — use `select_page` to switch context
