#!/usr/bin/env node
// MCP server (stdio) exposing the installed Data Center game's data, text, code names and saves. Read-only.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { gameInfo, melonLog } from './game.js'
import { assetStrings, codeNames, customers, dcToolsExport, localization, search, shopItems } from './data.js'
import { listSaves, saveSummary } from './saves.js'
import { live } from './live.js'

const server = new McpServer({ name: 'datacenter', version: '0.1.0' })

const limit = z.number().int().min(1).max(300).default(50).describe('Maximum results to return (1-300)')
const pattern = z.string().min(1).max(200).describe('Regular expression, case-insensitive')

function tool(name, description, inputSchema, run) {
  server.registerTool(name, { description, inputSchema, annotations: { readOnlyHint: true } }, async (args) => {
    try {
      return { content: [{ type: 'text', text: JSON.stringify(await run(args)) }] }
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: e.message }] }
    }
  })
}

tool('game_info',
  'Where Data Center is installed, its Steam build id and last update, whether MelonLoader is present, installed mods, the data files with sizes, and the saves folder.',
  {}, () => gameInfo())

tool('search_text',
  'Search the game\'s own text (UI labels, objectives, tutorials, service request wording) in one language. Pass `uid` for one exact entry in full, or `query` to search. Text keeps the game\'s rich-text tags and literal \\n sequences.',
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
  'The in-game shop catalogue decoded from the game files: asset key, display name (null where the game stores none), price, XP needed to unlock, type id and item id. Type ids seen: 1-2 servers (3U/7U), 4 switch, 5 rack, 6 cable, 7 patch panel, 9 SFP modules, 11 router, 12 firewall, 13 waste can, 14 disk, 15 storage box, 16 HBA, 17 storage switch (observed, not official names). `unlockXp` is read as the unlock cost; the unit is assumed from the game\'s "Not enough XP" text.',
  {}, () => shopItems())

tool('customers',
  'The game\'s customers decoded from the game files: id (0-based), name, required IOPS per server type (System X, RISC, Mainframe, GPU) and reputation needed. Fields named unknown* are stored next to these but their meaning is not confirmed.',
  {}, () => customers())

tool('search_code_names',
  'Search identifier names from the game\'s IL2CPP metadata (classes, methods, fields, enum members), for finding what to hook or patch in a mod. Names only: no signatures or code.',
  { pattern, limit },
  ({ pattern, limit }) => search(codeNames(), pattern, limit))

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
  'Summarise one save file without changing it: save name, save format version, coins, XP, reputation, wall price, shop unlock counts, and the member names and types of save classes (SaveData and PlayerData by default) as the game serialized them.',
  {
    file: z.string().min(1).max(200).describe('File name from list_saves, e.g. "AutoSave_2026-01-01_12-00-00.save"'),
    classes: z.array(z.string().regex(/^[A-Za-z_][\w.+`]{0,79}$/)).max(10).optional()
      .describe('Class names whose serialized members to list, e.g. ["ServerSaveData", "SwitchSaveData"]'),
  },
  ({ file, classes }) => saveSummary(file, classes))

tool('melon_log', 'The last lines of MelonLoader/Latest.log, for debugging a mod after running the game.',
  { lines: z.number().int().min(1).max(400).default(80).describe('How many lines from the end') },
  ({ lines }) => melonLog(lines))

tool('export_dc_tools_data',
  'Game data shaped for DC-Tools: customers in the layout of public/companies.json and prices in the layout of the rack calculator constants. Fields that cannot be read from the game files are null and listed in `notes`.',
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
    inactive: z.boolean().default(false).describe('Also return inactive objects'),
    limit: z.number().int().min(1).max(200).default(50).describe('Maximum objects to return (1-200)'),
  },
  ({ name, component, inactive, limit }) => {
    if (!name && !component) throw new Error('Pass `name` and/or `component`')
    return live('/find', { name, component, inactive, limit })
  })

tool('live_inspect_object',
  'One GameObject in the running game by hierarchy path: position, children, and every component with its fields and their current values as text (up to 150 fields per component, values cut at 200 characters). Read-only.',
  { path: z.string().min(1).max(1000).describe('Hierarchy path from live_find_objects, e.g. "/Racks/Rack (3)/Server"') },
  ({ path }) => live('/object', { path }))

await server.connect(new StdioServerTransport())
