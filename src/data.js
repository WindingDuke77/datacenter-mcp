// Decodes game data out of the Unity asset files. Layouts were worked out from the shipped files and checked
// against known in-game values (see test/); fields whose meaning is not confirmed are named "unknown".
import fs from 'node:fs'
import vm from 'node:vm'
import { assetPath, cached, findGame } from './game.js'
import { declarations, loadTypes } from './assemblies.js'
import { INFERRED, building, components, customerBases, hardware, shopGuids, wallUids } from './assets.js'
import { constants, stringLiterals } from './metadata.js'

const align = (p) => p + ((4 - (p % 4)) % 4)
// Text as the game stores it: no control characters other than a line break, and valid UTF-8.
const isText = (s) => !/[\x00-\x09\x0b-\x1f\x7f\ufffd]/.test(s)

// ---- readable strings -------------------------------------------------------------------------------------------

// Runs of printable ASCII, as [text, occurrences], in first-seen order.
function printableStrings(buf, min) {
  const counts = new Map()
  let start = -1
  for (let i = 0; i <= buf.length; i++) {
    const c = buf[i]
    if (i < buf.length && c >= 32 && c < 127) { if (start < 0) start = i; continue }
    if (start >= 0 && i - start >= min) {
      const s = buf.latin1Slice(start, i)
      counts.set(s, (counts.get(s) ?? 0) + 1)
    }
    start = -1
  }
  return [...counts]
}

export const assetStrings = (key) => cached(assetPath(key), 'strings-v1', (buf) => printableStrings(buf, 5))

// IL2CPP metadata holds identifiers one per run; very long runs are concatenated string literals, not names.
export const codeNames = () =>
  cached(assetPath('metadata'), 'names-v1', (buf) => printableStrings(buf, 3).map(([s]) => s).filter((s) => s.length <= 120))

// The game's own classes with typed members, or null when MelonLoader has not generated its assemblies.
export const gameDeclarations = () => (fs.existsSync(assetPath('gameAssembly'))
  ? cached(assetPath('gameAssembly'), 'declarations-v2', (buf) => {
    // Constant values live only in the IL2CPP metadata; the assembly knows the field, the metadata its value.
    const values = new Map(codeConstants().map((c) => [`${c.owner}.${c.name}`, c.value]))
    return declarations(loadTypes(buf)).map((d) => (d.kind === 'field' && values.has(d.name)
      ? { ...d, kind: 'constant', declaration: `${d.declaration.replace(/^static /, 'const ')} = ${JSON.stringify(values.get(d.name))}` } : d))
  }, [assetPath('metadata')]) : null)

export function compile(pattern) {
  if (pattern.length > 200) throw new Error('Pattern too long (max 200 characters)')
  // "m" so that ^ and $ also anchor at the comment line of a text entry.
  try { return new RegExp(pattern, 'im') } catch (e) { throw new Error(e.message) }
}

const SEARCH_MS = 2000

// A pattern can backtrack for hours on the wrong text, and matching blocks every other tool while it runs, so the
// whole pass runs under vm's timeout, which stops a regular expression in the middle of a match.
export function search(items, pattern, limit, text = (x) => x) {
  const re = compile(pattern)
  const results = []
  let total = 0
  const run = () => {
    for (const item of items) {
      if (!re.test(text(item))) continue
      total++
      if (results.length < limit) results.push(item)
    }
  }
  try { vm.runInNewContext('run()', { run }, { timeout: SEARCH_MS }) } catch (e) {
    if (e.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw e
    throw new Error(`The pattern took more than ${SEARCH_MS / 1000} seconds to match and was stopped. Simplify it: avoid a repeated group that itself repeats, such as (a+)+ or (\\w+\\s?)+.`)
  }
  return { total, returned: results.length, results }
}

// ---- localization -----------------------------------------------------------------------------------------------

export function parseCsv(text) {
  const rows = []
  let row = [], field = '', quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c !== '"') field += c
      else if (text[i + 1] === '"') { field += '"'; i++ }
      else quoted = false
    } else if (c === '"' && field === '') quoted = true
    else if (c === ',') { row.push(field); field = '' }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = '' }
    else if (c !== '\r') field += c
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row) }
  return rows
}

// Each language is a Unity TextAsset: aligned name, then a length-prefixed UTF-8 CSV (uid,string[,description]).
const TABLE_PREFIX = 'localisation_DataCenter_'
export function languageTables(buf) {
  const tables = {}
  const pat = Buffer.from(TABLE_PREFIX)
  for (let i = buf.indexOf(pat); i >= 0; i = buf.indexOf(pat, i + 1)) {
    const nameLen = i >= 4 ? buf.readUInt32LE(i - 4) : 0
    if (nameLen < pat.length || nameLen > 80) continue
    const language = buf.latin1Slice(i + pat.length, i + nameLen).trim()
    const p = align(i + nameLen)
    const textLen = buf.readUInt32LE(p)
    if (textLen > 5_000_000 || p + 4 + textLen > buf.length) continue
    const text = buf.utf8Slice(p + 4, p + 4 + textLen)
    if (!text.startsWith('uid,')) continue // e.g. the translators' notes table
    tables[language] = parseCsv(text).slice(1)
      .filter((r) => /^\d+$/.test(r[0]))
      .map((r) => ({ uid: Number(r[0]), text: r[1] ?? '', comment: r.slice(2).join(',') }))
  }
  if (!Object.keys(tables).length) throw new Error('No language tables found in resources.assets. The game\'s data layout has probably changed.')
  return tables
}
export const localization = () => cached(assetPath('resources'), 'localization-v1', languageTables)

// ---- shop items and customers -----------------------------------------------------------------------------------

function readString(buf, p) {
  const len = buf.readUInt32LE(p)
  if (len > 200 || p + 4 + len > buf.length) return null
  const value = buf.utf8Slice(p + 4, p + 4 + len)
  return isText(value) ? { value, next: align(p + 4 + len) } : null
}

// Finds serialized objects by the prefix of their name and hands the position after the name to `read`.
function namedRecords(buf, prefix, read) {
  const pat = Buffer.from(prefix)
  const out = new Map()
  for (let i = buf.indexOf(pat); i >= 0; i = buf.indexOf(pat, i + 1)) {
    const len = i >= 4 ? buf.readUInt32LE(i - 4) : 0
    if (len < pat.length || len > 80 || i + len + 64 > buf.length) continue
    const key = buf.utf8Slice(i, i + len)
    if (!isText(key) || out.has(key)) continue
    let record = null
    try { record = read(align(i + len)) } catch { /* ran off the end of the file: not a real record */ }
    if (record) out.set(key, { key, ...record })
  }
  return [...out.values()]
}

// The game's ObjectInHand enum, which ShopItemSO.itemType holds. Server1U and Server2U are the 3U and 7U servers.
const ITEM_TYPES = [null, 'Server1U', 'Server2U', 'Server3U', 'Switch', 'Rack', 'CableSpinner', 'PatchPanel', 'SFPModule', 'SFPBox',
  'ModItem', 'Router', 'Firewall', 'TrashCan', 'StorageDisk', 'StorageBox', 'HBACard', 'StorageSwitch']

// namedRecords skips what it cannot read, so its result is held against the number of objects of that script class
// in the file's own object table: a record that went missing fails here, not as a shorter list.
export function complete(list, count, script) {
  if (!list.length || list.length !== count) {
    throw new Error(`Read ${list.length} of the ${count} ${script} objects in sharedassets1.assets. The game's data layout has probably changed.`)
  }
  return list
}
const checked = (script, read) => cached(assetPath('sharedassets1'), `${script}-v3`, (buf) =>
  complete(read(buf), components(buf, managers()).filter((c) => c.script === script).length, script), [assetPath('globalgamemanagers')])

// ShopItemSO fields in stored order: itemName, sprite, xpToUnlock, price, itemType, itemID, eol, isCustomColor.
export const shopItems = () => checked('ShopItemSO', readShopItems)
export const readShopItems = (buf) =>
  namedRecords(buf, 'ShopItemSO_', (p) => {
    const name = readString(buf, p)
    if (!name) return null
    p = name.next + 12 // object pointer (icon)
    const [unlockXp, price, typeId, itemId] = [0, 4, 8, 12].map((o) => buf.readInt32LE(p + o))
    const eol = buf.readFloatLE(p + 16)
    if (price < 0 || price > 10_000_000 || unlockXp < 0 || unlockXp > 10_000_000 || typeId < 0 || typeId > 200) return null
    return {
      displayName: name.value || null, price, unlockXp, typeId, type: ITEM_TYPES[typeId] ?? null, itemId,
      eolHours: eol > 0 && eol < 1000 ? eol : null, customColor: buf.readInt32LE(p + 20) === 1,
    }
  }).sort((a, b) => a.typeId - b.typeId || a.itemId - b.itemId)

export const SERVER_TYPES = ['system', 'risc', 'mainframe', 'gpu']

// CustomerItem fields in stored order: customerID, customerName, logo, appTypes, difficulty, reputation, sla, downtimeFinePerHour.
export const customers = () => checked('CustomerItem', readCustomers)
export const readCustomers = (buf) =>
  namedRecords(buf, 'CustomerItem_', (p) => {
    const id = buf.readInt32LE(p)
    const name = readString(buf, p + 4)
    if (!name || !name.value || id < 0 || id > 10_000) return null
    p = name.next + 12 // object pointer (logo)
    const count = buf.readInt32LE(p)
    if (count < 1 || count > 8) return null
    const units = Array.from({ length: count }, (_, k) => buf.readInt32LE(p + 4 + k * 4))
    p += 4 + count * 4
    return {
      id,
      name: name.value,
      // appTypes: units of 10,000 IOPS, in the order System X, RISC, Mainframe, GPU.
      iops: Object.fromEntries(SERVER_TYPES.map((t, k) => [t, (units[k] ?? 0) * 10_000])),
      reputation: buf.readInt32LE(p + 4),
      difficulty: buf.readInt32LE(p),
      sla: Number(buf.readFloatLE(p + 8).toFixed(3)),
      downtimeFinePerHour: buf.readInt32LE(p + 12),
    }
  }).map(({ key, ...c }) => ({ ...c, assetName: key })).sort((a, b) => a.id - b.id)

// ---- devices, scene objects, constants ------------------------------------------------------------------------------

const managers = () => fs.readFileSync(assetPath('globalgamemanagers'))

// `inferred` is this server's own wording, so it is added after the cache, which holds only what the file says.
export const hardwareTable = () => ({
  inferred: INFERRED,
  ...cached(assetPath('sharedassets1'), 'hardware-v2', (buf) => { const { inferred, ...table } = hardware(buf, managers()); return table }, [assetPath('globalgamemanagers')]),
})

// What only the game scene holds: customer bases, the GUID of each shop card, the UID of each wall and the building.
export const sceneData = () => cached(assetPath('level1'), 'scene-v4', (buf) => {
  const m = managers()
  return { customerBases: customerBases(buf, m), shopGuids: shopGuids(buf, fs.readFileSync(assetPath('sharedassets1')), m), wallUids: wallUids(buf, m), building: building(buf, m) }
}, [assetPath('sharedassets1'), assetPath('globalgamemanagers')])

export const assetObjects = (key) => cached(assetPath(key), 'objects-v1', (buf) =>
  components(buf, managers()).map((c) => ({ script: c.script, gameObject: c.gameObject, pathId: c.pathId, bytes: c.bytes.length })), [assetPath('globalgamemanagers')])

export const codeConstants = () => cached(assetPath('metadata'), 'constants-v1', (buf) => constants(buf))
// Which customers get a subnet or an internet request, by the order they are signed. The game keeps these as static
// arrays, which the metadata stores as bare bytes with no name, so they are written out here and checked against
// the file: after a game update that changes them the export says null instead of passing on old numbers.
const SIGN_UPS = { subnetSignUps: [3, 7, 9, 11, 13, 15, 17], internetSignUps: [5, 10, 12, 16] }
const signUps = () => cached(assetPath('metadata'), `signups-v1 ${JSON.stringify(SIGN_UPS)}`, (buf) => Object.fromEntries(Object.entries(SIGN_UPS).map(([key, list]) => {
  const bytes = Buffer.alloc(list.length * 4)
  list.forEach((n, i) => bytes.writeInt32LE(n, i * 4))
  return [key, buf.includes(bytes) ? list : null]
})))
export const codeStrings = () => cached(assetPath('metadata'), 'literals-v1', (buf) => stringLiterals(buf))

// Shop items with the GUID that saves use as the key of an item's unlock state.
export function shopCatalogue() {
  const guid = new Map(sceneData().shopGuids.map((g) => [g.key, g.guid]))
  return shopItems().map((item) => ({ ...item, guid: guid.get(item.key) ?? null }))
}

// ---- export for DC-Tools ----------------------------------------------------------------------------------------

const MODULE_KEYS = ['sfpRj45', 'sfpFiber10', 'sfpFiber25', 'qsfpFiber40'] // by sfpType

// Everything the DC-Tools planner and save editor take from the game, in one object.
export function dcToolsExport() {
  const hw = hardwareTable(), scene = sceneData()
  const shop = new Map(shopItems().map((i) => [i.key, i]))
  const constant = Object.fromEntries(codeConstants().map((c) => [`${c.owner}.${c.name}`, c.value]))
  const bare = (key) => key.replace('ShopItemSO_', '')
  const item = (shopKey, extra = {}) => {
    const s = shop.get(shopKey)
    if (!s) throw new Error(`No shop item ${shopKey}. The game's data layout has probably changed.`)
    return { key: bare(shopKey), itemId: s.itemId, price: s.price, unlockXp: s.unlockXp, ...(s.eolHours ? { eolHours: s.eolHours } : {}), ...extra }
  }
  const count = (device, kind) => device.ports.filter((p) => p.kind === kind).reduce((n, p) => n + p.count, 0)
  const network = (device, name) => {
    const rj45 = device.ports.find((p) => p.kind === 'RJ45')
    return item(device.shopKey, { name, sizeU: device.sizeInU, rj45: count(device, 'RJ45'), sfp: count(device, 'SFP'), qsfp: count(device, 'QSFP'), ...(rj45 ? { rj45Gbit: rj45.speedGbps } : {}) })
  }
  const plain = hw.switches.filter((s) => s.kind === 'switch')
  const pick = (test, what) => plain.find(test) ?? (() => { throw new Error(`No ${what} among the game's switches. The game's data layout has probably changed.`) })()
  const san = (device) => ({ ports: count(device, 'SAN'), portGbit: device.ports[0].sanSpeedGbit })
  const [box] = hw.storage.boxes, [hba] = hw.storage.hbaCards, [sanSwitch] = hw.storage.switches
  const anyServer = hw.servers[0], anyModule = hw.sfpModules[0]
  const bases = new Map(scene.customerBases.map((b) => [b.customerBaseId, b]))

  return {
    source: { buildId: findGame().buildId },
    notes: [
      'iops, Gbit figures and iopsPerGbit rest on two factors that are inferred, not read: speed x 100,000 = IOPS (the shop card of a 3U server says 5000 IOPS) and speed x 5 = Gbit/s (the module names say 10, 25 and 40 Gbps).',
      'eolHours is the end of life the shop shows. Device prefabs carry a separate eolTime that differs for some items; which the game applies is not confirmed.',
      'storage.parityDisks comes from the game\'s storage tutorial text, not from a stored value.',
      'Usable IPs per app are not in the game files and are not exported.',
      'customers[].basePorts and baseFittedModules are those of the customer base with the same number as the customer id, which assumes base N hosts customer N. The game assigns customers to bases at run time and a save often shows another pairing; in nine of ten saves checked the base a customer sat on still had the same number of ports as given here, in one it did not for 5 of 34 customers.',
      'building.floors are in wall index order: wallUids lists the ground floor walls first, then the second floor walls, then the one DMZ wall. floorPatchPanels.linksEach is half the ports of a built-in panel, which has one row of ports on each floor.',
      'building.dmz.price is not stored in the game files: 50,000 was read from the running game (MainGameManager.wallPriceInternet) and matches in-game text 299. building.wallPriceGrowth is not stored either: buying thirteen walls in the running game raised the price by exactly 2% each time, on both floors, from one shared counter. building.designerRoom.xpToUnlock is the code constant ComputerShop.designerRoomXpToUnlock.',
      'Confirmed in the running game: unlocking the Designer Room spends the XP, items ordered inside the Designer Room cost nothing, and the Internet device has IP 0.0.0.0 and no speed limit. The second floor is not gated: a ramp behind the east wall is open from the start, and only ordinary walls stand between it and the floor.',
      'building.designerRoom.configurationPriceFactor: a saved rack configuration costs this many times the shop price of its servers, switches and disks. The rack, a storage box, an HBA card, SFP modules and cables were not charged. Measured in the running game on three configurations: a 400 server and a 250 switch gave 780; a second 400 server made it 1,260; two 400 servers, a 250 and a 400 switch, a 15,000 storage box with two 400 disks, an HBA card, two SFP modules and a cable gave 2,700. Routers, firewalls, patch panels and storage switches were not measured.',
      'itemId on a shop item is the prefab number the game stores for it, for example as prefabID in a rack configuration (SaveData.rackTemplates), where kind is 0 server, 1 switch, 2 patch panel, 3 router, 4 firewall, 5 storage box, 6 storage switch and positionIndex counts rack positions from the top.',
      'serviceRequests: a customer\'s requests depend on the order it was signed, not on which customer it is. subnetSignUps and internetSignUps list the sign-up numbers (first customer signed = 1) that get that request; from networkFirstCustomer on every customer gets both. Storage requests start at storageFirstCustomer, only for System X and RISC apps, each for the larger of storageMinTB and storageTBPerAppValue x (app IOPS / 10,000) TB; a save shows that not every such app gets one, and the condition is not known. Checked against a save with all 34 customers.',
    ],
    iopsPerGbit: Math.round((anyServer.iops / anyServer.maxProcessingSpeed) / (anyModule.speedGbps / anyModule.speed)),
    serverPortGbit: anyServer.ports[0].speedGbps,
    customers: customers().map((c) => ({
      id: c.id, name: c.name.trim(), reputation: c.reputation, difficulty: c.difficulty, finePerHour: c.downtimeFinePerHour,
      basePorts: bases.get(c.id)?.portCount ?? null,
      // Cages of the customer base that come with a copper SFP+ module already in them.
      baseFittedModules: (bases.get(c.id)?.ports ?? []).filter((p) => p.sfpTypeInserted === 0).reduce((n, p) => n + p.count, 0),
      apps: Object.fromEntries(SERVER_TYPES.filter((t) => c.iops[t] > 0).map((t) => [t, { iops: c.iops[t] }])),
    })),
    servers: Object.fromEntries(SERVER_TYPES.map((type, k) => [type, Object.fromEntries(hw.servers.filter((s) => s.serverType === k)
      .map((s) => [`${s.sizeInU}u`, item(s.shopKey, { iops: s.iops, sizeU: s.sizeInU })]))])),
    switches: {
      access: network(pick((s) => count(s, 'RJ45') > 0, 'RJ45 switch'), '16 x RJ45 switch'),
      sfp4: network(pick((s) => count(s, 'SFP') > 0 && !count(s, 'QSFP'), 'SFP switch'), '4 x SFP switch'),
      aggregation: network(pick((s) => count(s, 'SFP') > 0 && count(s, 'QSFP') > 0, 'SFP and QSFP switch'), '16 x SFP + 4 x QSFP switch'),
      core: network(pick((s) => count(s, 'QSFP') > 0 && !count(s, 'SFP'), 'QSFP switch'), '32 x QSFP switch'),
      router: network(hw.switches.find((s) => s.kind === 'router'), 'Router'),
      firewall: network(hw.switches.find((s) => s.kind === 'firewall'), 'Firewall'),
    },
    modules: Object.fromEntries(hw.sfpModules.map((m) => [MODULE_KEYS[m.sfpType], item(m.shopKey, {
      name: (shop.get(m.shopKey).displayName ?? m.name).replace(/^\d+x /, ''),
      slot: m.sfpType === 3 ? 'qsfp' : 'sfp', gbit: m.speedGbps, medium: m.sfpType === 0 ? 'copper' : 'fibre', packSize: m.modulesPerBox,
    })])),
    rack: item('ShopItemSO_Rack47U', { name: 'Rack 47U', sizeU: hw.racks[0].positions }),
    patchPanels: hw.patchPanels.map((p) => item(p.shopKey, { name: shop.get(p.shopKey).displayName, sizeU: p.sizeInU, rj45: count(p, 'RJ45'), fibre: count(p, 'fibre') })),
    storage: {
      disks: hw.storage.disks.map((disk) => item(disk.shopKey, { name: shop.get(disk.shopKey).displayName, gb: disk.capacityGB })),
      box: item(box.shopKey, { name: shop.get(box.shopKey).displayName, sizeU: box.sizeInU, slots: box.diskSlots, ...san(box) }),
      hba: item(hba.shopKey, { name: shop.get(hba.shopKey).displayName, ...san(hba), serverTypes: SERVER_TYPES.filter((_, k) => hw.servers.some((s) => s.serverType === k && s.hasHbaSlot)) }),
      switch: item(sanSwitch.shopKey, { name: shop.get(sanSwitch.shopKey).displayName, sizeU: sanSwitch.sizeInU, ...san(sanSwitch) }),
      minDisksForRaid: constant['StorageBox.MinDisksForRaid'], parityDisks: 2,
      dataReductionRatio: constant['StorageBox.DataReductionRatio'], gbitPerTB: constant['SanNetwork.GbitPerTB'],
    },
    // The command centre's levels are spelled out in the game's own help text (uid 292): operators, XP once, coins an hour.
    commandCentre: (() => {
      const help = (localization().English?.find((row) => row.uid === 292)?.text ?? '').replaceAll('\\n', '\n')
      const levels = [...help.matchAll(/Level ?(\d)\s+(\d+) operators\s+One time cost: (\d+) XP\s+Cost: (\d+) \/h/g)].map((m) => ({ level: Number(m[1]), operators: Number(m[2]), xp: Number(m[3]), costPerHour: Number(m[4]) }))
      const reputation = Number(help.match(/Requirement of (\d+) reputation/)?.[1])
      if (!levels.length || !reputation) throw new Error('The command centre help text (uid 292) no longer reads as expected')
      return { reputation, levels }
    })(),
    serviceRequests: {
      reward: constant['ServiceRequests.SRMoneyReward'], incomePenaltyPerOpen: constant['ServiceRequests.IncomePenaltyPerOpenSR'],
      networkFirstCustomer: constant['ServiceRequests.AllNetworkSRsFirstCustomer'], storageFirstCustomer: constant['ServiceRequests.StorageSRFirstCustomer'],
      storageMinTB: constant['ServiceRequests.StorageSRMinTB'], storageTBPerAppValue: constant['ServiceRequests.StorageSRTBPerAppValue'],
      subnetIopsShare: constant['CreateSubnetAndMoveServersSR.RequiredAppIOPSShare'], ...signUps(),
    },
    shopUnlocks: scene.shopGuids.map(({ guid, key }) => ({ guid, key: bare(key), name: shop.get(key)?.displayName ?? bare(key) })),
    wallUids: scene.wallUids,
    building: {
      floors: scene.building.floors,
      dmz: { price: 50000, ...scene.building.dmz },
      wallPrice: scene.building.wallPrice, wallPriceGrowth: 1.02,
      floorPatchPanels: scene.building.floorPatchPanels,
      designerRoom: { xpToUnlock: constant['ComputerShop.designerRoomXpToUnlock'], ...scene.building.designerRoom, configurationPriceFactor: 1.2 },
    },
  }
}
