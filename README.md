# `@berryae/mcp` — Official BerryAE Local MCP Server

Official Model Context Protocol (MCP) server for **[BerryAE](https://berryae.com)** — search, inspect, and atomically download commercial AI stock videos alongside zero-Vision-token Twin `.JSON` sidecars (`berryae.sidecar.v1`) directly from Claude Desktop, Claude Code, Cursor, VS Code, Windsurf, and any MCP-compatible agent.

- **Official MCP Registry ID:** `io.github.berryae/mcp`
- **npm Package:** `https://www.npmjs.com/package/@berryae/mcp`
- **Developer Docs:** `https://berryae.com/docs`
- **Official CLI (`@berryae/cli`):** `https://www.npmjs.com/package/@berryae/cli`
- **Generate API Key:** `https://berryae.com/account#api-keys`

---

## Requirements

- **Node.js `>= 20.0.0`**
- **API Key (optional for browsing):** `berryae_categories`, `berryae_search`, and `berryae_inspect` work out-of-the-box without authentication. Set `BERRYAE_API_KEY` (or log in once with `@berryae/cli` via `berryae auth login`) to check quota (`berryae_whoami`), filter previously downloaded clips, and download master `.mp4` + `.json` assets (`berryae_download`).

---

## Quick Setup

### Claude Code
```bash
claude mcp add berryae -e BERRYAE_API_KEY="berryae_live_YOUR_API_KEY" -- npx -y @berryae/mcp
```

### Claude Desktop (`claude_desktop_config.json`)
```json
{
  "mcpServers": {
    "berryae": {
      "command": "npx",
      "args": ["-y", "@berryae/mcp"],
      "env": {
        "BERRYAE_API_KEY": "berryae_live_YOUR_API_KEY",
        "BERRYAE_OUT_DIR": "/path/to/your/clips"
      }
    }
  }
}
```

### Cursor (`.cursor/mcp.json`)
```json
{
  "mcpServers": {
    "berryae": {
      "command": "npx",
      "args": ["-y", "@berryae/mcp"],
      "env": {
        "BERRYAE_API_KEY": "berryae_live_YOUR_API_KEY",
        "BERRYAE_OUT_DIR": "./clips"
      }
    }
  }
}
```

### VS Code / Windsurf (`mcp.json`)
```json
{
  "servers": {
    "berryae": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@berryae/mcp"],
      "env": {
        "BERRYAE_API_KEY": "${input:berryae_api_key}",
        "BERRYAE_OUT_DIR": "${workspaceFolder}/clips"
      }
    }
  },
  "inputs": [
    {
      "id": "berryae_api_key",
      "type": "promptString",
      "description": "BerryAE API key (berryae_live_...)",
      "password": true
    }
  ]
}
```

---

## Environment Variables & Shared CLI Auth

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `BERRYAE_API_KEY` | No (required for downloads & `whoami`) | Fallback: `~/.berryae/config.json` | Personal API key from [berryae.com/account#api-keys](https://berryae.com/account#api-keys). Automatically shares auth if you ran `berryae auth login`. |
| `BERRYAE_OUT_DIR` | No | Current working directory | Default local folder where `berryae_download` writes `.mp4` and `.json` files. |
| `BERRYAE_BASE_URL` | No | `https://berryae.com` | Override API base URL (`https://` required; `http://` allowed only for `localhost` / `127.0.0.1`). |

---

## Registered MCP Tools

| Tool | Read-Only | Auth | Description |
| --- | --- | --- | --- |
| `berryae_categories` | Yes | Optional | Lists all 30 zero-overlap Easy Categories, live catalog clip counts, Free Tier pool size, and resolution/aspect breakdowns (`include_canonical: true` adds all 74 canonical `category_1` slugs). |
| `berryae_search` | Yes | Optional | Multilingual hybrid AI semantic + keyword search with Easy Category, canonical category, resolution (`720p`/`1080p`/`1440p`/`2k`/`4k`), aspect ratio (`9:16`/`16:9`), `free_only`, and `exclude_downloaded` filters. |
| `berryae_inspect` | Yes | Optional | Inspects a single clip by UUID, `short_id`, or `canonical_stem` and returns full technical specs, cinematography, 5-level taxonomy, and `berryae.sidecar.v1` JSON (`include_sidecar: true` by default). |
| `berryae_whoami` | Yes | Required | Returns active pass tier, remaining annual video credits, pass expiry, and rolling 24h/72h fair-use headroom (never exposes email or raw key). |
| `berryae_download` | No | Required (`dry_run: false`) | Downloads 1–10 clips atomically (`.part` → `.mp4` + `berryae.sidecar.v1` `.json`) using JIT 60s signed URLs, path-traversal guards, `skip_existing`, and strictly read-only `dry_run: true` pre-flights (0 credits spent). |

---

## Security & `stdio` Hygiene

- **Zero `stdout` pollution:** All server diagnostics are written strictly to `stderr`; `stdout` carries MCP JSON-RPC frames only.
- **No secret echoing:** API keys are sent only in `Authorization: Bearer ...` headers over HTTPS and are never logged or returned in tool outputs.
- **Path-traversal protection:** Output filenames are sanitized and strictly verified to remain inside `output_dir`.
- **Atomic writes:** Downloads stream to `*.part` temporary files and rename atomically on completion.

---

## License

MIT — see [`LICENSE`](LICENSE). Commercial video assets and Twin `.JSON` metadata remain governed by the BerryAE Terms of Service & Commercial EULA at https://berryae.com/legal/eula.
