// Reads string literals and constant values out of IL2CPP's global-metadata.dat, offline.
// The format is undocumented and changes between Unity versions. This layout was worked out from Data Center 1.2.1
// (Unity 6000.6, metadata version 108) and checked against values the game shows elsewhere (see the test), so any
// other version is refused instead of being read wrongly.

const MAGIC = 0xfab11baf
const SUPPORTED = [108]

const fail = (why) => { throw new Error(`Not a readable global-metadata.dat: ${why}`) }

// After the magic and the version the header is one (offset, size, count) triple of u32 per section.
// Listed here: [position of the triple, bytes per entry (0 = a blob without fixed entries)].
const SECTIONS = {
  literalOffsets: [0, 4],
  literalData: [1, 0],
  names: [2, 0],
  defaults: [7, 10],
  defaultData: [8, 0],
  fields: [11, 10],
  nestedTypes: [15, 4],
  types: [19, 66],
}
// Byte positions inside one 66-byte type definition.
const TYPE = { name: 0, namespace: 4, ownType: 8, fieldStart: 20, nestedStart: 32, fieldCount: 46, nestedCount: 50, flags: 58 }
const IS_ENUM = 2
// Longest name in the 1.2.1 file is 160 bytes; the cap keeps a corrupt index from scanning the whole file.
const MAX_NAME = 4096

const PRIMITIVES = {
  Boolean: 'bool', Char: 'char', SByte: 'sbyte', Byte: 'byte', Int16: 'short', UInt16: 'ushort', Int32: 'int',
  UInt32: 'uint', Int64: 'long', UInt64: 'ulong', Single: 'float', Double: 'double', String: 'string',
}

function openSections(buf) {
  if (!Buffer.isBuffer(buf)) fail('expected a Buffer')
  if (buf.length < 8 || buf.readUInt32LE(0) !== MAGIC) fail('wrong magic number')
  const version = buf.readInt32LE(4)
  if (!SUPPORTED.includes(version)) {
    throw new Error(`Unsupported global-metadata.dat version ${version}. Supported: ${SUPPORTED.join(', ')}.`)
  }
  // The first section starts where the header ends, which gives the number of triples. All of them are checked,
  // used or not: the last one ends at the end of the file, so this is what catches a file that lost its tail.
  const headerEnd = buf.length >= 12 ? buf.readUInt32LE(8) : 0
  const last = Math.max(...Object.values(SECTIONS).map(([position]) => position))
  if (headerEnd < 8 + (last + 1) * 12 || headerEnd > buf.length || (headerEnd - 8) % 12) fail('the header is cut short or not the known shape')
  for (let at = 8; at < headerEnd; at += 12) {
    if (buf.readUInt32LE(at) + buf.readUInt32LE(at + 4) > buf.length) fail('a section runs past the end of the file')
  }
  const sections = {}
  for (const [name, [position, entry]] of Object.entries(SECTIONS)) {
    const at = 8 + position * 12
    const start = buf.readUInt32LE(at)
    const size = buf.readUInt32LE(at + 4)
    const count = buf.readUInt32LE(at + 8)
    // Doubles as the layout check: a build that resized an entry fails here, not on a wrong value later.
    if (entry && size !== count * entry) fail(`section "${name}" has ${size} bytes for ${count} entries of ${entry}`)
    sections[name] = { start, size, count, bytes: buf.subarray(start, start + size) }
  }
  return sections
}

// Buffer methods throw a RangeError instead of reading out of bounds; this turns one into the same clear error.
function guarded(read) {
  try { return read() } catch (e) {
    if (e instanceof RangeError) fail('truncated or corrupt (a read ran past the end of the data)')
    throw e
  }
}

// Every string literal in the game's code, in table order.
export const stringLiterals = (buf) => guarded(() => {
  const { literalOffsets: table, literalData: data } = openSections(buf)
  // One more offset than literals: literal i runs from offset i to offset i + 1.
  if (table.count !== data.count + 1) fail('the string literal table does not match its data')
  const out = []
  let from = 0
  for (let i = 0; i < table.count; i++) {
    const to = table.bytes.readUInt32LE(i * 4)
    if (to < from || to > data.size) fail('a string literal offset is out of order or past the data')
    if (i) out.push(data.bytes.utf8Slice(from, to))
    from = to
  }
  return out
})

// IL2CPP's variable-length u32: the lead byte says how many bytes follow. Returns [value, next position].
function compressedUInt(blob, p) {
  const lead = blob.readUInt8(p)
  if (lead < 0x80) return [lead, p + 1]
  if (lead < 0xc0) return [((lead & 0x3f) << 8) | blob.readUInt8(p + 1), p + 2]
  if (lead < 0xe0) return [blob.readUInt32BE(p) & 0x1fffffff, p + 4]
  if (lead === 0xf0) return [blob.readUInt32LE(p + 1), p + 5]
  if (lead === 0xfe) return [0xfffffffe, p + 1]
  if (lead === 0xff) return [0xffffffff, p + 1]
  return fail(`unknown compressed integer lead byte 0x${lead.toString(16)}`)
}

// Signed values are zigzag encoded on top; all ones stands for the one value that would not fit.
const zigzag = (n) => (n === 0xffffffff ? -0x80000000 : n & 1 ? -(n >>> 1) - 1 : n >>> 1)

// Past 2^53 a JSON number would silently change, so those come back as text (as in assemblies.js).
const wide = (big) => (Number.isSafeInteger(Number(big)) ? Number(big) : String(big))

// A float widened to a double prints as 0.10000000149011612; this gives the shortest decimal that is the same float.
function shortFloat(value) {
  if (!Number.isFinite(value)) return String(value)
  for (let digits = 1; digits < 9; digits++) {
    const short = Number(value.toPrecision(digits))
    if (Math.fround(short) === value) return short
  }
  return value
}

// How each type's default is stored, settled against enum values and known .NET and Unity constants.
// Returns undefined for a value this reader should not guess at.
const DECODE = {
  bool: (blob, p) => [false, true][blob.readUInt8(p)],
  char: (blob, p) => String.fromCharCode(blob.readUInt16LE(p)),
  sbyte: (blob, p) => blob.readInt8(p),
  byte: (blob, p) => blob.readUInt8(p),
  short: (blob, p) => blob.readInt16LE(p),
  ushort: (blob, p) => blob.readUInt16LE(p),
  int: (blob, p) => zigzag(compressedUInt(blob, p)[0]),
  uint: (blob, p) => compressedUInt(blob, p)[0],
  long: (blob, p) => wide(blob.readBigInt64LE(p)),
  ulong: (blob, p) => wide(blob.readBigUInt64LE(p)),
  float: (blob, p) => shortFloat(blob.readFloatLE(p)),
  double: (blob, p) => { const value = blob.readDoubleLE(p); return Number.isFinite(value) ? value : String(value) },
  string: (blob, p) => {
    const [encoded, start] = compressedUInt(blob, p)
    const length = zigzag(encoded)
    if (length === -1) return null
    if (length < 0 || start + length > blob.length) return fail('a string constant runs past the default value data')
    return blob.utf8Slice(start, start + length)
  },
}

// Default values of const fields as { owner, name, type, value }. `owner` is spelled as assemblies.js spells a
// type (namespace-qualified, nested as Outer.Inner), so `${owner}.${name}` joins to its declarations.
// The type comes from the metadata itself: every default carries the index of the primitive it is stored as.
// A constant of an enum type is therefore reported with the enum's underlying type, and float and double values
// that are not finite come back as text ("NaN", "Infinity").
export const constants = (buf) => guarded(() => {
  const s = openSections(buf)
  const typeAt = (type, field) => type * SECTIONS.types[1] + TYPE[field]

  const name = (index) => {
    if (index >= s.names.size) fail('a name index is outside the name data')
    const end = s.names.bytes.subarray(index, index + MAX_NAME).indexOf(0)
    if (end < 0) fail('a name has no end')
    return s.names.bytes.utf8Slice(index, index + end)
  }

  // One pass over the types: who encloses whom, who owns each field, and which type index means which primitive.
  const outer = new Int32Array(s.types.count).fill(-1)
  const fieldOwner = new Int32Array(s.fields.count).fill(-1)
  const primitive = new Map()
  // Ranges may not add up to more than their tables hold; without this a corrupt file could loop for minutes.
  let nestedLeft = s.nestedTypes.count
  let fieldsLeft = s.fields.count
  for (let type = 0; type < s.types.count; type++) {
    const nestedCount = s.types.bytes.readUInt16LE(typeAt(type, 'nestedCount'))
    const nestedStart = s.types.bytes.readUInt16LE(typeAt(type, 'nestedStart'))
    if ((nestedLeft -= nestedCount) < 0) fail('nested type ranges overlap')
    for (let i = nestedStart; i < nestedStart + nestedCount; i++) {
      const inner = s.nestedTypes.bytes.readUInt32LE(i * 4)
      if (inner >= s.types.count) fail('a nested type index is outside the type table')
      outer[inner] = type
    }
    const fieldCount = s.types.bytes.readUInt16LE(typeAt(type, 'fieldCount'))
    const fieldStart = s.types.bytes.readUInt32LE(typeAt(type, 'fieldStart'))
    if ((fieldsLeft -= fieldCount) < 0) fail('field ranges overlap')
    if (fieldCount && fieldStart + fieldCount > s.fields.count) fail('a field range is outside the field table')
    fieldOwner.fill(type, fieldStart, fieldStart + fieldCount)
  }
  for (let type = 0; type < s.types.count; type++) {
    if (outer[type] >= 0) continue
    const typeName = name(s.types.bytes.readUInt32LE(typeAt(type, 'name')))
    if (Object.hasOwn(PRIMITIVES, typeName) && name(s.types.bytes.readUInt32LE(typeAt(type, 'namespace'))) === 'System') {
      primitive.set(s.types.bytes.readUInt16LE(typeAt(type, 'ownType')), PRIMITIVES[typeName])
    }
  }
  if (![...primitive.values()].includes('int')) fail('System.Int32 was not found, so the type layout is not the known one')

  const fullNames = new Map()
  const fullName = (type, depth = 0) => {
    if (fullNames.has(type)) return fullNames.get(type)
    if (depth > 40) fail('types nested too deeply')
    const own = name(s.types.bytes.readUInt32LE(typeAt(type, 'name')))
    const namespace = name(s.types.bytes.readUInt32LE(typeAt(type, 'namespace')))
    const full = outer[type] >= 0 ? `${fullName(outer[type], depth + 1)}.${own}` : namespace ? `${namespace}.${own}` : own
    fullNames.set(type, full)
    return full
  }

  const out = []
  for (let i = 0; i < s.defaults.count; i++) {
    const field = s.defaults.bytes.readUInt32LE(i * 10)
    if (field >= s.fields.count) fail('a default value points outside the field table')
    const owner = fieldOwner[field]
    // Anything not stored as a primitive is an array initialiser's raw bytes, not a constant.
    const type = primitive.get(s.defaults.bytes.readUInt16LE(i * 10 + 4))
    const data = s.defaults.bytes.readUInt32LE(i * 10 + 6)
    // No default without data exists in 1.2.1, so what one would mean is not known: skipped, not guessed.
    if (owner < 0 || !type || data === 0xffffffff) continue
    // Enum members are listed by the assembly reader already.
    if (s.types.bytes.readUInt32LE(typeAt(owner, 'flags')) & IS_ENUM) continue
    const ownerName = fullName(owner)
    // The compiler keeps array initialisers of 1, 2, 4 or 8 bytes here as byte, short, int or long fields; their
    // bytes are raw array data, which the constant decoding would misread.
    if (ownerName.startsWith('<PrivateImplementationDetails>')) continue
    const value = DECODE[type](s.defaultData.bytes, data)
    if (value !== undefined) out.push({ owner: ownerName, name: name(s.fields.bytes.readUInt32LE(field * 10)), type, value })
  }
  return out
})
