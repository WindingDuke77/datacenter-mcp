// Reads classes, fields and method signatures out of a .NET assembly (ECMA-335 metadata), offline.
// Aimed at the proxy assemblies Il2CppInterop generates under MelonLoader/Il2CppAssemblies: the plumbing it adds
// is hidden so a type reads as it does in the game's own code. Layouts follow ECMA-335 partition II (II.22-II.25).

const fail = (why) => { throw new Error(`Not a readable .NET assembly: ${why}`) }

// ---- metadata tables (II.22) --------------------------------------------------------------------------------------

// Coded indexes: which table each tag value points at (II.24.2.6). -1 is an unused tag.
const CODED = {
  TypeDefOrRef: [0x02, 0x01, 0x1b],
  HasConstant: [0x04, 0x08, 0x17],
  HasCustomAttribute: [0x06, 0x04, 0x01, 0x02, 0x08, 0x09, 0x0a, 0x00, 0x0e, 0x17, 0x14, 0x11, 0x1a, 0x1b, 0x20, 0x23, 0x26, 0x27, 0x28, 0x2a, 0x2c, 0x2b],
  HasFieldMarshal: [0x04, 0x08],
  HasDeclSecurity: [0x02, 0x06, 0x20],
  MemberRefParent: [0x02, 0x01, 0x1a, 0x06, 0x1b],
  HasSemantics: [0x14, 0x17],
  MethodDefOrRef: [0x06, 0x0a],
  MemberForwarded: [0x04, 0x06],
  Implementation: [0x26, 0x23, 0x27],
  CustomAttributeType: [-1, -1, 0x06, 0x0a, -1],
  ResolutionScope: [0x00, 0x1a, 0x23, 0x01],
  TypeOrMethodDef: [0x02, 0x06],
}
const tagBits = (name) => Math.ceil(Math.log2(CODED[name].length))

// One entry per table id, in order. Columns: 2/4 = fixed bytes, s/g/b = #Strings/#GUID/#Blob index,
// #N = row in table N (decimal), a name = coded index. Every table is listed because a table's position depends on
// the row sizes of all the tables before it.
const TABLES = [
  '2 s g g g', 'ResolutionScope s s', '4 s s TypeDefOrRef #4 #6', '#4', '2 s b', '#6', '4 2 2 s b #8', '#8',
  '2 2 s', '#2 TypeDefOrRef', 'MemberRefParent s b', '2 HasConstant b', 'HasCustomAttribute CustomAttributeType b',
  'HasFieldMarshal b', '2 HasDeclSecurity b', '2 4 #2', '4 #4', 'b', '#2 #20', '#20', '2 s TypeDefOrRef', '#2 #23',
  '#23', '2 s b', '2 #6 HasSemantics', '#2 MethodDefOrRef MethodDefOrRef', 's', 'b', '2 MemberForwarded s #26',
  '4 #4', '4 4', '4', '4 2 2 2 2 4 b s s', '4', '4 4 4', '2 2 2 2 4 b s s b', '4 #35', '4 4 4 #35', '4 s b',
  '4 4 s s Implementation', '4 4 s Implementation', '#2 #2', '2 2 TypeOrMethodDef s', 'MethodDefOrRef b',
  '#42 TypeDefOrRef',
]
const T = { TypeRef: 1, TypeDef: 2, Field: 4, MethodDef: 6, Param: 8, Constant: 0x0b, PropertyMap: 0x15, Property: 0x17, MethodSemantics: 0x18, TypeSpec: 0x1b, NestedClass: 0x29, GenericParam: 0x2a }

// ---- file layout (II.25) ------------------------------------------------------------------------------------------

// Returns the metadata streams by name, each a view into `buf`.
function metadataStreams(buf) {
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) fail('no MZ header')
  const pe = buf.readUInt32LE(0x3c)
  if (buf.readUInt32LE(pe) !== 0x4550) fail('no PE signature')
  const sectionCount = buf.readUInt16LE(pe + 6)
  const optional = pe + 24
  const magic = buf.readUInt16LE(optional)
  if (magic !== 0x10b && magic !== 0x20b) fail('unknown optional header')
  const directories = optional + (magic === 0x20b ? 112 : 96)
  const sections = optional + buf.readUInt16LE(pe + 20)
  const toOffset = (rva) => {
    for (let s = sections; s < sections + sectionCount * 40; s += 40) {
      const start = buf.readUInt32LE(s + 12)
      if (rva >= start && rva < start + buf.readUInt32LE(s + 16)) return rva - start + buf.readUInt32LE(s + 20)
    }
    return fail(`address 0x${rva.toString(16)} is in no section`)
  }
  const cliRva = buf.readUInt32LE(directories - 4) > 14 ? buf.readUInt32LE(directories + 14 * 8) : 0
  if (!cliRva) fail('no CLI header (a native DLL, not .NET)')
  const root = toOffset(buf.readUInt32LE(toOffset(cliRva) + 8))
  if (buf.readUInt32LE(root) !== 0x424a5342) fail('no metadata signature')
  let p = root + 16 + buf.readUInt32LE(root + 12)
  const count = buf.readUInt16LE(p + 2)
  p += 4
  const streams = {}
  for (let i = 0; i < count; i++) {
    const start = root + buf.readUInt32LE(p)
    const end = start + buf.readUInt32LE(p + 4)
    const nameEnd = buf.indexOf(0, p + 8)
    if (nameEnd < 0 || nameEnd - p > 40) fail('bad stream name')
    if (end > buf.length) fail('a metadata stream runs past the end of the file')
    streams[buf.latin1Slice(p + 8, nameEnd)] = buf.subarray(start, end)
    p += 8 + ((nameEnd - p - 8 + 4) & ~3)
  }
  return streams
}

// Returns { rows, cell(table, row, column), string(index), blob(index) }.
function openTables(streams) {
  const tables = streams['#~'] ?? streams['#-'] ?? fail('no metadata table stream')
  const strings = streams['#Strings'] ?? fail('no #Strings heap')
  const blobs = streams['#Blob'] ?? fail('no #Blob heap')
  const heapSizes = tables.readUInt8(6)
  const valid = tables.readBigUInt64LE(8)
  if (valid >> BigInt(TABLES.length)) fail('has metadata tables this reader does not know')
  let p = 24
  const rows = TABLES.map((_, id) => ((valid >> BigInt(id)) & 1n ? tables.readUInt32LE((p += 4) - 4) : 0))
  // The *Ptr tables only exist in unoptimised metadata, where rows are reached through one more hop.
  if ([3, 5, 7, 0x13, 0x16].some((id) => rows[id])) fail('unoptimised metadata (#- with pointer tables) is not supported')

  const width = (column) => {
    if (column === '2' || column === '4') return Number(column)
    if ('sgb'.includes(column)) return heapSizes & (1 << 'sgb'.indexOf(column)) ? 4 : 2
    if (column[0] === '#') return rows[Number(column.slice(1))] > 0xffff ? 4 : 2
    const most = Math.max(...CODED[column].map((id) => (id < 0 ? 0 : rows[id])))
    return most >= 2 ** (16 - tagBits(column)) ? 4 : 2
  }
  const layout = TABLES.map((spec, id) => {
    const widths = spec.split(' ').map(width)
    const offsets = widths.map((_, i) => widths.slice(0, i).reduce((a, b) => a + b, 0))
    const table = { start: p, widths, offsets, size: offsets.at(-1) + widths.at(-1) }
    p += rows[id] * table.size
    return table
  })
  if (p > tables.length) fail('table row counts do not fit in the file')

  const cell = (id, row, column) => {
    if (row < 1 || row > rows[id]) fail(`row ${row} is outside table 0x${id.toString(16)}`)
    const at = layout[id].start + (row - 1) * layout[id].size + layout[id].offsets[column]
    return layout[id].widths[column] === 2 ? tables.readUInt16LE(at) : tables.readUInt32LE(at)
  }
  const string = (index) => {
    const end = strings.indexOf(0, index)
    if (index >= strings.length || end < 0) fail('string index outside the #Strings heap')
    return strings.utf8Slice(index, end)
  }
  const blob = (index) => {
    const r = reader(blobs.subarray(index))
    const length = r.uint()
    if (length > r.left()) fail('blob runs past the #Blob heap')
    return blobs.subarray(blobs.length - r.left(), blobs.length - r.left() + length)
  }
  return { rows, cell, string, blob }
}

// ---- signatures (II.23.2) -----------------------------------------------------------------------------------------

// Buffer.readUInt8 throws past the end where buf[i] would quietly give undefined.
function reader(buf) {
  let p = 0
  const byte = () => buf.readUInt8(p++)
  const uint = () => {
    const a = byte()
    if (a < 0x80) return a
    if (a < 0xc0) return ((a & 0x3f) << 8) | byte()
    return ((a & 0x1f) << 24) | (byte() << 16) | (byte() << 8) | byte()
  }
  return { byte, uint, left: () => buf.length - p }
}

const PRIMITIVE = {
  0x01: 'void', 0x02: 'bool', 0x03: 'char', 0x04: 'sbyte', 0x05: 'byte', 0x06: 'short', 0x07: 'ushort', 0x08: 'int',
  0x09: 'uint', 0x0a: 'long', 0x0b: 'ulong', 0x0c: 'float', 0x0d: 'double', 0x0e: 'string', 0x16: 'System.TypedReference',
  0x18: 'System.IntPtr', 0x19: 'System.UIntPtr', 0x1c: 'object',
}
const OBJECT_BASE = 'Il2CppInterop.Runtime.InteropTypes.Il2CppObjectBase'
const ALIAS = {
  'System.Object': 'object', 'System.String': 'string', 'System.Void': 'void', 'System.Boolean': 'bool',
  'System.Char': 'char', 'System.SByte': 'sbyte', 'System.Byte': 'byte', 'System.Int16': 'short',
  'System.UInt16': 'ushort', 'System.Int32': 'int', 'System.UInt32': 'uint', 'System.Int64': 'long',
  'System.UInt64': 'ulong', 'System.Single': 'float', 'System.Double': 'double',
  [OBJECT_BASE]: 'object',
  'Il2CppInterop.Runtime.InteropTypes.Arrays.Il2CppStringArray': 'string[]',
}
// Il2CppInterop wraps every IL2CPP array in one of its own generic array classes.
const ARRAY_WRAPPER = /^Il2CppInterop\.Runtime\.InteropTypes\.Arrays\.Il2Cpp\w*Array\w*`1$/

// MelonLoader moves the game's and the base library's namespaces under an "Il2Cpp" prefix (Il2Cpp, Il2CppSystem,
// Il2CppTMPro); Il2CppInterop's own runtime namespace is real and stays.
const gameNamespace = (ns) => (ns.startsWith('Il2Cpp') && !ns.startsWith('Il2CppInterop') ? ns.slice(6) : ns)
const qualified = (ns, name) => (gameNamespace(ns) ? `${gameNamespace(ns)}.${name}` : name)
const generic = (name, args) =>
  (ARRAY_WRAPPER.test(name) && args.length === 1 ? `${args[0]}[]` : `${name.replace(/`\d+/g, '')}<${args.join(', ')}>`)

// `names` resolves what a signature can only point at: type tokens and generic parameter numbers.
function readType(r, names, depth = 0) {
  if (depth > 40) fail('type signature nested too deeply')
  const next = () => readType(r, names, depth + 1)
  const code = r.byte()
  if (PRIMITIVE[code]) return PRIMITIVE[code]
  switch (code) {
    case 0x0f: return `${next()}*`
    case 0x10: return `ref ${next()}`
    case 0x11: case 0x12: return names.token(r.uint(), depth + 1)
    case 0x13: return names.typeParameter(r.uint())
    case 0x1e: return names.methodParameter(r.uint())
    case 0x14: {
      const element = next()
      const rank = r.uint()
      for (let n = r.uint(); n > 0; n--) r.uint() // sizes
      for (let n = r.uint(); n > 0; n--) r.uint() // lower bounds
      return `${element}[${','.repeat(Math.max(0, Math.min(rank, 32) - 1))}]`
    }
    case 0x15: {
      r.byte() // class or value type
      const name = names.token(r.uint(), depth + 1, true)
      const count = r.uint()
      if (count > r.left()) fail('generic argument count runs past the signature')
      return generic(name, Array.from({ length: count }, next))
    }
    case 0x1b: {
      const sig = readMethodSig(r, names, depth + 1)
      return `delegate*<${[...sig.params, sig.returns].join(', ')}>`
    }
    case 0x1d: return `${next()}[]`
    case 0x1f: case 0x20: r.uint(); return next() // custom modifier: skip it, keep the type it decorates
    case 0x45: return next() // pinned
    default: return fail(`unknown type code 0x${code.toString(16)} in a signature`)
  }
}

function readMethodSig(r, names, depth = 0) {
  const flags = r.byte()
  if (flags & 0x10) r.uint() // generic parameter count
  const count = r.uint()
  if (count > r.left()) fail('parameter count runs past the signature')
  const returns = readType(r, names, depth)
  return { static: !(flags & 0x20), returns, params: Array.from({ length: count }, () => readType(r, names, depth)) }
}

// ---- types --------------------------------------------------------------------------------------------------------

function readTypes(buf) {
  const { rows, cell, string, blob } = openTables(metadataStreams(buf))
  const coded = (name, value) => {
    const bits = tagBits(name)
    return [CODED[name][value & ((1 << bits) - 1)] ?? fail(`bad ${name} index`), value >>> bits]
  }
  // Rows a parent owns in a child table run from its own start to the next parent's start.
  const owned = (parent, row, column, child) => {
    const from = cell(parent, row, column)
    const to = row < rows[parent] ? cell(parent, row + 1, column) : rows[child] + 1
    if (from < 1 || from > to || to > rows[child] + 1) fail(`row range outside table 0x${child.toString(16)}`)
    return Array.from({ length: to - from }, (_, i) => from + i)
  }
  const index = (table, key, value) => {
    const map = new Map()
    for (let row = 1; row <= rows[table]; row++) map.set(key(row), value(row))
    return map
  }

  const enclosing = index(T.NestedClass, (r) => cell(T.NestedClass, r, 0), (r) => cell(T.NestedClass, r, 1))
  const genericNames = index(T.GenericParam,
    (r) => `${coded('TypeOrMethodDef', cell(T.GenericParam, r, 2)).join(':')}:${cell(T.GenericParam, r, 0)}`,
    (r) => string(cell(T.GenericParam, r, 3)))
  const constants = index(T.Constant, (r) => coded('HasConstant', cell(T.Constant, r, 1)).join(':'), (r) => r)
  const properties = index(T.PropertyMap, (r) => cell(T.PropertyMap, r, 0), (r) => owned(T.PropertyMap, r, 1, T.Property))
  const accessorOf = index(T.MethodSemantics, (r) => cell(T.MethodSemantics, r, 1),
    (r) => coded('HasSemantics', cell(T.MethodSemantics, r, 2)).join(':'))

  const defName = (row, depth = 0) => {
    if (depth > 40) fail('types nested too deeply')
    const name = string(cell(T.TypeDef, row, 1))
    return enclosing.has(row) ? `${defName(enclosing.get(row), depth + 1)}.${name}` : qualified(string(cell(T.TypeDef, row, 2)), name)
  }
  const refName = (row, depth = 0) => {
    if (depth > 40) fail('type references nested too deeply')
    const [scopeTable, scopeRow] = coded('ResolutionScope', cell(T.TypeRef, row, 0))
    const name = string(cell(T.TypeRef, row, 1))
    return scopeTable === T.TypeRef ? `${refName(scopeRow, depth + 1)}.${name}` : qualified(string(cell(T.TypeRef, row, 2)), name)
  }
  // `open` returns the declared name without the keyword alias, for callers that still have to inspect it.
  const namesFor = (typeRow, methodRow) => {
    const names = {
      typeParameter: (n) => genericNames.get(`${T.TypeDef}:${typeRow}:${n}`) ?? `T${n}`,
      methodParameter: (n) => genericNames.get(`${T.MethodDef}:${methodRow}:${n}`) ?? `M${n}`,
      token: (value, depth, open = false) => {
        const [table, row] = coded('TypeDefOrRef', value)
        if (table === T.TypeSpec) return readType(reader(blob(cell(T.TypeSpec, row, 0))), names, depth)
        const name = table === T.TypeDef ? defName(row) : refName(row)
        return open ? name : ALIAS[name] ?? name
      },
    }
    return names
  }

  const constantValue = (row) => {
    const value = blob(cell(T.Constant, row, 2))
    switch (cell(T.Constant, row, 0) & 0xff) {
      case 0x02: return value.readUInt8(0) !== 0
      case 0x03: case 0x07: return value.readUInt16LE(0)
      case 0x04: return value.readInt8(0)
      case 0x05: return value.readUInt8(0)
      case 0x06: return value.readInt16LE(0)
      case 0x08: return value.readInt32LE(0)
      case 0x09: return value.readUInt32LE(0)
      // Past 2^53 a JSON number would silently change, so those come back as text.
      case 0x0a: case 0x0b: {
        const big = (cell(T.Constant, row, 0) & 0xff) === 0x0a ? value.readBigInt64LE(0) : value.readBigUInt64LE(0)
        return Number.isSafeInteger(Number(big)) ? Number(big) : String(big)
      }
      default: return null
    }
  }

  const readMethod = (row, typeRow) => {
    const sig = readMethodSig(reader(blob(cell(T.MethodDef, row, 4))), namesFor(typeRow, row))
    const named = new Map(owned(T.MethodDef, row, 5, T.Param).map((p) => [cell(T.Param, p, 1), p]))
    const params = sig.params.map((type, i) => {
      const p = named.get(i + 1)
      const out = p && cell(T.Param, p, 0) & 2
      return { name: p ? string(cell(T.Param, p, 2)) : `arg${i}`, type: out ? type.replace(/^ref /, 'out ') : type }
    })
    return { name: string(cell(T.MethodDef, row, 3)), returns: sig.returns, params, static: sig.static }
  }

  const describeType = (row) => {
    const names = namesFor(row, 0)
    const extendsToken = cell(T.TypeDef, row, 3)
    const rawParent = extendsToken >>> 2 ? names.token(extendsToken, 0, true) : null
    const parent = ALIAS[rawParent] ?? rawParent
    // Il2CppInterop turns a game interface into a class deriving straight from its own object base; the interface
    // flag itself is checked too, for assemblies that are not proxies.
    const kind = cell(T.TypeDef, row, 0) & 0x20 || rawParent === OBJECT_BASE ? 'interface'
      : parent === 'System.Enum' ? 'enum' : parent === 'System.ValueType' ? 'struct' : 'class'
    const proxyFields = owned(T.TypeDef, row, 4, T.Field).map((f) => ({
      row: f, name: string(cell(T.Field, f, 1)), flags: cell(T.Field, f, 0),
    }))
    const realFields = new Set(proxyFields.map((f) => f.name))
    // Il2CppInterop exposes each game field as a property and keeps a NativeFieldInfoPtr_<name> handle for it,
    // so the handle says "this was a field" and the property of the same name carries its type.
    const propertyByName = new Map((properties.get(row) ?? []).map((p) => [string(cell(T.Property, p, 1)), p]))
    const fieldProperties = new Set()
    const fields = []
    const enumValues = kind === 'enum' ? [] : null
    for (const f of proxyFields) {
      if (f.name.startsWith('NativeMethodInfoPtr_') || f.name === 'value__') continue
      if (f.name.startsWith('NativeFieldInfoPtr_')) {
        const name = f.name.slice('NativeFieldInfoPtr_'.length)
        const p = propertyByName.get(name)
        if (p) {
          fieldProperties.add(`${T.Property}:${p}`)
          const r = reader(blob(cell(T.Property, p, 2)))
          const isStatic = !(r.byte() & 0x20)
          r.uint() // parameter count, always 0 for a field
          fields.push({ name, type: readType(r, names), static: isStatic })
        // A struct that can be copied as raw memory keeps its fields as real fields; those are read below.
        } else if (!realFields.has(name)) fields.push({ name, type: 'unknown', static: false })
      } else if (enumValues && f.flags & 0x40) {
        const constant = constants.get(`${T.Field}:${f.row}`)
        enumValues.push({ name: f.name, value: constant ? constantValue(constant) : null })
      } else {
        const r = reader(blob(cell(T.Field, f.row, 2)))
        if (r.byte() !== 0x06) fail('bad field signature')
        fields.push({ name: f.name, type: readType(r, names), static: Boolean(f.flags & 0x10) })
      }
    }
    // Members Il2CppInterop adds: the static constructor that fills the handles, a constructor wrapping a native
    // pointer, boxing for structs, an empty constructor for struct wrappers, and conversions on delegates.
    // shortcut: a struct's own parameterless constructor (C# 10) would be hidden too; match constructors to their
    // NativeMethodInfoPtr__ctor_ handles if that ever matters.
    const generated = (m) => m.name === '.cctor' || m.name === 'BoxIl2CppObject'
      || (m.name === '.ctor' && m.params.length === 1 && m.params[0].type === 'System.IntPtr')
      || (m.name === '.ctor' && m.params.length === 0 && kind === 'struct')
      || (parent === 'System.MulticastDelegate' && ['op_Implicit', 'op_Addition', 'op_Subtraction'].includes(m.name))
    // A `params` method also gets an overload taking a plain .NET array; once array wrappers are written as T[]
    // the two read the same, so the repeat is dropped.
    const seen = new Set()
    const repeated = (m) => {
      const key = JSON.stringify([m.name, m.static, m.returns, m.params.map((p) => p.type)])
      return seen.has(key) || !seen.add(key)
    }
    return {
      namespace: gameNamespace(string(cell(T.TypeDef, row, 2))),
      name: string(cell(T.TypeDef, row, 1)),
      kind,
      base: kind === 'class' && parent !== 'object' ? parent : null,
      nestedIn: enclosing.has(row) ? defName(enclosing.get(row)) : null,
      fields,
      methods: owned(T.TypeDef, row, 5, T.MethodDef)
        .filter((m) => !fieldProperties.has(accessorOf.get(m)))
        .map((m) => readMethod(m, row))
        .filter((m) => !generated(m) && !repeated(m)),
      enumValues,
    }
  }

  const types = []
  for (let row = 1; row <= rows[T.TypeDef]; row++) {
    // MethodInfoStoreGeneric_* are Il2CppInterop's per-instantiation caches for generic methods, not game types.
    if (!/^(<Module>$|MethodInfoStoreGeneric_)/.test(string(cell(T.TypeDef, row, 1)))) types.push(describeType(row))
  }
  return types
}

// Types of one assembly, as the game declares them. Throws an Error on anything that is not a .NET assembly.
export function loadTypes(buf) {
  try { return readTypes(buf) } catch (e) {
    // Every read goes through Buffer methods, which throw a RangeError instead of reading out of bounds.
    if (e instanceof RangeError) fail('truncated or corrupt (a read ran past the end of the data)')
    throw e
  }
}

// Every type, field, method and enum value as one line each, named Owner.member so a search can be anchored.
export function declarations(types) {
  const out = []
  for (const t of types) {
    const owner = t.nestedIn ? `${t.nestedIn}.${t.name}` : t.namespace ? `${t.namespace}.${t.name}` : t.name
    const fixed = (member) => (member.static ? 'static ' : '')
    out.push({ name: owner, kind: t.kind, declaration: `${t.kind} ${owner}${t.base ? ` : ${t.base}` : ''}` })
    for (const f of t.fields) out.push({ name: `${owner}.${f.name}`, kind: 'field', declaration: `${fixed(f)}${f.type} ${f.name}` })
    for (const v of t.enumValues ?? []) out.push({ name: `${owner}.${v.name}`, kind: 'enum value', declaration: `${v.name} = ${v.value}` })
    for (const m of t.methods) {
      const params = m.params.map((p) => `${p.type} ${p.name}`).join(', ')
      out.push({ name: `${owner}.${m.name}`, kind: 'method', declaration: `${fixed(m)}${m.returns} ${m.name}(${params})` })
    }
  }
  return out
}
