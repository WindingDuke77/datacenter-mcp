// Pure checks always run. Checks against real game data run only when the game is installed.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { cacheDir, cached, findGame, savePath, assetPath } from '../src/game.js'
import { codeNames, compile, complete, customers, dcToolsExport, gameDeclarations, hardwareTable, languageTables, localization, parseCsv, readCustomers, search, shopItems } from '../src/data.js'
import { loadTypes } from '../src/assemblies.js'
import { INFERRED } from '../src/assets.js'
import { listSaves, saveObjects, saveSummary } from '../src/saves.js'
import { parse } from '../src/nrbf.js'

let game = null
try { game = findGame() } catch { /* not installed: data tests skip */ }
const needsGame = { skip: game ? false : 'Data Center is not installed' }
let saves = []
try { saves = listSaves() } catch { /* no saves folder */ }
const needsSave = { skip: saves.length ? false : 'no save files found' }

// Pieces of a BinaryFormatter stream: a 32-bit number, and a string behind its 7-bit-encoded length.
const int = (n) => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b }
const str = (s) => {
  const length = []
  for (let n = s.length; ; n >>>= 7) { length.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0)); if (n <= 0x7f) break }
  return Buffer.concat([Buffer.from(length), Buffer.from(s)])
}
// A stream as far as its root object, a SaveData whose one member `x` refers to object 2.
const rootWithX = () => [Buffer.from([0]), int(1), int(-1), int(1), int(0), Buffer.from([12]), int(99), str('Assembly-CSharp'),
  Buffer.from([5]), int(1), str('SaveData'), int(1), str('x'), Buffer.from([2]), int(99), Buffer.from([9]), int(2)]
// Runs `body` with the saves folder pointed at a new folder in the OS temp folder.
const withSaves = (body) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcmcp-'))
  const before = process.env.DATACENTER_SAVES
  process.env.DATACENTER_SAVES = dir
  try { body(dir) } finally {
    if (before === undefined) delete process.env.DATACENTER_SAVES; else process.env.DATACENTER_SAVES = before
    fs.rmSync(dir, { recursive: true })
  }
}

test('parseCsv handles quotes, escaped quotes, commas and CRLF', () => {
  assert.deepEqual(parseCsv('uid,string,description\r\n1,New Game,\r\n2,"a, ""b""",note, more\r\n'),
    [['uid', 'string', 'description'], ['1', 'New Game', ''], ['2', 'a, "b"', 'note', ' more']])
})

test('invalid and oversized patterns are rejected', () => {
  assert.throws(() => compile('('), /Unterminated group/)
  assert.throws(() => compile('a'.repeat(201)), /too long/)
  assert.deepEqual(search(['Alpha', 'beta', 'alphabet'], '^alpha', 1), { total: 2, returned: 1, results: ['Alpha'] })
  assert.equal(search(['Some text\nSR long desc'], '^SR', 5).total, 1)
})

test('a search reads the whole of a long text, and a pattern that backtracks without end is stopped', () => {
  const long = [`${'x'.repeat(5000)} needle\ncomment`]
  assert.deepEqual([search(long, 'needle', 5).total, search(long, '^comment$', 5).total], [1, 1])
  assert.throws(() => search(['a'.repeat(40)], '^(\\w+\\s?)+#', 5), /took more than 2 seconds to match and was stopped/)
})

test('the cache is per user and follows every file a result depends on', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcmcp-cache-'))
  const before = { LOCALAPPDATA: process.env.LOCALAPPDATA, HOME: process.env.HOME }
  Object.assign(process.env, { LOCALAPPDATA: dir, HOME: dir })
  try {
    const [file, dep] = ['a.bin', 'b.bin'].map((name) => path.join(dir, name))
    fs.writeFileSync(file, 'a')
    fs.writeFileSync(dep, 'b')
    let runs = 0
    const get = () => cached(file, 'test', () => ({ runs: ++runs }), [dep])
    assert.deepEqual([get(), get()], [{ runs: 1 }, { runs: 1 }])
    fs.writeFileSync(dep, 'bb')
    assert.deepEqual(get(), { runs: 2 })
    assert.ok(cacheDir().startsWith(dir))
    assert.equal(fs.readdirSync(cacheDir()).length, 2)
    assert.throws(() => cached(path.join(dir, 'gone.bin'), 'test', () => 1), /^Error: Game file missing: gone\.bin\./)
  } finally {
    for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value
    fs.rmSync(dir, { recursive: true })
  }
})

test('a shop or customer list that lost a record is an error, and names are read as UTF-8', () => {
  const text = (s) => { const b = Buffer.from(s); return Buffer.concat([int(b.length), b, Buffer.alloc((4 - (b.length % 4)) % 4)]) }
  const float = (n) => { const b = Buffer.alloc(4); b.writeFloatLE(n); return b }
  const customer = (key, id, name) => Buffer.concat([text(key), int(id), text(name), Buffer.alloc(12), int(4), int(4), int(0), int(0), int(0), int(1), int(0), float(90), int(50)])
  const file = Buffer.concat([customer('CustomerItem_Plain', 0, 'Plain Hosting'), customer('CustomerItem_Cafe', 1, 'Caf\u00e9 Z\u00fcrich Hosting'), Buffer.alloc(128)])
  assert.deepEqual(readCustomers(file).map((c) => [c.id, c.name]), [[0, 'Plain Hosting'], [1, 'Caf\u00e9 Z\u00fcrich Hosting']])
  assert.deepEqual(complete([1, 2], 2, 'CustomerItem'), [1, 2])
  assert.throws(() => complete([1], 2, 'CustomerItem'), /Read 1 of the 2 CustomerItem objects/)
  assert.throws(() => complete([], 0, 'ShopItemSO'), /Read 0 of the 0 ShopItemSO objects/)
  assert.throws(() => languageTables(Buffer.alloc(64)), /No language tables found/)
})

test('save and asset arguments cannot leave their folders', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcmcp-'))
  fs.writeFileSync(path.join(dir, 'ok.save'), '')
  const before = process.env.DATACENTER_SAVES
  process.env.DATACENTER_SAVES = dir
  try {
    assert.equal(savePath('ok.save'), path.join(dir, 'ok.save'))
    for (const bad of ['../ok.save', '..\\ok.save', 'sub/ok.save', path.join(dir, 'ok.save'), 'ok.txt', 'missing.save', '..save']) {
      assert.throws(() => savePath(bad), /Save not found|Pass a save file name/, bad)
    }
  } finally {
    if (before === undefined) delete process.env.DATACENTER_SAVES; else process.env.DATACENTER_SAVES = before
    fs.rmSync(dir, { recursive: true })
  }
  assert.throws(() => assetPath('../../secret'), /Unknown asset/)
})

test('a BinaryFormatter stream is read, and a damaged one is refused', () => {
  const list = 'System.Collections.Generic.List`1[[Rule]]'
  const stream = Buffer.concat([
    Buffer.from([0]), int(1), int(-1), int(1), int(0), // header, root object id 1
    Buffer.from([12]), int(2), str('Assembly-CSharp'),
    Buffer.from([5]), int(1), str('SaveData'), int(4), str('version'), str('nameOfSave'), str('rules'), str('spare'),
    Buffer.from([0, 1, 3, 2]), Buffer.from([8]), str(list), int(2),
    int(8), Buffer.from([6]), int(3), str('Base'), Buffer.from([9]), int(4), Buffer.from([10]),
    Buffer.from([4]), int(4), str(list), int(2), str('_items'), str('_size'),
    Buffer.from([4, 0]), str('Rule[]'), int(2), Buffer.from([8]), Buffer.from([9]), int(5), int(1),
    Buffer.from([7]), int(5), Buffer.from([0]), int(1), int(4), Buffer.from([4]), str('Rule'), int(2),
    Buffer.from([5]), int(-6), str('Rule'), int(1), str('port'), Buffer.from([0, 8]), int(2), int(443),
    Buffer.from([1]), int(-7), int(-6), int(0), // spare capacity: a default Rule that is not in the list
    Buffer.from([13, 2]),
    Buffer.from([11]),
  ])
  const { root, byClass, classes, plain } = parse(stream)
  assert.deepEqual(plain(root), { version: 8, nameOfSave: 'Base', rules: [{ port: 443 }], spare: null })
  // An unexpanded List says how many items it holds, not the size of the array behind it (4 here).
  assert.equal(plain(root, 1).rules, '[1 items]')
  assert.equal(byClass.get('Rule').length, 1)
  assert.deepEqual(classes.get('Rule'), [{ name: 'port', kind: 0, detail: 8 }])
  assert.throws(() => parse(stream.subarray(0, stream.length - 20)), /Not a readable save/)
  assert.throws(() => parse(Buffer.from('not a save file at all')), /Not a readable save/)
  const huge = Buffer.from(stream)
  huge.writeInt32LE(0x7fffffff, huge.indexOf(Buffer.from([7, 5, 0, 0, 0])) + 10) // array length far past the file
  assert.throws(() => parse(huge), /Not a readable save/)
})

test('a small save cannot declare or unfold into millions of values', () => {
  // 14 bytes each: an array of 5,000,000 items filled by one run of nulls.
  const nulls = rootWithX()
  for (let k = 0; k < 5; k++) nulls.push(Buffer.from([16]), int(2 + k), int(5_000_000), Buffer.from([14]), int(5_000_000))
  assert.throws(() => parse(Buffer.concat([...nulls, Buffer.from([11])])), /Not a readable save: more than 20000000 array items and members/)
  // Members count too: three such arrays, then 600 objects of a class with 10,000 members stored as nulls.
  const wide = rootWithX()
  for (let k = 0; k < 3; k++) wide.push(Buffer.from([16]), int(2 + k), int(5_000_000), Buffer.from([14]), int(5_000_000))
  const names = Array.from({ length: 10_000 }, (_, k) => str(`m${k}`))
  wide.push(Buffer.from([5]), int(10), str('Wide'), int(10_000), ...names, Buffer.alloc(10_000), Buffer.alloc(10_000, 17), int(99))
  for (let k = 1; k < 600; k++) wide.push(Buffer.from([1]), int(10 + k), int(10))
  assert.throws(() => parse(Buffer.concat([...wide, Buffer.from([11])])), /more than 20000000 array items and members/)
  // Four arrays of 300 references, each to the next: 27 million values when followed four levels down.
  const refs = rootWithX()
  for (let level = 0; level < 4; level++) refs.push(Buffer.from([16]), int(2 + level), int(300), ...Array.from({ length: 300 }, () => [Buffer.from([9]), int(3 + level)]).flat())
  refs.push(Buffer.from([6]), int(6), str('leaf'), Buffer.from([11]))
  const { root, plain } = parse(Buffer.concat(refs))
  assert.throws(() => plain(root), (e) => e instanceof RangeError && /too large to show in one answer/.test(e.message))
  // save_objects then answers with fewer levels instead of failing.
  withSaves((dir) => {
    fs.writeFileSync(path.join(dir, 'refs.save'), Buffer.concat(refs))
    const answer = saveObjects('refs.save', 'SaveData', 1, 0)
    assert.deepEqual([answer.depth, answer.objects[0].x.length, answer.objects[0].x[0]], [2, 300, '[300 items]'])
  })
})

test('save_objects reports the depth it used, and returns fewer objects when one level is still too large', () => {
  const stream = rootWithX()
  stream.push(Buffer.from([16]), int(2), int(200), Buffer.from([5]), int(10), str('NoteSaveData'), int(1), str('text'), Buffer.from([1]), int(99), Buffer.from([6]), int(1000), str('n'.repeat(1000)))
  for (let k = 1; k < 200; k++) stream.push(Buffer.from([1]), int(10 + k), int(10), Buffer.from([6]), int(1000 + k), str('n'.repeat(1000)))
  withSaves((dir) => {
    fs.writeFileSync(path.join(dir, 'notes.save'), Buffer.concat([...stream, Buffer.from([11])]))
    const answer = saveObjects('notes.save', 'NoteSaveData', 200, 0)
    assert.deepEqual([answer.total, answer.depth, answer.returned, answer.objects[0].text.length], [200, 1, 100, 1000])
    assert.ok(JSON.stringify(answer.objects).length <= 150_000)
    assert.match(answer.note, /^Cut to 100 objects .* offset 100\.$/)
    assert.equal(saveObjects('notes.save', 'NoteSaveData', 50, 100).note, undefined)
  })
})

test('shop prices match known in-game values', needsGame, () => {
  const item = Object.fromEntries(shopItems().map((i) => [i.key.replace('ShopItemSO_', ''), i]))
  assert.equal(item.Rack47U.price, 1250)
  assert.deepEqual([item.Switch_16RJ.price, item.Switch_16RJ.unlockXp], [250, 0])
  assert.deepEqual([item.Switch_32QSFP.price, item.Switch_32QSFP.unlockXp], [3800, 2500])
  assert.deepEqual([item['Router_4QSFP_16SFP 1'].price, item['Router_4QSFP_16SFP 1'].unlockXp], [12000, 700])
  assert.deepEqual([item.StorageBox3U.price, item.StorageBox3U.unlockXp], [15000, 1000])
  assert.equal(item.Rack47U.displayName, 'Lanberg Rack Cabinet 19" 47U/800X800')
  assert.deepEqual([item['Firewall_4QSFP_16SFP 2'].type, item['Firewall_4QSFP_16SFP 2'].eolHours, item['Firewall_4QSFP_16SFP 2'].customColor], ['Firewall', 6, false])
  assert.deepEqual([item.Server_Green1.type, item.Server_Green1.eolHours], ['Server1U', 3])
  assert.deepEqual([item.StorageBox3U.type, item.StorageBox3U.eolHours, item['Rack47U custom color'].customColor], ['StorageBox', null, true])
})

test('customers decode to 34 entries with known requirements', needsGame, () => {
  const list = customers()
  assert.equal(list.length, 34)
  assert.deepEqual(list.map((c) => c.id), Array.from({ length: 34 }, (_, i) => i))
  assert.equal(list[0].name, 'Bermuda Triangle Backup')
  assert.deepEqual(list[0].iops, { system: 40000, risc: 0, mainframe: 0, gpu: 0 })
  assert.equal(list[33].name, 'EvilCorp')
  assert.equal(list[33].reputation, 7000)
  const pin = (c) => [c.difficulty, c.sla, c.downtimeFinePerHour]
  assert.deepEqual([pin(list[0]), pin(list[18]), pin(list[33])], [[1, 90, 50], [4, 98, 6500], [3, 99.6, 41100]])
})

test('localization and code names are readable', needsGame, () => {
  const tables = localization()
  assert.deepEqual(tables.English.find((r) => r.uid === 1), { uid: 1, text: 'New Game', comment: '' })
  assert.ok(tables.English.find((r) => r.uid === 377).text.includes('SAN (Storage Area Network)'))
  assert.ok(Object.keys(tables).length >= 10)
  assert.ok(codeNames().includes('openedWallUIDs'))
})

test('a file that is not a .NET assembly is refused', () => {
  assert.throws(() => loadTypes(Buffer.alloc(0)), /Not a readable \.NET assembly: no MZ header/)
  assert.throws(() => loadTypes(Buffer.from('not an assembly at all\n'.repeat(50))), /no MZ header/)
  assert.throws(() => loadTypes(Buffer.concat([Buffer.from('MZ'), Buffer.alloc(4096, 0xff)])), /Not a readable \.NET assembly/)
  assert.throws(() => loadTypes(Buffer.concat([Buffer.from('MZ'), Buffer.alloc(4096)])), /no PE signature/)
})

// Pinned against .NET's own metadata reader and against the members the game wrote into a save.
test('game declarations carry types, parameters and enum values', { skip: game && gameDeclarations() ? false : 'no MelonLoader-generated assembly' }, () => {
  const all = gameDeclarations()
  const named = (name) => all.filter((d) => d.name === name).map((d) => `${d.kind}: ${d.declaration}`)
  assert.deepEqual(named('Firewall'), ['class: class Firewall : NetworkSwitch'])
  assert.deepEqual(named('Router.AddRoute'), ['method: int AddRoute(int sourceVlanId, string sourceIp, int targetVlanId, string targetIp)'])
  assert.deepEqual(all.filter((d) => d.name.startsWith('Firewall.FilterRule.') && d.kind === 'field').map((d) => d.declaration),
    ['int portIndex', 'string sourceIpCidr', 'string destIpCidr', 'int networkPort', 'Firewall.Protocol protocol', 'bool bidirectional', 'bool allow'])
  assert.deepEqual(all.filter((d) => d.kind === 'enum value' && d.name.startsWith('Firewall.Protocol.')).map((d) => d.declaration), ['TCP = 0', 'UDP = 1', 'Both = 2'])
  assert.deepEqual(named('SwitchSaveData.portVlanFilters'), ['field: System.Collections.Generic.List<PortVlanFilterData> portVlanFilters'])
  assert.ok(named('Router.BuildBasesByCustomer')[0].startsWith('method: static '))
  assert.ok(!all.some((d) => /Native(Field|Method)InfoPtr_|Il2Cpp/.test(d.declaration)))

  const good = fs.readFileSync(assetPath('gameAssembly'))
  for (const length of [64, 4096, good.length >> 1]) assert.throws(() => loadTypes(good.subarray(0, length)), /Not a readable \.NET assembly/)
})

test('DC-Tools export joins customers, shop, devices and constants', needsGame, () => {
  const out = dcToolsExport()
  assert.deepEqual(out.customers[0], { id: 0, name: 'Bermuda Triangle Backup', reputation: 0, difficulty: 1, finePerHour: 50, basePorts: 4, baseFittedModules: 2, apps: { system: { iops: 40000 } } })
  assert.deepEqual([out.customers[9].basePorts, out.customers[33].basePorts, out.customers[9].baseFittedModules, out.customers.length], [20, 32, 0, 34])
  assert.deepEqual(out.servers.system, { '3u': { key: 'Server_Yellow1', itemId: 0, price: 400, unlockXp: 0, eolHours: 4, iops: 5000, sizeU: 3 }, '7u': { key: 'Server_Yellow2', itemId: 1, price: 1600, unlockXp: 2200, eolHours: 4, iops: 12000, sizeU: 7 } })
  assert.deepEqual(Object.fromEntries(Object.entries(out.switches).map(([k, s]) => [k, [s.price, s.rj45, s.sfp, s.qsfp]])), {
    access: [250, 16, 0, 0], sfp4: [400, 0, 4, 0], aggregation: [3500, 0, 16, 4], core: [3800, 0, 0, 32], router: [12000, 0, 16, 4], firewall: [12000, 0, 16, 4],
  })
  assert.deepEqual(Object.values(out.modules).map((m) => [m.slot, m.gbit, m.packSize, m.price]), [['sfp', 10, 5, 250], ['sfp', 10, 5, 350], ['sfp', 25, 5, 900], ['qsfp', 40, 5, 1500]])
  assert.deepEqual([out.rack.price, out.rack.sizeU, out.iopsPerGbit, out.serverPortGbit], [1250, 47, 20000, 1])
  // The storage figures are the ones the game's own tutorial states (text uid 377).
  assert.deepEqual([out.storage.box.slots, out.storage.box.ports, out.storage.box.portGbit, out.storage.hba.ports, out.storage.hba.portGbit, out.storage.hba.serverTypes],
    [16, 8, 32, 2, 16, ['system', 'risc']])
  assert.deepEqual([out.storage.minDisksForRaid, out.storage.dataReductionRatio, out.storage.gbitPerTB, out.storage.disks.at(-1).gb], [6, 2.5, 1, 7680])
  assert.deepEqual([out.serviceRequests.reward, out.serviceRequests.incomePenaltyPerOpen], [10000, 0.25])
  assert.deepEqual(out.commandCentre, { reputation: 1000, levels: [{ level: 1, operators: 2, xp: 3000, costPerHour: 8000 }, { level: 2, operators: 5, xp: 5000, costPerHour: 12000 }, { level: 3, operators: 8, xp: 10000, costPerHour: 20000 }] })
  // Sign-up numbers seen in a save with all 34 customers: the 3rd got a subnet request, the 5th an internet request.
  assert.deepEqual(out.serviceRequests.subnetSignUps, [3, 7, 9, 11, 13, 15, 17])
  assert.deepEqual(out.serviceRequests.internetSignUps, [5, 10, 12, 16])
  assert.equal(out.serviceRequests.subnetIopsShare, 0.5)
  assert.ok(out.notes.some((note) => note.includes('assumes base N hosts customer N')))
  // The wording about inferred values comes from the code, not from what an older version cached.
  assert.deepEqual(hardwareTable().inferred, INFERRED)
  assert.deepEqual([out.shopUnlocks.length, out.wallUids.length], [40, 631])
  assert.ok(out.shopUnlocks.every((u) => /^[0-9a-f-]{36}$/.test(u.guid) && u.name))
})

test('DC-Tools export describes the building', needsGame, () => {
  const out = dcToolsExport()
  assert.deepEqual(out.building, {
    floors: [{ name: 'Ground floor', walls: 306, rackMounts: 512 }, { name: 'Second floor', walls: 324, rackMounts: 512 }],
    dmz: { price: 50000, rackMounts: 24, internetPorts: 192 },
    wallPrice: 1000, wallPriceGrowth: 1.02,
    floorPatchPanels: { count: 12, linksEach: 10 },
    designerRoom: { xpToUnlock: 50000, rackMounts: 1, configurationPriceFactor: 1.2 },
  })
  // Floors are in wall index order: ground floor, second floor, then the one DMZ wall.
  assert.equal(306 + 324 + 1, out.wallUids.length)
  assert.equal(out.building.floors[0].walls + out.building.floors[1].walls + 1, out.wallUids.length)
  for (const words of ['building.dmz.price is not stored', 'wallPriceGrowth is not stored either', 'Confirmed in the running game']) assert.ok(out.notes.some((note) => note.includes(words)), words)
})

test('a save summarises with sane values and is left untouched', needsSave, () => {
  const { file } = saves[0]
  const full = savePath(file)
  const before = fs.statSync(full)
  const s = saveSummary(file)
  assert.ok(Number.isFinite(s.coins) && Number.isFinite(s.xp) && Number.isFinite(s.reputation))
  assert.ok(Number.isInteger(s.version))
  assert.ok(s.shopUnlocks.total > 0 && s.shopUnlocks.unlocked <= s.shopUnlocks.total)
  assert.deepEqual(s.classes.PlayerData.slice(1, 4).map((m) => m.name), ['coins', 'xp', 'reputation'])
  assert.ok(s.classes.SaveData.some((m) => m.name === 'wallPrice' && m.type === 'Primitive:Single'))
  assert.deepEqual([s.objectCounts.SaveData, s.objectCounts.PlayerData, s.objectCounts.NetworkSaveData], [1, 1, 1])
  assert.equal(saveSummary(file, ['NoSuchClass']).classes.NoSuchClass, null)
  const player = saveObjects(file, 'PlayerData', 5, 0)
  assert.deepEqual([player.total, player.returned, player.objects[0].coins, player.objects[0].position.length], [1, 1, s.coins, 3])
  const root = saveObjects(file, 'SaveData', 1, 0)
  assert.equal(root.objects[0].version, s.version)
  assert.ok(root.depth >= 1 && root.depth <= 4 && (root.depth === 1 || JSON.stringify(root.objects).length <= 150_000))
  assert.equal(saveObjects(file, 'SaveData', 5, 1).returned, 0)
  assert.throws(() => saveObjects(file, 'NoSuchClass', 5, 0), /No NoSuchClass objects in this save\. Classes it holds: .*PlayerData/)
  assert.throws(() => saveObjects(file, 'System.Int32', 5, 0), /No System\.Int32 objects/)
  const after = fs.statSync(full)
  assert.deepEqual([after.size, after.mtimeMs], [before.size, before.mtimeMs])
})

test('server answers over stdio', needsGame, async () => {
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/index.js', import.meta.url))],
    stderr: 'pipe',
  }))
  try {
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map((t) => t.name).sort(), ['asset_objects', 'customers', 'export_dc_tools_data', 'game_info', 'hardware', 'list_saves', 'live_call', 'live_find_objects', 'live_inspect_object', 'live_load_save', 'live_player', 'live_screenshot', 'live_set_field', 'live_status', 'melon_log',
      'save_objects', 'save_summary', 'search_asset_strings', 'search_code_names', 'search_code_strings', 'search_text', 'shop_items'])
    // Only the tools that act in the running game are marked as changing something.
    const acting = ['live_call', 'live_load_save', 'live_player', 'live_set_field']
    assert.ok(tools.every((t) => t.annotations?.readOnlyHint === !acting.includes(t.name) && t.description.length > 20))
    const call = async (name, args = {}) => {
      const res = await client.callTool({ name, arguments: args })
      return { isError: res.isError === true, body: res.isError ? res.content[0].text : JSON.parse(res.content[0].text) }
    }
    const info = await call('game_info')
    assert.equal(info.body.dir, game.dir)
    assert.ok(Array.isArray(info.body.nativeMods))
    if (info.body.melonLoaderVersion) {
      const log = await call('melon_log', { lines: 5, pattern: '^\\[[^\\]]+\\] MelonLoader v' })
      assert.ok(log.body.matchedLines >= 1 && log.body.lines.every((line) => line.includes('MelonLoader v')))
    }
    const san = await call('search_text', { query: 'SAN' })
    assert.ok(san.body.results.some((r) => r.uid === 377 && r.truncated && r.text.length === 600))
    const text = await call('search_text', { query: 'storage', limit: 3 })
    assert.equal(text.body.returned, 3)
    assert.ok(text.body.total > 3)
    assert.equal((await call('search_text', { uid: 1 })).body.text, 'New Game')
    assert.equal((await call('search_code_names', { pattern: '^StorageBox', limit: 5 })).body.returned, 5)
    const names = await call('search_code_names', { pattern: 'openedWallUIDs', scope: 'all' })
    assert.deepEqual([names.body.scope, names.body.results], ['all', ['openedWallUIDs']])
    if (gameDeclarations()) {
      const rule = await call('search_code_names', { pattern: '^Firewall\\.AddRule$' })
      assert.deepEqual([rule.body.scope, rule.body.results.map((r) => r.kind)], ['game', ['method']])
      const reward = await call('search_code_names', { pattern: '^ServiceRequests\\.SRMoneyReward$' })
      assert.deepEqual(reward.body.results, [{ name: 'ServiceRequests.SRMoneyReward', kind: 'constant', declaration: 'const float SRMoneyReward = 10000' }])
    }
    const strings = await call('search_code_strings', { pattern: '^\\[ModLoader\\] No config', limit: 3 })
    assert.ok(strings.body.returned >= 1 && strings.body.results[0].text.startsWith('[ModLoader] No config') && !strings.body.results[0].truncated)
    const json = await call('search_code_strings', { pattern: '^\\{\\s+"version": 1', max_chars: 100 })
    assert.ok(json.body.returned >= 1 && json.body.results.every((r) => r.text.length === 100 && r.truncated))
    const firewall = (await call('shop_items')).body.find((i) => i.type === 'Firewall')
    assert.match(firewall.guid, /^[0-9a-f-]{36}$/)
    assert.deepEqual((await call('hardware')).body.storage.boxes[0].diskSlots, 16)
    const bases = await call('asset_objects', { asset: 'level1', script: '^CustomerBase$', limit: 50 })
    assert.equal(bases.body.total, 34)
    assert.ok((await call('asset_objects', { asset: 'level1', limit: 5 })).body.scripts[0].count >= 34)
    const bad = await call('search_code_names', { pattern: '(' })
    assert.ok(bad.isError && /Unterminated group/.test(bad.body))
    const escape = await call('save_summary', { file: '..\\..\\..\\Windows\\win.ini' })
    assert.ok(escape.isError)
    const lang = await call('search_text', { query: 'x', language: 'Klingon' })
    assert.ok(lang.isError && /Available: /.test(lang.body))
  } finally {
    await client.close()
  }
})

test('live tools reach a bridge through its info file and token', async () => {
  // A stand-in for the in-game mod, in a throwaway "game folder", driven in a child process so the
  // real install found by the other tests is not involved.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcmcp-live-'))
  fs.mkdirSync(path.join(dir, 'Data Center_Data'))
  fs.mkdirSync(path.join(dir, 'UserData'))
  const token = 'AB12'.repeat(12)
  const seen = []
  const fake = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => { body += d }).on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, host: req.headers.host, origin: req.headers.origin, ...(req.method === 'POST' ? { type: req.headers['content-type'], body } : {}) })
      const ok = req.headers.authorization === `Bearer ${token}`
      res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' })
      res.end(JSON.stringify(ok ? script(req, body) : { error: 'Missing or wrong token' }))
    })
  })
  // What the stand-in answers: an echo, or enough of a main menu for loading a save by name.
  const slot = '/Canvas/GameSaves/Save (2)/Text (TMP)'
  const script = (req, body) => {
    const url = new URL(req.url, 'http://x')
    if (url.pathname === '/status') return { scene: 'MainMenu' }
    if (url.pathname === '/find' && url.searchParams.get('component') === 'MainMenu') return { objects: [{ path: '/Canvas' }] }
    if (url.pathname === '/find' && url.searchParams.get('component') === 'TextMeshProUGUI') return { objects: [{ path: '/Canvas/Other/Text' }, { path: '/Canvas/GameSaves/Save/Text (TMP)' }, { path: slot }] }
    if (url.pathname === '/object') return { components: [{ type: 'TMPro.TextMeshProUGUI', fields: { m_text: { value: url.searchParams.get('path') === slot ? 'Shown name' : 'Another save' } } }] }
    if (url.pathname === '/call' && JSON.parse(body).method === 'GetRawSaveEntry') return { result: JSON.parse(body).args[0] === 'Shown name' ? 'base_1-2;Base 1.2' : 'AutoSave_1;name' }
    return { total: 1, echo: req.url }
  }
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve))
  const port = fake.address().port
  const run = (code, ...argv) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, ...argv], { env: { ...process.env, DATACENTER_DIR: dir }, cwd: path.dirname(fileURLToPath(import.meta.url)) })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.on('close', () => resolve(out.trim()))
  })
  const call = `import { live } from '../src/live.js'; try { console.log(JSON.stringify(await live('/find', { name: 'Rack 1', limit: 5, skipped: undefined }))) } catch (e) { console.log('ERR ' + e.message) }`
  try {
    assert.match(await run(call), /^ERR The game is not running with the bridge mod/)
    fs.writeFileSync(path.join(dir, 'UserData', 'datacenter-mcp-bridge.json'), JSON.stringify({ port, token, pid: 1, version: 'test' }))
    assert.deepEqual(JSON.parse(await run(call)), { total: 1, echo: '/find?name=Rack+1&limit=5' })
    assert.deepEqual(seen.at(-1), { url: '/find?name=Rack+1&limit=5', auth: `Bearer ${token}`, host: `127.0.0.1:${port}`, origin: undefined })
    // Acting on the game is a POST with a JSON body.
    const act = `import { live } from '../src/live.js'; console.log(JSON.stringify(await live('/call', {}, { type: 'SaveSystem', method: 'NewestSave', args: [] })))`
    assert.deepEqual(JSON.parse(await run(act)), { total: 1, echo: '/call' })
    assert.deepEqual([seen.at(-1).type, JSON.parse(seen.at(-1).body)], ['application/json', { type: 'SaveSystem', method: 'NewestSave', args: [] }])
    // Loading a save from the main menu: open the list, find the entry the game shows for that file, press it.
    const load = `import { loadSave } from '../src/live.js'; try { console.log(JSON.stringify(await loadSave(process.argv[1]))) } catch (e) { console.log('ERR ' + e.message) }`
    seen.length = 0
    assert.deepEqual(JSON.parse(await run(load, 'base_1-2')), { loading: 'base_1-2', from: 'MainMenu' })
    const calls = seen.filter((r) => r.url === '/call').map((r) => JSON.parse(r.body))
    assert.deepEqual(calls.map((c) => c.method), ['LoadGame', 'GetRawSaveEntry', 'GetRawSaveEntry', 'Load'])
    assert.deepEqual(calls[3], { path: '/Canvas', component: 'MainMenu', method: 'Load', args: [{ path: slot, component: 'TextMeshProUGUI' }] })
    fs.writeFileSync(path.join(dir, 'UserData', 'datacenter-mcp-bridge.json'), JSON.stringify({ port, token: 'CD34'.repeat(12), pid: 1 }))
    assert.equal(await run(call), 'ERR Missing or wrong token')
    fs.writeFileSync(path.join(dir, 'UserData', 'datacenter-mcp-bridge.json'), JSON.stringify({ port: 'http://example.com', token }))
    assert.match(await run(call), /^ERR The bridge info file is malformed/)
    await new Promise((resolve) => fake.close(resolve))
    fs.writeFileSync(path.join(dir, 'UserData', 'datacenter-mcp-bridge.json'), JSON.stringify({ port, token }))
    assert.match(await run(call), /^ERR No answer from the game on port/)
  } finally {
    fake.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
