# datacenter-mcp

An MCP server that reads an installed copy of [Data Center](https://store.steampowered.com/app/4170200/Data_Center) and exposes its data to an AI assistant. It is meant for writing mods and for keeping community tools such as DC-Tools in step with the game.

It works offline from the files on disk. The game does not need to be running.

## Tools

| Tool | What it returns |
|---|---|
| `game_info` | Install folder, Steam build id, last update, MelonLoader version and mods, mods the game loads by itself (Workshop items included), data files, saves folder |
| `search_text` | The game's own text in any shipped language: labels, objectives, tutorials, service requests |
| `shop_items` | Shop catalogue with each item's price, the XP it needs, its type, its end of life and the GUID saves know it by |
| `customers` | Customers with required IOPS per server type, reputation needed, difficulty and the fine per hour of downtime |
| `search_code_names` | The game's classes with field types, method signatures and enum values, or bare names from the IL2CPP metadata |
| `search_code_strings` | String literals compiled into the game: log messages, file names, format strings |
| `hardware` | Devices decoded from their prefabs: server IOPS and size, the ports of each network device, SFP modules, storage hardware, the rack |
| `asset_objects` | Which script classes sit on which objects in a Unity asset file |
| `search_asset_strings` | Readable strings in a Unity asset file, for prefab and object names |
| `list_saves` | Save files, newest first |
| `save_summary` | One save's name, version, coins, XP, reputation, how many servers, switches, cables and other objects it holds, and the fields the game serialized |
| `save_objects` | The objects of one class stored in a save, with their values: servers, switches, cables, customer bases, storage devices and so on |
| `melon_log` | The end of `MelonLoader/Latest.log`, or only the lines that match a pattern |
| `export_dc_tools_data` | Everything DC-Tools takes from the game in one object: customers, shop, devices, storage rules, service request rules, the building (floors, DMZ, Designer Room), shop item GUIDs, wall ids |

## Install

Needs Node 20 or newer.

```bash
npm install
npm test
```

`npm run export` prints the same data as `export_dc_tools_data` as JSON, for scripts that do not speak MCP.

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

The server never writes to the game folder or the saves folder. Tools take an asset name from a fixed list or a bare save file name, never a path. Indexes of the larger files are cached in `datacenter-mcp-cache`, under `%LOCALAPPDATA%` on Windows and `~/.cache` elsewhere, and rebuilt when the game or this server updates.

## Limits

- Data is decoded from the shipped files by layout, checked against known in-game values in `test/`. A game update can move things; run `npm test` after one.
- Each customer has a stored `sla` percentage. The server returns it, but what the game does with it is not known.
- Saves are read in full, but none of the saves used for testing holds a router or a firewall, so `save_summary` and `save_objects` are unchecked on those.
- In `hardware`, IOPS and Gbit/s figures are worked out from stored speed values with two factors that match the shop's own wording but are not read from the files. The result lists them under `inferred`.
- `asset_objects` says which script sits on which object. It does not decode the stored fields.
- Server and switch shop entries have no display name in the files, only their asset key.
- `search_code_names` reads signatures from `MelonLoader/Il2CppAssemblies/Assembly-CSharp.dll`, which MelonLoader writes the first time the game runs with it and again after a game update. Without that file it falls back to bare names. It shows declarations only: no method bodies, visibility or attributes.
- The subnet size of a customer's app is not in the game files. Saves show it follows the app's requirement: /28 up to 50,000 IOPS, /27 up to 140,000, /26 up to 280,000, /25 up to 600,000 and /24 above.

## Live bridge (experimental)

`bridge/` is a MelonLoader mod that connects this server to the running game. It can read the game, and, if you switch that on, play it: with no mouse, no keyboard and no window focus, so the game can sit behind your other windows.

Tools that read:

| Tool | What it returns |
|---|---|
| `live_status` | Whether the game answers, with its version, current scene and whether control is on |
| `live_find_objects` | GameObjects in the loaded scenes, found by name, by attached script or by distance from a point |
| `live_inspect_object` | One object in detail: where it sits, plus every component's fields with their current values |
| `live_screenshot` | A picture of what the game is showing, menus included |

Tools that act (off until you allow it, see below):

| Tool | What it does |
|---|---|
| `live_call` | Runs one of the game's own methods, the way its buttons and key presses do |
| `live_set_field` | Sets one field of a component or of a game class |
| `live_player` | Teleports the player, turns the view, or walks through the game's own movement |
| `live_load_save` | Loads a save by file name through the game's menus |

Build it against your game folder, then copy the DLL into the game's `Mods` folder and start the game:

```bash
dotnet build bridge -c Release -p:GameDir="/path/to/Data Center"
cp bridge/bin/Release/DataCenterMcpBridge.dll "/path/to/Data Center/Mods/"
```

Data Center 1.2 runs on Unity 6000.6, which needs MelonLoader 0.7.4 or newer.

### Letting it play

Control is off by default. To switch it on, close the game, add this to `UserData/MelonPreferences.cfg` in the game folder, and start the game again:

```ini
[DataCenterMcpBridge]
AllowControl = true
```

With control on, the mod also tells the game to keep running when its window loses focus.

How an agent plays: it finds an object with `live_find_objects`, then calls the method the game itself would call. Everything the player can click derives from the game's `Interact` class, so `InteractOnClick` on a wall opens its buy prompt, on a boxed rack picks it up, and on a rack position mounts the item in hand. Menus are plain methods as well, for example `MainMenu.NewGame`, `ComputerShop.ButtonCheckOut` and `SaveSystem.SaveGame`. `search_code_names` lists them all.

Your saves: the game replaces its autosave every few minutes, also while an agent plays. Have the agent call `MainGameManager.SetAutoSaveEnabled` with `false` first, or let it play in a save made for the purpose. Nothing is written unless the game itself saves.

### What the mod allows

- It listens on 127.0.0.1 only, on a random port.
- Every request needs a token that the mod writes to `UserData/datacenter-mcp-bridge.json` when the game starts.
- Requests from web pages are refused.
- Reading is a GET. Acting is a POST with a JSON body, refused unless `AllowControl` is set.
- Calls by class name reach the game's own classes only, not the system libraries.

### Tested

- The mod's network and token rules: `dotnet run --project bridge-test`.
- This server's side of the conversation: `npm test`.
- In the game (1.2.1, MelonLoader 0.7.5), with the window unfocused throughout: starting a new game, saving it, loading a save by name, buying walls, walking from the ground floor up the ramp to the second floor, and ordering, mounting and saving a rack in the Designer Room.

Not tried: co-op sessions, and a minimised window (it draws nothing, so `live_screenshot` has no picture to take).

Paths: siblings often share a name (every wall is called `wall`), so the second one is written `wall[1]`, the third `wall[2]`.

Starting the game from a script: Steam may stop at its launch option dialog. Running `Data Center.exe` directly works when a file `steam_appid.txt` holding `4170200` sits next to it.

Unofficial. Not affiliated with Waseku.
