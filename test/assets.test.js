// Checks assets.js against the installed game, pinning values that are confirmed by another route: the game's own
// text, the shop catalogue, the DC-Tools customer base table and a save file.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { building, components, customerBases, hardware, shopGuids, wallUids } from '../src/assets.js'
import { findGame, assetPath, savesDir } from '../src/game.js'
import { localization, shopItems } from '../src/data.js'
import { parse } from '../src/nrbf.js'

let game = null
try { game = findGame() } catch { /* not installed: the checks against real data skip */ }
const needsGame = { skip: game ? false : 'Data Center is not installed' }

// The first save with storage devices and with openedWallUIDs.
const SAVE = 'AutoSave_2026-12-29_17-13-29.save'
const savePath = path.join(savesDir(), SAVE)
const needsSave = { skip: game && fs.existsSync(savePath) ? false : `${SAVE} is not in the saves folder` }

const buffers = {}
const asset = (key) => (buffers[key] ??= fs.readFileSync(assetPath(key)))
const managers = () => asset('globalgamemanagers')
let table
const devices = () => (table ??= hardware(asset('sharedassets1'), managers()))
const shop = () => new Map(shopItems().map((item) => [item.key, item]))

const CLEAN = /^Not a readable Unity asset file: |The game's data layout has probably changed\.$/
const every = [
  (buf, m) => components(buf, m), (buf, m) => hardware(buf, m), (buf, m) => customerBases(buf, m),
  (buf, m) => shopGuids(buf, buf, m), (buf, m) => wallUids(buf, m), (buf, m) => building(buf, m),
]

test('input that is not an asset file is refused at once', () => {
  // A plausible header over noise: the right version and the right file size, so the object table is reached.
  const headed = crypto.randomBytes(1 << 20)
  headed.fill(0, 0, 48)
  headed.writeUInt32BE(23, 8)
  headed.writeUInt32BE(4096, 20)
  headed.writeBigUInt64BE(BigInt(headed.length), 24)
  headed.writeBigUInt64BE(8192n, 32)
  const started = performance.now()
  for (const bad of [Buffer.alloc(0), Buffer.alloc(10), Buffer.alloc(1 << 20), crypto.randomBytes(1 << 20), headed]) {
    for (const call of every) assert.throws(() => call(bad, bad), { message: CLEAN })
  }
  assert.throws(() => components('level1', Buffer.alloc(0)), /expected a Buffer/)
  assert.ok(performance.now() - started < 2000, 'bad input must fail fast')
})

test('components reads every asset file the tools use', needsGame, () => {
  const count = (list, script) => list.filter((c) => c.script === script).length
  const lists = Object.fromEntries(['level0', 'level1', 'sharedassets0', 'sharedassets1', 'resources'].map((key) => [key, components(asset(key), managers())]))
  for (const [key, list] of Object.entries(lists)) {
    assert.ok(list.length > 0, key)
    for (const c of list) {
      assert.equal(typeof c.script, 'string', `${key} object ${c.pathId} has no script name`)
      assert.ok(Number.isSafeInteger(c.pathId) && Buffer.isBuffer(c.bytes) && c.fieldsAt >= 32 && c.fieldsAt <= c.bytes.length)
    }
  }
  assert.ok(count(lists.level0, 'TMPro.TextMeshProUGUI') > 0)
  assert.equal(count(lists.sharedassets0, 'LocalisedText'), 1)
  assert.equal(count(lists.sharedassets1, 'Server'), 8)
  assert.equal(count(lists.sharedassets1, 'ShopItemSO'), shopItems().length)
  assert.ok(count(lists.resources, 'viperOSK.OSK_LanguagePackage') > 0)
  const yellow = lists.sharedassets1.find((c) => c.script === 'Server' && c.gameObject === 'Server.Yellow1')
  assert.deepEqual(Object.keys(yellow), ['script', 'gameObject', 'name', 'pathId', 'bytes', 'fieldsAt'])
  const shopItem = lists.sharedassets1.find((c) => c.name === 'ShopItemSO_StorageBox3U')
  assert.equal(shopItem.script, 'ShopItemSO')
  assert.equal(shopItem.gameObject, null)
})

test('a truncated or damaged real file throws a clear error and never reads out of bounds', needsGame, () => {
  const level0 = asset('level0')
  assert.throws(() => components(level0.subarray(0, level0.length >> 1), managers()), /the header says \d+ bytes but the file has \d+/)
  assert.throws(() => hardware(asset('sharedassets1').subarray(0, 1 << 20), managers()), /truncated/)
  assert.throws(() => components(level0, level0), /not in the managers file/)
  assert.throws(() => hardware(level0, managers()), /expected sharedassets1\.assets/)
  assert.throws(() => wallUids(level0, managers()), /expected level1/)
  assert.throws(() => building(level0, managers()), /expected level1/)
  // Damage in the object table and in the data: each run either still parses or fails with one of our own errors.
  const started = performance.now()
  for (let round = 0; round < 60; round++) {
    const copy = Buffer.from(level0)
    const at = round < 30 ? 48 + ((round * 2267) % 68000) : 68192 + ((round * 6151) % (copy.length - 68200))
    copy.fill(round % 2 ? 0xff : 0x7f, at, at + 8)
    try { components(copy, managers()) } catch (e) { assert.match(e.message, CLEAN, `damage at byte ${at}`) }
  }
  assert.ok(performance.now() - started < 20_000, 'damaged files must fail fast')
})

test('a field that has moved is reported with its device and name', needsGame, () => {
  const copy = Buffer.from(asset('sharedassets1'))
  const server = components(copy, managers()).find((c) => c.script === 'Server' && c.gameObject === 'Server.Yellow1')
  // Offsets from the script's own fields: objectInHandType 68, maxProcessingSpeed 360 (100 and 392 from the object).
  assert.equal(server.bytes.readInt32LE(server.fieldsAt + 68), 1)
  server.bytes.writeInt32LE(9, server.fieldsAt + 68)
  assert.throws(() => hardware(copy, managers()), { message: /^Server "Server\.Yellow1" \(object \d+\): objectInHandType should be one of 1, 2, 3, found 9\./ })
  server.bytes.writeInt32LE(1, server.fieldsAt + 68)
  server.bytes.writeFloatLE(0, server.fieldsAt + 360)
  assert.throws(() => hardware(copy, managers()), /Server "Server\.Yellow1".*maxProcessingSpeed should be between/)
  server.bytes.writeFloatLE(0.05, server.fieldsAt + 360)
  assert.deepEqual(hardware(copy, managers()), devices())
})

test('storage and HBA figures match the game\'s SAN tutorial (text 377)', needsGame, () => {
  const text = localization().English.find((row) => row.uid === 377).text
  const numbers = (re) => text.match(re).slice(1).map(Number)
  const { storage, servers } = devices()
  const san = (device) => device.ports.map((group) => [group.count, group.kind, group.sanSpeedGbit])

  const [hbaPorts, hbaGbit] = numbers(/HBA card<\/color>[^\n]*?(\d+) ports x (\d+) Gbit/)
  assert.deepEqual([hbaPorts, hbaGbit], [2, 16])
  assert.deepEqual(san(storage.hbaCards[0]), [[hbaPorts, 'SAN', hbaGbit]])
  assert.match(text, /Fits only System X and RISC servers/)
  // System X and RISC are server types 0 and 1 (the order of customers' appTypes).
  for (const server of servers) assert.equal(server.hasHbaSlot, server.serverType <= 1, server.name)

  const [switchPorts, switchGbit] = numbers(/Storage switch<\/color>[^\n]*?(\d+) ports x (\d+) Gbit/)
  assert.deepEqual([switchPorts, switchGbit], [16, 32])
  assert.deepEqual(san(storage.switches[0]), [[switchPorts, 'SAN', switchGbit]])

  const [boxPorts, boxGbit, slots] = numbers(/Storage box<\/color>[^\n]*?(\d+) ports x (\d+) Gbit = \d+ Gbit and (\d+) disk slots/)
  assert.deepEqual([boxPorts, boxGbit, slots], [8, 32, 16])
  assert.deepEqual(san(storage.boxes[0]), [[boxPorts, 'SAN', boxGbit]])
  assert.equal(storage.boxes[0].diskSlots, slots)

  assert.match(text, /From 480 GB up to 7\.68 TB/)
  assert.deepEqual(storage.disks.map((disk) => disk.capacityGB), [480, 960, 1920, 3840, 7680])
})

test('every device joins to the shop catalogue and agrees with it', needsGame, () => {
  const items = shop()
  const hw = devices()
  const item = (device) => { const found = items.get(device.shopKey); assert.ok(found, `${device.name} has no shop item (${device.shopKey})`); return found }
  const portsOf = (device) => Object.fromEntries(device.ports.map((group) => [group.kind, group.count]))

  for (const server of hw.servers) {
    assert.deepEqual([item(server).typeId, item(server).itemId], [server.objectInHandType, server.prefabId], server.name)
    // The catalogue's Server1U and Server2U are the 3U and 7U servers.
    assert.equal(server.sizeInU, { 1: 3, 2: 7 }[item(server).typeId], server.name)
    assert.deepEqual(portsOf(server), { RJ45: 2 })
  }
  assert.equal(hw.servers.length, 8)

  // A switch is identified by switchType, not prefabID; routers and firewalls are sold under their own item types.
  const expected = { switch: 4, router: 11, firewall: 12 }
  for (const device of hw.switches) assert.deepEqual([item(device).typeId, item(device).itemId], [expected[device.kind], device.switchType], device.name)
  const switchPorts = Object.fromEntries(hw.switches.map((device) => [device.shopKey, portsOf(device)]))
  assert.deepEqual(switchPorts, {
    ShopItemSO_Switch_16RJ: { RJ45: 16 },
    ShopItemSO_Switch_4SFP: { SFP: 4 },
    ShopItemSO_Switch_32QSFP: { QSFP: 32 },
    ShopItemSO_Switch_4QSFP_16SFP: { SFP: 16, QSFP: 4 },
    'ShopItemSO_Router_4QSFP_16SFP 1': { SFP: 16, QSFP: 4 },
    'ShopItemSO_Firewall_4QSFP_16SFP 2': { SFP: 16, QSFP: 4 },
  })

  for (const panel of hw.patchPanels) assert.deepEqual([item(panel).typeId, item(panel).itemId], [panel.objectInHandType, panel.patchPanelType], panel.name)
  const panelKinds = Object.fromEntries(hw.patchPanels.map((panel) => [item(panel).displayName, Object.keys(portsOf(panel)).sort().join('+')]))
  assert.deepEqual(panelKinds, { 'Patch panel RJ45': 'RJ45', 'Patch panel Combo': 'RJ45+fibre', 'Patch panel Fiber': 'fibre' })

  // The shop sells SFP modules by the box: "5x SFP28 Module Fiber 25Gbps".
  for (const module of hw.sfpModules) {
    assert.equal(item(module).itemId, module.sfpType, module.name)
    assert.equal(module.prefabId, module.sfpType, module.name)
    assert.ok(item(module).displayName.startsWith(`${module.modulesPerBox}x `) && item(module).displayName.endsWith(` ${module.speedGbps}Gbps`), `${module.name}: ${item(module).displayName}`)
  }
  assert.equal(hw.sfpModules.length, 4)

  for (const disk of hw.storage.disks) {
    assert.deepEqual([item(disk).typeId, item(disk).itemId], [disk.objectInHandType, disk.prefabId], disk.name)
    const [, amount, unit] = item(disk).displayName.match(/^Storage Disk ([\d.]+)(GB|TB)$/)
    assert.equal(disk.capacityGB, Math.round(Number(amount) * (unit === 'TB' ? 1000 : 1)), disk.name)
  }
  for (const device of [...hw.storage.boxes, ...hw.storage.hbaCards, ...hw.storage.switches]) {
    assert.deepEqual([item(device).typeId, item(device).itemId], [device.objectInHandType, device.prefabId], device.name)
  }
  assert.equal(item(hw.storage.boxes[0]).displayName, `Storage Box ${hw.storage.boxes[0].sizeInU}U`)
  assert.equal(item(hw.storage.switches[0]).displayName, `Storage Switch ${hw.storage.switches[0].ports[0].count} x Fiber`)

  assert.deepEqual(hw.racks, [{ name: 'Rack_Lanberg_47U', positions: 47 }])
  assert.match(items.get('ShopItemSO_Rack47U').displayName, /47U/)
  assert.doesNotThrow(() => JSON.stringify(hw))
})

test('customer bases have the ports DC-Tools lists: 4 SFP, 16 SFP + 4 QSFP, 32 QSFP', needsGame, () => {
  const bases = customerBases(asset('level1'), managers())
  assert.deepEqual(bases.map((base) => base.customerBaseId), Array.from({ length: 34 }, (_, id) => id))
  const kinds = (base) => Object.fromEntries(['SFP', 'QSFP'].map((kind) => [kind, base.ports.filter((group) => group.kind === kind).reduce((sum, group) => sum + group.count, 0)]))
  let fitted = 0
  for (const base of bases) {
    const band = base.customerBaseId <= 8 ? { SFP: 4, QSFP: 0 } : base.customerBaseId <= 15 ? { SFP: 16, QSFP: 4 } : { SFP: 0, QSFP: 32 }
    assert.deepEqual(kinds(base), band, `base ${base.customerBaseId}`)
    assert.equal(base.portCount, band.SFP + band.QSFP)
    assert.equal(base.ports.reduce((sum, group) => sum + group.count, 0), base.portCount)
    for (const group of base.ports) {
      assert.equal(group.sfpTypeSupported, group.kind === 'SFP' ? 0 : 1)
      // Only a cage with a module in it has a speed: the copper SFP+ module, 10 Gbps.
      assert.deepEqual([group.sfpTypeInserted, group.speedGbps], group.sfpTypeInserted === undefined ? [undefined, null] : [0, 10])
      if (group.sfpTypeInserted !== undefined) fitted += group.count
    }
  }
  // The other route to the fitted cages: the scene holds one SFP module object for each, all of sfpType 0
  // (stored 16 bytes after the end of the UsableObject fields, as in the prefabs: link, speed, sfpType).
  const modules = components(asset('level1'), managers()).filter((c) => c.script === 'SFPModule')
  assert.equal(fitted, modules.length)
  assert.equal(fitted, 18)
  for (const module of modules) assert.equal(module.bytes.readInt32LE(module.fieldsAt + 340), 0)
})

test('shop card GUIDs cover the catalogue and the keys saves use', needsGame, () => {
  const cards = shopGuids(asset('level1'), asset('sharedassets1'), managers())
  const byGuid = new Map(cards.map((card) => [card.guid, card.key]))
  assert.equal(byGuid.size, cards.length)
  assert.deepEqual(cards.map((card) => card.key), shopItems().map((item) => item.key).sort())
  assert.equal(byGuid.get('5ddd8dba-1499-48dc-b64c-b4900e13b5f7'), 'ShopItemSO_Server_Yellow1')
  assert.equal(byGuid.get('3e2050c2-1aab-4541-8f17-a89979d569ed'), 'ShopItemSO_StorageBox3U')
  // shopItemUnlockStates stores each key as a length-prefixed string: 0x24 ('$', 36) and then the GUID.
  let saves = []
  try { saves = fs.readdirSync(savesDir()).filter((file) => file.toLowerCase().endsWith('.save')) } catch { /* no saves folder */ }
  for (const file of saves) {
    const text = fs.readFileSync(path.join(savesDir(), file)).latin1Slice()
    for (const [found] of text.matchAll(/\$[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g)) assert.ok(byGuid.has(found.slice(1)), `${file}: ${found.slice(1)}`)
  }
})

test('wall uids are in the order of a save\'s isWallOpened', needsGame, async (t) => {
  const uids = wallUids(asset('level1'), managers())
  assert.equal(uids.length, 631)
  assert.equal(new Set(uids).size, uids.length)
  await t.test(`against ${SAVE}`, needsSave, () => {
    const save = parse(fs.readFileSync(savePath))
    const isWallOpened = save.plain(save.root.values.isWallOpened)
    assert.equal(isWallOpened.length, uids.length)
    // The save lists the opened walls twice: as flags by wall index and as uids. They must name the same walls
    // in the same order.
    const opened = save.plain(save.root.values.openedWallUIDs)
    assert.equal(opened.length, 330)
    assert.deepEqual(uids.filter((_, index) => isWallOpened[index] === 1), opened)
  })
})

test('storage devices in a save use prefab ids from the device table', needsSave, () => {
  const save = parse(fs.readFileSync(savePath))
  const network = save.plain(save.root.values.networkData, 6)
  const { storage } = devices()
  const ids = (list) => list.map((device) => device.prefabId)
  assert.ok(network.storageBoxes.length && network.storageSwitches.length && network.storageDisks.length && network.hbaCards.length)
  for (const box of network.storageBoxes) {
    assert.ok(ids(storage.boxes).includes(box.prefabID))
    assert.equal(box.usedSlots.length, storage.boxes.find((b) => b.prefabId === box.prefabID).diskSlots)
  }
  for (const device of network.storageSwitches) assert.ok(ids(storage.switches).includes(device.prefabID))
  for (const disk of network.storageDisks) assert.ok(ids(storage.disks).includes(disk.prefabID), `disk prefab ${disk.prefabID}`)
  for (const card of network.hbaCards) assert.ok(ids(storage.hbaCards).includes(card.prefabID))
})
