// Decodes game data out of the Unity asset files. Layouts were worked out from the shipped files and checked
// against known in-game values (see test/); fields whose meaning is not confirmed are named "unknown".
import { assetPath, cached } from './game.js'

const align = (p) => p + ((4 - (p % 4)) % 4)
const PRINTABLE = /^[\x20-\x7e]*$/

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

export function compile(pattern) {
  if (pattern.length > 200) throw new Error('Pattern too long (max 200 characters)')
  try { return new RegExp(pattern, 'i') } catch (e) { throw new Error(e.message) }
}

// shortcut: a hostile pattern can still backtrack for a long time on a 2000-character line; fine for a local,
// single-user server, move matching to a worker with a timeout if this is ever exposed to untrusted callers.
export function search(items, pattern, limit, text = (x) => x) {
  const re = compile(pattern)
  const results = []
  let total = 0
  for (const item of items) {
    if (!re.test(text(item).slice(0, 2000))) continue
    total++
    if (results.length < limit) results.push(item)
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
export const localization = () => cached(assetPath('resources'), 'localization-v1', (buf) => {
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
  return tables
})

// ---- shop items and customers -----------------------------------------------------------------------------------

function readString(buf, p) {
  const len = buf.readUInt32LE(p)
  if (len > 200 || p + 4 + len > buf.length) return null
  const value = buf.latin1Slice(p + 4, p + 4 + len)
  return PRINTABLE.test(value.replace(/\n/g, ' ')) ? { value, next: align(p + 4 + len) } : null
}

// Finds serialized objects by the prefix of their name and hands the position after the name to `read`.
function namedRecords(buf, prefix, read) {
  const pat = Buffer.from(prefix)
  const out = new Map()
  for (let i = buf.indexOf(pat); i >= 0; i = buf.indexOf(pat, i + 1)) {
    const len = i >= 4 ? buf.readUInt32LE(i - 4) : 0
    if (len < pat.length || len > 80 || i + len + 64 > buf.length) continue
    const key = buf.latin1Slice(i, i + len)
    if (!PRINTABLE.test(key) || out.has(key)) continue
    let record = null
    try { record = read(align(i + len)) } catch { /* ran off the end of the file: not a real record */ }
    if (record) out.set(key, { key, ...record })
  }
  return [...out.values()]
}

export const shopItems = () => cached(assetPath('sharedassets1'), 'shop-v1', (buf) =>
  namedRecords(buf, 'ShopItemSO_', (p) => {
    const name = readString(buf, p)
    if (!name) return null
    p = name.next + 12 // object pointer (icon)
    const [unlockXp, price, typeId, itemId] = [0, 4, 8, 12].map((o) => buf.readInt32LE(p + o))
    if (price < 0 || price > 10_000_000 || unlockXp < 0 || unlockXp > 10_000_000 || typeId < 0 || typeId > 200) return null
    return { displayName: name.value || null, price, unlockXp, typeId, itemId }
  }).sort((a, b) => a.typeId - b.typeId || a.itemId - b.itemId))

export const SERVER_TYPES = ['system', 'risc', 'mainframe', 'gpu']

export const customers = () => cached(assetPath('sharedassets1'), 'customers-v1', (buf) =>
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
      // Stored in units of 10,000 IOPS, in the order System X, RISC, Mainframe, GPU.
      iops: Object.fromEntries(SERVER_TYPES.map((t, k) => [t, (units[k] ?? 0) * 10_000])),
      reputation: buf.readInt32LE(p + 4),
      unknownInt1: buf.readInt32LE(p),
      unknownFloat: Number(buf.readFloatLE(p + 8).toFixed(3)),
      unknownInt2: buf.readInt32LE(p + 12),
    }
  }).map(({ key, ...c }) => ({ ...c, assetName: key })).sort((a, b) => a.id - b.id))

// Shop keys for the items DC-Tools prices. Server colours were matched to types by price against DC-Tools.
const SERVER_KEYS = { system: 'Yellow', risc: 'Blue', mainframe: 'Purple', gpu: 'Green' }

export function dcToolsExport() {
  const price = Object.fromEntries(shopItems().map((i) => [i.key, i.price]))
  const p = (key) => price[`ShopItemSO_${key}`] ?? null
  return {
    notes: [
      'customers: "switch", "image" and "usable_ips" are not decoded from the game files and are null; keep the existing values from companies.json.',
      'customers: ids start at 1 as in companies.json (game id + 1).',
      'prices: server colours map to types as Yellow=System X, Blue=RISC, Purple=Mainframe, Green=GPU; 1=3U, 2=7U.',
    ],
    customers: customers().map((c) => ({
      id: c.id + 1,
      name: c.name,
      switch: null,
      rep: c.reputation,
      image: null,
      requirements: Object.fromEntries(SERVER_TYPES.map((t) => [t, { iops: c.iops[t], usable_ips: null }])),
    })),
    prices: {
      SERVER_PRICES: Object.fromEntries(Object.entries(SERVER_KEYS).map(([t, colour]) => [t, { '3u': p(`Server_${colour}1`), '7u': p(`Server_${colour}2`) }])),
      SWITCH_PRICES: { tor: p('Switch_16RJ'), core: p('Switch_32QSFP'), agg: p('Switch_4QSFP_16SFP'), sfp4: p('Switch_4SFP') },
      RACK_PRICE: p('Rack47U'),
      MODULE_PRICES: { sfp_pack: p('SFP_RJ45'), sfp_fiber10_pack: p('SFP_Fiber10'), sfp28_fiber25_pack: p('SFP_Fiber25'), qsfp_pack: p('SFP_Fiber40') },
      ROUTER_PRICE: p('Router_4QSFP_16SFP 1'),
      FIREWALL_PRICE: p('Firewall_4QSFP_16SFP 2'),
      STORAGE_PRICES: {
        box: p('StorageBox3U'), hba: p('StorageHBA'), switch: p('StorageSwitch'),
        disks: Object.fromEntries(['480GB', '960GB', '1.92TB', '3.84TB', '7.68TB'].map((d) => [d, p(`StorageDisk${d}`)])),
      },
      all: price,
    },
  }
}
