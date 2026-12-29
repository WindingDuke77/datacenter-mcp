// Reads a .NET BinaryFormatter stream (MS-NRBF), the format of the game's save files. Parsing only: nothing is
// instantiated or executed, and every length is checked against the file before it is used.

const MAX_ARRAY = 5_000_000
const MAX_DEPTH = 200
// Nulls take no bytes in the file, so a few bytes can declare millions of array items or members. Both limits are
// far above a real save (the largest seen, 4 MB, holds under a million slots).
const MAX_SLOTS = 20_000_000
const MAX_NODES = 2_000_000

class Ref { constructor(id) { this.id = id } }
class Nulls { constructor(count) { this.count = count } }
const END = Symbol('end')

// Returns { root, byClass, classes, plain }.
//   root     the top object as { class, values }, values holding primitives, Refs, arrays and nested objects
//   byClass  class name -> the objects of it that can be reached from the root, in stored order
//   classes  class name -> [{ name, kind, detail }] as declared in the stream
//   plain    (value, depth, budget) -> the value with references followed, Lists and Dictionaries unwrapped
export function parse(buf) {
  let p = 0, depth = 0, slots = 0
  const objects = new Map()
  const metaById = new Map()
  const classes = new Map()
  const fail = (why) => { throw new Error(`Not a readable save: ${why} at byte ${p}`) }
  const need = (n) => { if (n < 0 || p + n > buf.length) fail('file ends early') }
  const u8 = () => { need(1); return buf[p++] }
  const i32 = () => { need(4); p += 4; return buf.readInt32LE(p - 4) }
  const fixed = (size, read) => { need(size); p += size; return read.call(buf, p - size) }
  const big = (read) => { const v = fixed(8, read); return Number.isSafeInteger(Number(v)) ? Number(v) : String(v) }
  const length = () => { const n = i32(); if (n < 0 || n > MAX_ARRAY) fail(`array length ${n}`); return n }
  // Counts every array item and object member the stream declares, whether or not it takes bytes.
  const claim = (n) => { if ((slots += n) > MAX_SLOTS) fail(`more than ${MAX_SLOTS} array items and members`); return n }
  const str = () => {
    let len = 0
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = u8()
      len |= (byte & 0x7f) << shift
      if (!(byte & 0x80)) break
    }
    need(len)
    p += len
    return buf.utf8Slice(p - len, p)
  }

  function primitive(type) {
    switch (type) {
      case 1: return u8() === 1
      case 2: return u8()
      case 3: { const lead = u8(); const extra = lead < 0x80 ? 0 : lead < 0xe0 ? 1 : lead < 0xf0 ? 2 : 3; need(extra); p += extra; return buf.utf8Slice(p - extra - 1, p) }
      case 5: return Number(str())
      case 6: return fixed(8, buf.readDoubleLE)
      case 7: return fixed(2, buf.readInt16LE)
      case 8: return i32()
      case 9: case 12: case 13: return big(buf.readBigInt64LE)
      case 10: return fixed(1, buf.readInt8)
      case 11: return fixed(4, buf.readFloatLE)
      case 14: return fixed(2, buf.readUInt16LE)
      case 15: return fixed(4, buf.readUInt32LE)
      case 16: return big(buf.readBigUInt64LE)
      case 17: return null
      case 18: return str()
      default: return fail(`unknown primitive type ${type}`)
    }
  }

  // Extra type information that follows a member or element kind.
  const typeDetail = (kind) => {
    if (kind === 0 || kind === 7) return u8()
    if (kind === 3) return str()
    if (kind === 4) { const name = str(); i32(); return name }
    return null
  }

  function elements(count) {
    const out = []
    while (out.length < count) {
      const value = record()
      if (value === END) fail('stream ends inside an array')
      if (value instanceof Nulls) for (let k = 0; k < value.count && out.length < count; k++) out.push(null)
      else out.push(value)
    }
    return out
  }

  function instance(id, meta) {
    if (!meta) fail('object refers to a class that was not declared')
    claim(meta.members.length)
    const object = { class: meta.name, values: {} }
    objects.set(id, object)
    let skip = 0
    for (const member of meta.members) {
      if (skip > 0) { skip--; object.values[member.name] = null; continue }
      const value = member.kind === 0 ? primitive(member.detail) : record()
      if (value === END) fail('stream ends inside an object')
      if (value instanceof Nulls) { skip = value.count - 1; object.values[member.name] = null } else object.values[member.name] = value
    }
    return object
  }

  function record() {
    if (++depth > MAX_DEPTH) fail('nesting too deep')
    try {
      const type = u8()
      switch (type) {
        case 1: { const id = i32(); return instance(id, metaById.get(i32())) }
        case 4: case 5: {
          const id = i32(), name = str(), count = i32()
          if (count < 0 || count > 10_000) fail(`member count ${count}`)
          const names = Array.from({ length: count }, str)
          const kinds = names.map(u8)
          const members = names.map((member, k) => ({ name: member, kind: kinds[k] }))
          for (const member of members) member.detail = typeDetail(member.kind)
          if (type === 5) i32() // library id
          const meta = { name, members }
          metaById.set(id, meta)
          if (!classes.has(name)) classes.set(name, members)
          return instance(id, meta)
        }
        case 6: { const id = i32(), value = str(); objects.set(id, value); return value }
        case 7: {
          const id = i32(), shape = u8(), rank = i32()
          if (rank < 1 || rank > 8) fail(`array rank ${rank}`)
          let total = 1
          for (let k = 0; k < rank; k++) total *= length()
          if (total > MAX_ARRAY) fail(`array length ${total}`)
          claim(total)
          if (shape >= 3) for (let k = 0; k < rank; k++) i32() // lower bounds
          const kind = u8(), detail = typeDetail(kind)
          const items = kind === 0 ? Array.from({ length: total }, () => primitive(detail)) : elements(total)
          objects.set(id, items)
          return items
        }
        case 8: return primitive(u8())
        case 9: return new Ref(i32())
        case 10: return null
        case 11: return END
        case 12: i32(); str(); return record()
        case 13: return new Nulls(u8())
        case 14: return new Nulls(i32())
        case 15: {
          const id = i32(), count = claim(length()), kind = u8()
          const items = Array.from({ length: count }, () => primitive(kind))
          objects.set(id, items)
          return items
        }
        case 16: case 17: { const id = i32(), items = elements(claim(length())); objects.set(id, items); return items }
        default: return fail(`unsupported record type ${type}`)
      }
    } finally { depth-- }
  }

  if (u8() !== 0) fail('no BinaryFormatter header')
  const rootId = i32()
  p += 12 // header id, major and minor version
  while (record() !== END) { /* objects register themselves by id */ }
  const root = objects.get(rootId)
  if (!root || !root.values) fail('no root object')

  // `budget` is shared by the calls that build one answer: references can make a small save unfold without end,
  // so the walk stops with a RangeError once it has visited `budget.left` values.
  const plain = (value, levels = 4, budget = { left: MAX_NODES }) => {
    if (--budget.left < 0) throw new RangeError('This part of the save is too large to show in one answer')
    const v = value instanceof Ref ? objects.get(value.id) ?? null : value
    if (v === null || typeof v !== 'object') return v
    if (Array.isArray(v)) return levels > 0 ? v.map((item) => plain(item, levels - 1, budget)) : `[${v.length} items]`
    const m = v.values
    // A List keeps spare capacity after its items, so its count is _size, not the length of the array behind it;
    // a Dictionary with no entries has no KeyValuePairs member.
    if (v.class.startsWith('System.Collections.Generic.List`1')) {
      if (levels <= 0) return `[${m._size} items]`
      const items = plain(m._items, levels, budget)
      return Array.isArray(items) ? items.slice(0, m._size) : items
    }
    if (v.class.startsWith('System.Collections.Generic.Dictionary`2')) return m.KeyValuePairs === undefined ? [] : plain(m.KeyValuePairs, levels, budget)
    const members = Object.keys(m)
    if (members.length === 1 && members[0] === 'value__') return m.value__ // an enum
    if (levels <= 0) return `<${v.class}>`
    return Object.fromEntries(Object.entries(m).map(([name, item]) => [name, plain(item, levels - 1, budget)]))
  }

  // Collected by walking from the root, not while reading: the array behind a List of structs also holds
  // default-valued entries for its spare capacity, which are not part of the save's content.
  // Children go on the stack last-first so that they come off in stored order.
  const byClass = new Map()
  const seen = new Set()
  const stack = [root]
  while (stack.length) {
    let v = stack.pop()
    if (v instanceof Ref) v = objects.get(v.id)
    if (v === null || v === undefined || typeof v !== 'object' || seen.has(v)) continue
    seen.add(v)
    if (Array.isArray(v)) { if (typeof v[0] === 'object') for (let k = v.length - 1; k >= 0; k--) stack.push(v[k]); continue }
    const m = v.values
    if (v.class.startsWith('System.Collections.Generic.List`1')) {
      const items = m._items instanceof Ref ? objects.get(m._items.id) : m._items
      if (Array.isArray(items)) for (let k = Math.min(m._size, items.length) - 1; k >= 0; k--) stack.push(items[k])
      continue
    }
    if (!byClass.has(v.class)) byClass.set(v.class, [])
    byClass.get(v.class).push(v)
    const values = Object.values(m)
    for (let k = values.length - 1; k >= 0; k--) stack.push(values[k])
  }

  return { root, byClass, classes, plain }
}
