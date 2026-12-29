#!/usr/bin/env node
// MCP server (stdio) exposing the installed Data Center game's data, text, code names and saves. The offline tools
// only read. The live tools can also act in the running game, when the player has switched that on in the bridge mod.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { gameInfo, melonLog } from './game.js'
import { assetObjects, assetStrings, codeNames, codeStrings, customers, dcToolsExport, gameDeclarations, hardwareTable, localization, search, shopCatalogue } from './data.js'
import { listSaves, saveObjects, saveSummary } from './saves.js'
import { live, loadSave } from './live.js'

const server = new McpServer({ name: 'datacenter', version: '0.1.0' })

const limit = z.number().int().min(1).max(300).default(50).describe('Maximum results to return (1-300)')
const pattern = z.string().min(1).max(200).describe('Regular expression, case-insensitive. A search that takes more than 2 seconds is stopped with an error')

// An answer with an `image` member ({ data, mimeType }) sends that as a picture, next to the rest as JSON.
function tool(name, description, inputSchema, run, readOnly = true) {
  server.registerTool(name, { description, inputSchema, annotations: { readOnlyHint: readOnly } }, async (args) => {
    try {
      const answer = await run(args)
      if (!answer?.image) return { content: [{ type: 'text', text: JSON.stringify(answer) }] }
      const { image, ...rest } = answer
      return { content: [{ type: 'image', ...image }, { type: 'text', text: JSON.stringify(rest) }] }
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: e.message }] }
    }
  })
}

tool('game_info',
  'Where Data Center is installed, its Steam build id and last update, whether MelonLoader is present and its version as of the last run, the contents of the MelonLoader Mods folder, `nativeMods` (folders the game\'s own mod loader reads from Data Center_Data/StreamingAssets/Mods, Steam Workshop items included, with the mod name from config.json), the data files with sizes, and the saves folder.',
  {}, () => gameInfo())

tool('search_text',
  'Search the game\'s own text (UI labels, objectives, tutorials, service request wording) in one language. Pass `uid` for one exact entry in full, or `query` to search. The search covers each entry\'s text and its translator comment (e.g. "Tutorial", "SR long desc subnet"); with `regex`, ^ and $ anchor at the start and end of either. Text keeps the game\'s rich-text tags and literal \\n sequences.',
  {
    query: z.string().min(1).max(200).optional().describe('Text to look for (plain substring unless `regex` is true)'),
    uid: z.number().int().optional().describe('Exact text id; returns the full entry'),
    language: z.string().max(60).default('English').describe('Language table, e.g. English, German, French'),
    regex: z.boolean().default(false).describe('Treat `query` as a regular expression'),
    max_chars: z.number().int().min(50).max(20000).default(600).describe('Cut each returned text to this many characters'),
    limit,
  },
  ({ query, uid, language, regex, max_chars, limit }) => {
    const tables = localization()
    const key = Object.keys(tables).find((k) => k.toLowerCase() === language.toLowerCase())
    if (!key) throw new Error(`Unknown language "${language}". Available: ${Object.keys(tables).sort().join(', ')}`)
    if (uid !== undefined) {
      const row = tables[key].find((r) => r.uid === uid)
      if (!row) throw new Error(`No text with uid ${uid} in ${key}`)
      return row
    }
    if (!query) throw new Error('Pass `query` or `uid`')
    const escaped = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const found = search(tables[key], escaped, limit, (r) => `${r.text}\n${r.comment}`)
    found.results = found.results.map((r) => ({ ...r, text: r.text.slice(0, max_chars), truncated: r.text.length > max_chars }))
    return { language: key, ...found }
  })

tool('shop_items',
  'The in-game shop catalogue decoded from the game files (ShopItemSO): asset key, display name (null for servers and switches, whose names the game builds at run time), `guid` (the key of the item\'s unlock state in a save\'s shopItemUnlockStates), price, `unlockXp` (the game\'s xpToUnlock), type id with its name from the game\'s ObjectInHand enum (Server1U and Server2U are the 3U and 7U servers), item id (the prefab id saves refer to), `eolHours` (end of life as the shop shows it, null where an item has none; device prefabs carry a separate eolTime that differs for some items, and which one the game applies is not confirmed) and `customColor`.',
  {}, () => shopCatalogue())

tool('customers',
  'The game\'s customers decoded from the game files (CustomerItem): id (0-based), name, required IOPS per app, one app per server type (System X, RISC, Mainframe, GPU), reputation needed, `difficulty` (1-4), `downtimeFinePerHour` (coins charged per hour while an app is below its requirement) and `sla` (a percentage the game stores; what it does with it is not confirmed).',
  {}, () => customers())

tool('search_code_names',
  'Search the game\'s code for what to hook or patch in a mod. Scope "game" searches the game\'s own classes in the assembly MelonLoader generated (it needs MelonLoader to have run once, and reflects the build it last ran against): each result is a class, struct, enum, interface, field, constant, method or enum value named Owner.member, with its declaration: field types, constant values (read from the IL2CPP metadata), method return type and named, typed parameters, enum values, base class. The pattern is matched against that name, so "^Firewall\\." lists every member of Firewall and "\\.AddRule$" finds a method wherever it lives. Declarations only: no method bodies, visibility or attributes; compiler-generated members keep mangled names. Names are as the game declares them: in mod code the game\'s and System namespaces carry an Il2Cpp prefix and arrays are Il2CppInterop array types. Scope "all" searches bare identifier strings from the IL2CPP metadata instead, which also covers Unity and .NET but gives names only. With no scope, "game" is used when the assembly exists.',
  {
    pattern,
    scope: z.enum(['game', 'all']).optional().describe('"game": the game\'s classes with declarations. "all": bare names, Unity and .NET included'),
    limit,
  },
  ({ pattern, scope, limit }) => {
    const found = scope === 'all' ? null : gameDeclarations()
    if (found) return { scope: 'game', ...search(found, pattern, limit, (d) => d.name) }
    if (scope === 'game') throw new Error('MelonLoader has not generated MelonLoader/Il2CppAssemblies/Assembly-CSharp.dll. Run the game once with MelonLoader installed, or pass scope "all".')
    return { scope: 'all', ...search(codeNames(), pattern, limit) }
  })

tool('search_code_strings',
  'Search the string literals compiled into the game and its libraries (IL2CPP metadata): log messages, file and folder names, format strings, keys. Useful for finding what a log line means, which files the game reads, or the exact text a method compares against. Each result is `text`, cut to `max_chars`, and `truncated` (two literals are whole JSON files of over 30,000 characters). Strings only: not which method uses them.',
  {
    pattern,
    max_chars: z.number().int().min(50).max(20000).default(2000).describe('Cut each returned string to this many characters'),
    limit,
  },
  ({ pattern, max_chars, limit }) => {
    const found = search(codeStrings(), pattern, limit)
    found.results = found.results.map((s) => ({ text: s.slice(0, max_chars), truncated: s.length > max_chars }))
    return found
  })

tool('hardware',
  'The game\'s devices decoded from their prefabs: servers (type, size in U, IOPS, end of life, ports, whether an HBA card fits), switches including the router and firewall (ports by kind), patch panels, SFP modules (speed, modules per box), storage (disk capacities, storage box slots and SAN ports, HBA card, storage switch) and the rack. Each device carries the shop key that joins it to shop_items. Field names are the game\'s own where known; `inferred` lists the values that are derived (IOPS and Gbit/s figures) rather than read.',
  {}, () => hardwareTable())

tool('asset_objects',
  'The script components (MonoBehaviours) in one Unity asset file: which game class sits on which GameObject, for finding prefabs and scene objects by what they do. With `script`, the matching components with their GameObject name, path id and size in bytes; without it, how many components of each script class the file holds. Stored field values are not decoded here: use hardware for devices, or live_inspect_object in the running game.',
  {
    asset: z.enum(['level0', 'level1', 'sharedassets0', 'sharedassets1', 'resources']).describe('Which asset file to read'),
    script: pattern.optional().describe('Regular expression on the script class name, e.g. "^CustomerBase$" or "Firewall"'),
    limit,
  },
  ({ asset, script, limit }) => {
    const all = assetObjects(asset)
    if (script) return { asset, ...search(all, script, limit, (c) => c.script) }
    const counts = new Map()
    for (const c of all) counts.set(c.script, (counts.get(c.script) ?? 0) + 1)
    const scripts = [...counts].map(([name, count]) => ({ script: name, count })).sort((a, b) => b.count - a.count)
    return { asset, components: all.length, total: scripts.length, returned: Math.min(scripts.length, limit), scripts: scripts.slice(0, limit) }
  })

tool('search_asset_strings',
  'Search readable strings inside one Unity asset file, for finding prefab, GameObject, ScriptableObject and UI text names. Each result carries how many times it occurs. The first search of a large file takes a few seconds while it is indexed.',
  {
    asset: z.enum(['level0', 'level1', 'sharedassets0', 'sharedassets1', 'resources', 'globalgamemanagers']).describe('Which asset file to search'),
    pattern,
    limit,
  },
  ({ asset, pattern, limit }) => {
    const found = search(assetStrings(asset), pattern, limit, ([text]) => text)
    found.results = found.results.map(([text, count]) => ({ text: text.slice(0, 300), count }))
    return { asset, ...found }
  })

tool('list_saves', 'List save files in the game\'s saves folder, newest first, with size, modified time and the small .meta text if present.',
  { limit },
  ({ limit }) => {
    const all = listSaves()
    return { total: all.length, returned: Math.min(all.length, limit), saves: all.slice(0, limit) }
  })

tool('save_summary',
  'Summarise one save file without changing it: save name (null in autosaves, which keep it in the .meta that list_saves shows), save format version, coins, XP, reputation, wall price, shop unlock counts, `objectCounts` (how many objects of each game class the save holds, e.g. ServerSaveData, RouterSaveData, FirewallSaveData), and the member names and types of save classes (SaveData and PlayerData by default) as the game serialized them. A class is null when the save holds no object of it, so ask about a class using a save whose `objectCounts` lists it.',
  {
    file: z.string().min(1).max(200).describe('File name from list_saves, e.g. "AutoSave_2026-01-01_12-00-00.save"'),
    classes: z.array(z.string().regex(/^[A-Za-z_][\w.+`]{0,79}$/)).max(10).optional()
      .describe('Class names whose serialized members to list, e.g. ["ServerSaveData", "SwitchSaveData"]'),
  },
  ({ file, classes }) => saveSummary(file, classes))

tool('save_objects',
  'The objects of one game class stored in a save, with their values, without changing the save: for example ServerSaveData (id, customer, IP, type, rack position, wear), SwitchSaveData, RouterSaveData, FirewallSaveData, CableSaveData, CustomerBaseSaveData (subnets and VLANs per app, timers), TechnicianSaveData, ModItemSaveData, SaveData (the root). Objects come in stored order; lists and dictionaries nested inside are included up to four levels deep (`depth` in the answer; fewer when the answer would pass about 150,000 characters), deeper ones are shown as a placeholder such as "[216 items]", so ask for the nested class by name or lower `limit`. When one level is still too much the answer holds fewer objects than asked for and a `note` gives the offset to continue from. Take class names from save_summary\'s `objectCounts`. Routers, firewalls and storage devices have not been seen in a real save, so their output is unchecked.',
  {
    file: z.string().min(1).max(200).describe('File name from list_saves'),
    class: z.string().regex(/^[A-Za-z_][\w.+`]{0,79}$/).describe('Class name from save_summary objectCounts, e.g. "ServerSaveData"'),
    limit: z.number().int().min(1).max(200).default(20).describe('Maximum objects to return (1-200)'),
    offset: z.number().int().min(0).max(1_000_000).default(0).describe('How many objects to skip first'),
  },
  ({ file, class: className, limit, offset }) => saveObjects(file, className, limit, offset))

tool('melon_log', 'The last lines of MelonLoader/Latest.log, for debugging a mod after running the game. Pass `pattern` to keep only matching lines, e.g. a mod\'s name or "error|exception|warning".',
  {
    lines: z.number().int().min(1).max(400).default(80).describe('How many lines from the end'),
    pattern: pattern.optional(),
  },
  ({ lines, pattern }) => melonLog(lines, pattern && ((all) => search(all, pattern, Infinity).results)))

tool('export_dc_tools_data',
  'Everything the DC-Tools site takes from the game, in one object (also printed by `npm run export`): customers with their apps and customer base size, servers, switches, router and firewall, SFP modules, rack, patch panels, storage devices and rules, service request constants, the shop item behind each unlock GUID, and the wall UIDs. `notes` says which figures are inferred and what is not in the game files.',
  {}, () => dcToolsExport())

// ── Live tools: need the game running with the bridge mod from bridge/ ──

tool('live_status',
  'Whether the running game answers through the bridge mod, and if so its product name, game version, Unity version, active scene, frame count and time scale. `frameUpdates: false` means the mod is loaded but cannot reach the game\'s main thread, so the other live tools will time out.',
  {}, () => live('/status'))

tool('live_find_objects',
  'Find GameObjects in the running game\'s loaded scenes by name and/or by attached script type. Returns each object\'s hierarchy path (use it with live_inspect_object), whether it is active, its scene and its component type names. Searching by component looks at scripts (MonoBehaviours) only. The game freezes briefly while a large scene is scanned.',
  {
    name: z.string().min(1).max(100).optional().describe('Part of the GameObject name, case-insensitive'),
    component: z.string().min(1).max(100).optional().describe('Part of a script type name, e.g. "NetworkSwitch" or "Server"'),
    exact: z.boolean().default(false).describe('Match the script type name exactly, e.g. "Wall" without "CheckIfTouchingWall"'),
    inactive: z.boolean().default(false).describe('Also return inactive objects'),
    near: z.array(z.number()).length(3).optional().describe('Only objects around this point [x, y, z], nearest first'),
    radius: z.number().positive().max(1000).default(5).describe('How far from `near` to look, in metres'),
    limit: z.number().int().min(1).max(200).default(50).describe('Maximum objects to return (1-200)'),
  },
  ({ name, component, exact, inactive, near, radius, limit }) => {
    if (!name && !component) throw new Error('Pass `name` and/or `component`')
    return live('/find', { name, component, exact, inactive, limit, ...(near ? { near: near.join(','), radius } : {}) })
  })

tool('live_inspect_object',
  'One GameObject in the running game by hierarchy path: position, children, and every component with its fields and their current values as text (up to 150 fields per component, values cut at 200 characters). Read-only.',
  { path: z.string().min(1).max(1000).describe('Hierarchy path from live_find_objects, e.g. "/Racks/Rack (3)/Server"') },
  ({ path }) => live('/object', { path }))

tool('live_screenshot',
  'A picture of what the running game is showing right now, menus included, as a PNG. The game window can be behind other windows or unfocused, but not minimised.',
  { width: z.number().int().min(160).max(1920).default(960).describe('Width of the picture in pixels; the height follows the game\'s aspect ratio') },
  async ({ width }) => {
    const { pngBase64, ...size } = await live('/screenshot', { width })
    return { ...size, image: { data: pngBase64, mimeType: 'image/png' } }
  })

// ── Live control: acts in the running game. Refused until AllowControl is set in the mod's settings (see README) ──

const target = {
  path: z.string().min(1).max(1000).optional().describe('Hierarchy path of a scene object, from live_find_objects. Use with `component`'),
  component: z.string().min(1).max(100).optional().describe('Script type on that object, e.g. "Wall". A base type works too: "Interact" reaches anything the player can click'),
  type: z.string().min(1).max(200).optional().describe('A game class, for its static members, e.g. "SaveSystem". Use this in place of `path` and `component`'),
}

tool('live_call',
  'Run one of the game\'s own methods in the running game, the way its buttons and key presses do, with no mouse, keyboard or window focus. Find methods with search_code_names. Useful ones: any object\'s `InteractOnClick` (component "Interact": pick up an item, press a button, open a wall\'s buy prompt, put the held item into a RackPosition), `MainMenu.NewGame`, `MainGameManager.ButtonBuyWall`, `ComputerShop.ButtonBuyShopItem` then `ButtonCheckOut`, `SaveSystem.SaveGame` (static; file name, display name). Before playing in someone\'s save, call `MainGameManager.SetAutoSaveEnabled` with false so their autosaves are not replaced. Arguments: text, numbers, true or false, an enum by name, [x, y, z] for a vector (a rotation is pitch, yaw, roll in degrees), or { path, component } for a scene object. A method that returns a coroutine is started and runs over the next frames.',
  {
    ...target,
    method: z.string().min(1).max(100).describe('Method name, e.g. "InteractOnClick"'),
    args: z.array(z.any()).max(8).default([]).describe('Arguments in order'),
  },
  ({ path, component, type, method, args }) => live('/call', {}, { path, component, type, method, args }), false)

tool('live_set_field',
  'Set one field of a component, or a static field of a game class, in the running game. Returns the value before and after. Field names and current values come from live_inspect_object. Takes the same kinds of value as live_call.',
  { ...target, field: z.string().min(1).max(100).describe('Field name'), value: z.any().describe('The new value') },
  ({ path, component, type, field, value }) => live('/set', {}, { path, component, type, field, value }), false)

tool('live_player',
  'Move the player in the running game and report where they are and what the crosshair is on. `position` teleports. `yaw` and `pitch` turn the view. `walk` goes through the game\'s own movement, so walls and stairs behave as they do for a player, and the answer says when something was in the way. With no arguments it only reports. `lookingAt.interact` names the thing a click would act on: pass its path and component to live_call with "InteractOnClick".',
  {
    position: z.array(z.number()).length(3).optional().describe('[x, y, z] in metres. Ground floor is y 1.1, second floor y 6.1'),
    yaw: z.number().optional().describe('Heading in degrees: 0 faces +z (north), 90 faces +x (east)'),
    pitch: z.number().min(-89).max(89).optional().describe('Degrees down from level; negative looks up'),
    walk: z.array(z.number()).length(2).optional().describe('[right, forward] in metres relative to the heading, at most 20 metres a call'),
  },
  (move) => live('/player', {}, move), false)

tool('live_load_save',
  'Load a save in the running game by file name, through the game\'s own menus: from the main menu or from a game in progress. Loading takes a few seconds; watch live_status for the scene. Unsaved progress in the running game is lost.',
  { file: z.string().min(1).max(200).describe('File name from list_saves, with or without .save') },
  ({ file }) => {
    const name = file.replace(/\.save$/i, '')
    if (!listSaves().some((s) => s.file === `${name}.save`)) throw new Error(`No save named ${name}. Use list_saves`)
    return loadSave(name)
  }, false)

await server.connect(new StdioServerTransport())
