# datacenter-mcp

An MCP server that reads an installed copy of [Data Center](https://store.steampowered.com/app/4170200/Data_Center) and exposes its data to an AI assistant. It is meant for writing mods and for keeping community tools such as DC-Tools in step with the game.

It works offline from the files on disk. The game does not need to be running.

## Tools

| Tool | What it returns |
|---|---|
| `game_info` | Install folder, Steam build id, last update, MelonLoader and mods, data files, saves folder |
| `search_text` | The game's own text in any shipped language: labels, objectives, tutorials, service requests |
| `shop_items` | Shop catalogue with each item's price and the XP it needs |
| `customers` | Customers with required IOPS per server type and reputation needed |
| `search_code_names` | Class, method and field names from the IL2CPP metadata |
| `search_asset_strings` | Readable strings in a Unity asset file, for prefab and object names |
| `list_saves` | Save files, newest first |
| `save_summary` | One save's name, version, coins, XP, reputation, and the fields the game serialized |
| `melon_log` | The end of `MelonLoader/Latest.log` |
| `export_dc_tools_data` | Customers and prices in the shapes DC-Tools uses |

## Install

Needs Node 20 or newer.

```bash
npm install
npm test
```

Register it with Claude Code:

```bash
claude mcp add datacenter -- node /path/to/datacenter-mcp/src/index.js
```

Or add it to a project's `.mcp.json`:

```json
{
  "mcpServers": {
    "datacenter": {
      "command": "node",
      "args": ["/path/to/datacenter-mcp/src/index.js"]
    }
  }
}
```

## Finding the game

The server looks up Steam's library folders and finds app 4170200 by itself. Set these if it cannot, or to point at another copy:

| Variable | Meaning |
|---|---|
| `DATACENTER_DIR` | The game folder, the one that contains `Data Center_Data` |
| `DATACENTER_SAVES` | The saves folder |

## Read-only

The server never writes to the game folder or the saves folder. Tools take an asset name from a fixed list or a bare save file name, never a path. Indexes of the larger files are cached in the system temp folder under `datacenter-mcp-cache` and rebuilt when the game updates.

## Limits

- Data is decoded from the shipped files by layout, checked against known in-game values in `test/`. A game update can move things; run `npm test` after one.
- Some stored fields are not understood yet and are returned as `unknown*`.
- Server and switch shop entries have no display name in the files, only their asset key.
- `search_code_names` gives names only. For signatures, use the assemblies MelonLoader generates.
- Customer subnet sizes and customer base types are not decoded.

## Not included yet

A live bridge into the running game. The natural next step is a MelonLoader mod that exposes the running game to this server, so tools can inspect objects and run code in-game.

Unofficial. Not affiliated with Waseku.
