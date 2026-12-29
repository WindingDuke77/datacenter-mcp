// Reads Data Center save files (.NET BinaryFormatter). Read-only: nothing here writes to the saves folder.
import fs from 'node:fs'
import path from 'node:path'
import { savesDir, savePath } from './game.js'

const BINARY_TYPES = ['Primitive', 'String', 'Object', 'SystemClass', 'Class', 'ObjectArray', 'StringArray', 'PrimitiveArray']
const PRIMITIVES = {
  1: ['Boolean', 1], 2: ['Byte', 1], 3: ['Char', 1], 5: ['Decimal', 0], 6: ['Double', 8], 7: ['Int16', 2], 8: ['Int32', 4],
  9: ['Int64', 8], 10: ['SByte', 1], 11: ['Single', 4], 12: ['TimeSpan', 8], 13: ['DateTime', 8], 14: ['UInt16', 2],
  15: ['UInt32', 4], 16: ['UInt64', 8],
}

// Length-prefixed string with a 7-bit encoded length.
function readString(buf, p) {
  let len = 0, shift = 0, n = 0
  for (;;) {
    const byte = buf[p + n++]
    len |= (byte & 0x7f) << shift
    if (!(byte & 0x80) || n >= 5) break
    shift += 7
  }
  return { value: buf.toString('utf8', p + n, p + n + len), next: p + n + len }
}

// A ClassWithMembersAndTypes record (0x05): object id, class name, member names, member types, library id, values.
function readClassRecord(buf, name) {
  const pat = Buffer.from(name)
  for (let at = buf.indexOf(pat); at >= 0; at = buf.indexOf(pat, at + 1)) {
    if (at < 6 || buf[at - 1] !== pat.length || buf[at - 6] !== 0x05) continue
    let p = at + pat.length
    const count = buf.readInt32LE(p)
    if (count < 1 || count > 500) continue
    p += 4
    const members = []
    for (let m = 0; m < count; m++) {
      const s = readString(buf, p)
      members.push({ name: s.value })
      p = s.next
    }
    for (const member of members) member.kind = buf[p++]
    for (const member of members) {
      if (member.kind === 0 || member.kind === 7) member.detail = buf[p++]
      else if (member.kind === 3) { const s = readString(buf, p); member.detail = s.value; p = s.next }
      else if (member.kind === 4) { const s = readString(buf, p); member.detail = s.value; p = s.next + 4 }
    }
    return { members, valuesAt: p + 4 } // skip the library id
  }
  return null
}

const describe = (m) => {
  const kind = BINARY_TYPES[m.kind] ?? `type${m.kind}`
  if (m.kind === 0 || m.kind === 7) return `${kind}:${PRIMITIVES[m.detail]?.[0] ?? m.detail}`
  return typeof m.detail === 'string' ? `${kind}:${m.detail.split(',')[0]}` : kind
}

// Walks the member values that follow a class record. Stops at the first value it cannot size (an inline object),
// so later members are simply absent from the result.
function readValues(buf, record) {
  const values = {}
  let p = record.valuesAt, skip = 0
  for (const m of record.members) {
    if (skip > 0) { skip--; values[m.name] = null; continue }
    if (m.kind === 0) {
      const [type, size] = PRIMITIVES[m.detail] ?? []
      if (!size) break
      values[m.name] = type === 'Single' ? buf.readFloatLE(p) : type === 'Int32' ? buf.readInt32LE(p)
        : type === 'Boolean' ? buf[p] === 1 : type === 'Double' ? buf.readDoubleLE(p) : { offset: p, type }
      p += size
      continue
    }
    const tag = buf[p]
    if (tag === 0x09) { values[m.name] = { ref: buf.readInt32LE(p + 1) }; p += 5 }
    else if (tag === 0x0a) { values[m.name] = null; p += 1 }
    else if (tag === 0x0d) { values[m.name] = null; skip = buf[p + 1] - 1; p += 2 }
    else if (tag === 0x0e) { values[m.name] = null; skip = buf.readInt32LE(p + 1) - 1; p += 5 }
    else if (tag === 0x06) { const s = readString(buf, p + 5); values[m.name] = s.value; p = s.next }
    else break
  }
  return values
}

export function listSaves() {
  const dir = savesDir()
  let files
  try { files = fs.readdirSync(dir) } catch { throw new Error(`Saves folder not found: ${dir}. Set DATACENTER_SAVES to override.`) }
  return files.filter((f) => f.toLowerCase().endsWith('.save')).map((file) => {
    const stat = fs.statSync(path.join(dir, file))
    let meta = null
    try { meta = fs.readFileSync(path.join(dir, file.replace(/\.save$/i, '.meta')), 'utf8').slice(0, 500) } catch { /* no .meta */ }
    return { file, bytes: stat.size, modified: stat.mtime.toISOString(), meta }
  }).sort((a, b) => b.modified.localeCompare(a.modified))
}

export function saveSummary(file, classNames = ['SaveData', 'PlayerData']) {
  const full = savePath(file)
  const buf = fs.readFileSync(full)
  const records = Object.fromEntries(classNames.map((n) => [n, readClassRecord(buf, n)]))
  const save = records.SaveData ?? readClassRecord(buf, 'SaveData')
  const player = records.PlayerData ?? readClassRecord(buf, 'PlayerData')
  const saveValues = save ? readValues(buf, save) : {}
  const playerValues = player ? readValues(buf, player) : {}

  // shopItemUnlockStates: a GUID string (length byte 0x24) followed directly by the unlocked flag.
  let shopTotal = 0, shopUnlocked = 0
  const text = buf.latin1Slice(0, buf.length)
  for (const m of text.matchAll(/\$[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g)) {
    shopTotal++
    if (buf[m.index + 37] === 1) shopUnlocked++
  }

  return {
    file,
    bytes: buf.length,
    modified: fs.statSync(full).mtime.toISOString(),
    saveName: typeof saveValues.nameOfSave === 'string' ? saveValues.nameOfSave : null,
    version: saveValues.version ?? null,
    coins: playerValues.coins ?? null,
    xp: playerValues.xp ?? null,
    reputation: playerValues.reputation ?? null,
    wallPrice: saveValues.wallPrice ?? null,
    saveComplete: saveValues.saveComplete ?? null,
    shopUnlocks: { total: shopTotal, unlocked: shopUnlocked },
    classes: Object.fromEntries(Object.entries(records).map(([n, r]) =>
      [n, r ? r.members.map((m) => ({ name: m.name, type: describe(m) })) : null])),
  }
}
