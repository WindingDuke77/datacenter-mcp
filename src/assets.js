// Reads MonoBehaviours out of Unity SerializedFiles (format 23, no type trees) and decodes the game's device
// prefabs, customer bases, shop cards and walls from them. Parsing only. Every offset, count and length is checked
// against the buffer before it is used, and decoded values are sanity-checked so that a moved layout fails loudly
// instead of returning wrong numbers.

const fail = (why) => { throw new Error(`Not a readable Unity asset file: ${why}`) }
const moved = (what, field, expected, found) => {
  throw new Error(`${what}: ${field} should be ${expected}, found ${found}. The game's data layout has probably changed.`)
}

const FORMAT = 23
const HEADER = 48
const CLASS = { GameObject: 1, Transform: 4, MonoBehaviour: 114, MonoScript: 115, RectTransform: 224 }
const MAX_DEPTH = 64

// 64-bit values (path ids, offsets) are kept as numbers; none in the game's files comes near 2^53.
function int64(buf, p) {
  const value = buf.readInt32LE(p + 4) * 2 ** 32 + buf.readUInt32LE(p)
  if (!Number.isSafeInteger(value)) fail(`64-bit value at byte ${p} is too large to handle`)
  return value
}

// ---- checked cursor over one object ------------------------------------------------------------------------------

// `raise(field, expected, found)` throws; callers choose between "unreadable file" and "layout moved" wording.
// Unity aligns to 4 bytes from the start of the object, after strings, arrays and booleans.
function reader(buf, start, end, raise) {
  let p = start
  const need = (n, field) => { if (n < 0 || p + n > end) raise(field, `${n} more bytes`, `${end - p} left in the object`) }
  const u32 = (field) => { need(4, field); p += 4; return buf.readUInt32LE(p - 4) }
  const r = {
    at: () => p,
    u32,
    i32: (field) => { need(4, field); p += 4; return buf.readInt32LE(p - 4) },
    f32: (field) => {
      need(4, field)
      p += 4
      const value = buf.readFloatLE(p - 4)
      if (!Number.isFinite(value)) raise(field, 'a finite number', value)
      return value
    },
    bool: (field) => { const value = u32(field); if (value > 1) raise(field, 'a boolean (0 or 1)', value); return value === 1 },
    pptr: (field) => { need(12, field); p += 12; return { file: buf.readInt32LE(p - 12), id: int64(buf, p - 8) } },
    skip: (n, field) => { need(n, field); p += n },
    zeros: (n, field) => {
      need(n, field)
      for (let k = 0; k < n; k++) if (buf[p + k] !== 0) raise(field, `${n} zero bytes`, `0x${buf[p + k].toString(16)} at byte ${k}`)
      p += n
    },
    string: (field, max = 512) => {
      const length = u32(field)
      if (length > max) raise(field, `a string of at most ${max} bytes`, `a length of ${length}`)
      need(length, field)
      const value = buf.utf8Slice(p, p + length)
      p += length
      const padding = (4 - ((p - start) % 4)) % 4
      need(padding, field)
      p += padding
      return value
    },
    // Number of items in an array whose items take at least `itemSize` bytes each.
    count: (field, itemSize, max = 100_000) => {
      const count = u32(field)
      if (count > max || count * itemSize > end - p) raise(field, `an array that fits in the object (at most ${max} items)`, `${count} items`)
      return count
    },
    skipArray: (field, itemSize) => { const count = r.count(field, itemSize); p += count * itemSize },
    pptrs: (field, max) => Array.from({ length: r.count(field, 12, max) }, () => r.pptr(field)),
    end: () => { if (p !== end) raise('its size', `${p - start} bytes`, `${end - start}`) },
  }
  return r
}

// ---- the file: header, types, object table ------------------------------------------------------------------------

const opened = new WeakMap()

// Parsed once per Buffer. Returns the object table as parallel arrays plus the paths of the files it refers to.
function open(buf) {
  if (!Buffer.isBuffer(buf)) fail('expected a Buffer')
  const known = opened.get(buf)
  if (known) return known
  if (buf.length < HEADER) fail(`shorter than the ${HEADER}-byte header`)
  // The header is big-endian whatever the data is.
  const version = buf.readUInt32BE(8)
  if (version !== FORMAT) fail(`expected format version ${FORMAT}, found ${version}`)
  if (buf[16] !== 0) fail('expected little-endian data')
  const metadataSize = buf.readUInt32BE(20)
  const fileSize = Number(buf.readBigUInt64BE(24))
  const dataOffset = Number(buf.readBigUInt64BE(32))
  if (fileSize !== buf.length) fail(`the header says ${fileSize} bytes but the file has ${buf.length} (truncated or not an asset file)`)
  const limit = HEADER + metadataSize
  if (limit > buf.length || dataOffset < limit || dataOffset > buf.length) fail('the header points outside the file')

  let p = HEADER
  const need = (n, wanted) => { if (n < 0 || p + n > limit) fail(`the object table ends before ${wanted}`) }
  const i32 = (wanted) => { need(4, wanted); p += 4; return buf.readInt32LE(p - 4) }
  const align = () => { p += (4 - (p % 4)) % 4 }
  const cstring = (wanted) => {
    const zero = buf.subarray(p, Math.min(limit, p + 1024)).indexOf(0)
    if (zero < 0) fail(`no end to the text of ${wanted}`)
    p += zero + 1
    return buf.latin1Slice(p - zero - 1, p - 1)
  }
  // Each count is checked against the bytes left, so a corrupt count cannot start a long loop.
  const counted = (wanted, minimumSize) => {
    const count = i32(wanted)
    if (count < 0 || count * minimumSize > limit - p) fail(`${count} ${wanted} do not fit in the object table`)
    return count
  }

  cstring('the Unity version')
  i32('the target platform')
  need(1, 'the type tree flag')
  if (buf[p++] !== 0) fail('this file carries type trees, which are not supported')

  const typeClass = new Int32Array(counted('types', 23))
  for (let t = 0; t < typeClass.length; t++) {
    typeClass[t] = i32('a type')
    need(3, 'a type')
    p += 3 // stripped flag and script type index
    const hashes = typeClass[t] === CLASS.MonoBehaviour ? 32 : 16
    need(hashes, 'a type hash')
    p += hashes
  }

  const count = counted('objects', 24)
  const ids = new Float64Array(count), starts = new Float64Array(count)
  const sizes = new Uint32Array(count), classIds = new Int32Array(count)
  const index = new Map()
  for (let o = 0; o < count; o++) {
    align()
    need(24, 'an object entry')
    ids[o] = int64(buf, p)
    const start = dataOffset + int64(buf, p + 8)
    sizes[o] = buf.readUInt32LE(p + 16)
    const type = buf.readInt32LE(p + 20)
    p += 24
    if (type < 0 || type >= typeClass.length) fail(`object ${ids[o]} has unknown type ${type}`)
    if (start < dataOffset || start + sizes[o] > buf.length) fail(`object ${ids[o]} lies outside the file`)
    starts[o] = start
    classIds[o] = typeClass[type]
    index.set(ids[o], o)
  }

  const scriptTypes = counted('script references', 12)
  for (let s = 0; s < scriptTypes; s++) { i32('a script reference'); align(); need(8, 'a script reference'); p += 8 }

  const externals = []
  const externalCount = counted('external files', 22)
  for (let e = 0; e < externalCount; e++) {
    cstring('an external file')
    need(20, 'an external file')
    p += 20 // guid and type
    externals.push(cstring('an external file path'))
  }

  const file = { buf, count, ids, starts, sizes, classIds, index, externals, cache: new Map(), managers: null }
  opened.set(buf, file)
  return file
}

// Opens `asset` for use with `managers`. What was derived with another managers file is dropped.
function load(asset, managers) {
  const file = open(asset)
  if (file.managers !== managers) { file.cache.clear(); file.managers = managers }
  return file
}

// File id (1-based, as a PPtr holds it) of the external whose file name is `name`, or 0.
const externalId = (file, name) => file.externals.findIndex((path) => path.split('/').pop().toLowerCase() === name) + 1

const unreadable = (what) => (field, expected, found) => fail(`${what}: ${field} should be ${expected}, found ${found}`)

// Reader over the object at table position `o`.
const objectReader = (file, o, raise) => reader(file.buf, file.starts[o], file.starts[o] + file.sizes[o], raise)

// Table position of the object a same-file PPtr points at, checked to be of one of `classes`.
function target(file, pptr, classes, raise, field) {
  const o = pptr.file === 0 ? file.index.get(pptr.id) : undefined
  if (o === undefined || !classes.includes(file.classIds[o])) raise(field, 'a reference to an object of the right kind in this file', `file ${pptr.file}, object ${pptr.id}`)
  return o
}

const memo = (file, key, compute) => {
  if (!file.cache.has(key)) file.cache.set(key, compute())
  return file.cache.get(key)
}

// MonoScript path id -> class name, with its namespace in front when it has one.
const scriptNames = (file) => memo(file, 'scripts', () => {
  const names = new Map()
  for (let o = 0; o < file.count; o++) {
    if (file.classIds[o] !== CLASS.MonoScript) continue
    const r = objectReader(file, o, unreadable(`MonoScript ${file.ids[o]}`))
    r.string('m_Name')
    r.skip(20, 'execution order and hash')
    const name = r.string('m_ClassName'), namespace = r.string('m_Namespace')
    if (!name) fail(`MonoScript ${file.ids[o]} has no class name`)
    names.set(file.ids[o], namespace ? `${namespace}.${name}` : name)
  }
  return names
})

// Name and Transform of a GameObject by path id.
function gameObject(file, id) {
  const known = memo(file, 'gameObjects', () => new Map())
  if (known.has(id)) return known.get(id)
  const raise = unreadable(`GameObject ${id}`)
  const o = target(file, { file: 0, id }, [CLASS.GameObject], raise, 'm_GameObject')
  const r = objectReader(file, o, raise)
  let transform = 0
  for (const component of r.pptrs('m_Component')) {
    const c = component.file === 0 ? file.index.get(component.id) : undefined
    if (!transform && c !== undefined && (file.classIds[c] === CLASS.Transform || file.classIds[c] === CLASS.RectTransform)) transform = component.id
  }
  r.u32('m_Layer')
  const info = { name: r.string('m_Name', 4096), transform }
  known.set(id, info)
  return info
}

// A Transform by path id: its GameObject, its children in stored order and its father, all as path ids.
function transformOf(file, id) {
  const known = memo(file, 'transforms', () => new Map())
  if (known.has(id)) return known.get(id)
  const raise = unreadable(`Transform ${id}`)
  const r = objectReader(file, target(file, { file: 0, id }, [CLASS.Transform, CLASS.RectTransform], raise, 'a Transform reference'), raise)
  const go = r.pptr('m_GameObject').id
  r.skip(40, 'rotation, position and scale')
  const children = r.pptrs('m_Children').map((child) => child.id)
  const info = { go, children, father: r.pptr('m_Father').id }
  known.set(id, info)
  return info
}

// Every MonoBehaviour of `file`, with internal fields (`go`: GameObject path id) that components() leaves out.
const behaviours = (file, managers) => memo(file, 'behaviours', () => {
  const own = scriptNames(file)
  const managersId = externalId(file, 'globalgamemanagers.assets')
  const inManagers = managersId ? scriptNames(open(managers)) : null
  const list = []
  for (let o = 0; o < file.count; o++) {
    if (file.classIds[o] !== CLASS.MonoBehaviour) continue
    const pathId = file.ids[o], start = file.starts[o]
    const r = objectReader(file, o, unreadable(`MonoBehaviour ${pathId}`))
    const go = r.pptr('m_GameObject')
    r.skip(4, 'm_Enabled')
    const script = r.pptr('m_Script')
    const name = r.string('m_Name', 4096)
    let scriptName = null
    if (script.id !== 0 && script.file === 0) scriptName = own.get(script.id) ?? null
    else if (script.id !== 0 && script.file === managersId) {
      scriptName = inManagers.get(script.id)
      if (!scriptName) fail(`script ${script.id} is not in the managers file; pass the globalgamemanagers.assets that ships with this asset`)
    }
    if (go.file !== 0) fail(`MonoBehaviour ${pathId} sits on a GameObject in another file`)
    list.push({
      script: scriptName,
      gameObject: go.id ? gameObject(file, go.id).name : null,
      name,
      pathId,
      bytes: file.buf.subarray(start, start + file.sizes[o]),
      fieldsAt: r.at() - start,
      go: go.id,
    })
  }
  return list
})

const byPathId = (file, managers) => memo(file, 'byPathId', () => new Map(behaviours(file, managers).map((c) => [c.pathId, c])))
const withScript = (file, managers, script) => behaviours(file, managers).filter((c) => c.script === script)

// Every MonoBehaviour in a SerializedFile: `asset` and `managers` (globalgamemanagers.assets) are Buffers.
//   script      class name through m_Script, namespace-qualified when it has one ("Server", "TMPro.TextMeshProUGUI");
//               null when the script lives in a file other than the asset itself or `managers`
//   gameObject  name of the GameObject it sits on; null for a ScriptableObject
//   name        m_Name, which is the asset key of a ScriptableObject and usually empty otherwise
//   pathId      the object's id within the file
//   bytes       the whole serialized object, a view into `asset`
//   fieldsAt    offset in `bytes` where the script's own fields start (after m_Name)
export function components(asset, managers) {
  return behaviours(load(asset, managers), managers).map(({ go, ...component }) => component)
}

// ---- game classes -------------------------------------------------------------------------------------------------

// Field offsets quoted for these classes differ by 32 between write-ups because of the origin: from the start of
// the object, a field sits 32 bytes later than from the start of the script's own fields (m_GameObject 12,
// m_Enabled 4, m_Script 12, empty m_Name 4), so CableLink.typeOfLink is at 100 from the object and 68 from the
// fields. Nothing here uses fixed offsets: each class is read field by field in declaration order, base class
// first, so a name, label or array that is not empty cannot shift what follows unnoticed.

const label = (c) => `${c.script} "${c.gameObject ?? c.name}" (object ${c.pathId})`
const layout = (what) => (field, expected, found) => moved(what, field, expected, found)
const fields = (c) => reader(c.bytes, c.fieldsAt, c.bytes.length, layout(label(c)))

function ranged(c, field, value, low, high) {
  if (!(value >= low && value <= high)) moved(label(c), field, `between ${low} and ${high}`, value)
  return value
}

// A 32-bit float printed without the noise of its double form (0.05, not 0.05000000074505806).
const tidy = (value) => Number(value.toPrecision(7))

// Interact, the base of everything the player can click. Returns its uid.
function interact(r) {
  r.bool('hasSecondAction')
  r.i32('SecondActionTextUID')
  const uid = r.i32('uid')
  r.skipArray('saveValue', 4)
  r.skipArray('saveIntArray', 4)
  r.skipArray('saveIntArray2', 4)
  r.skip(4, 'timeForAction')
  r.bool('isOnInteractEveryFrame')
  r.bool('isHoldToInteract')
  r.bool('isHoldToSecondAction')
  r.skip(12, 'secondActionHoldTextUID to holdDuration')
  r.string('labelText')
  return uid
}

// UsableObject, the base of everything the player can carry. Leaves `r` at the subclass's first field.
function usable(c, r, objectInHandTypes) {
  interact(r)
  r.skip(12, 'the first object reference')
  const objectInHandType = r.i32('objectInHandType')
  if (!objectInHandTypes.includes(objectInHandType)) moved(label(c), 'objectInHandType', `one of ${objectInHandTypes.join(', ')}`, objectInHandType)
  r.skip(108, 'the eight hand and trolley vectors and item')
  r.skip(12, 'maxInHand and the tooltip ids')
  r.bool('objectInHands')
  r.bool('keepUpright')
  const prefabId = ranged(c, 'prefabID', r.i32('prefabID'), 0, 99)
  r.skip(12, 'pickupItem')
  r.bool('isDropAllowed')
  r.bool('freezeAllForcesInHands')
  r.skip(12, 'storedPosition, storageUID and trolleySlotIndex')
  // Two strings and two booleans, or a reference and a boolean: the split is not known, and every prefab has zeros.
  r.zeros(16, 'the bytes from coopLooseId to hasSecondActionInHand')
  r.skip(28, 'the impact and throw settings')
  r.bool('isOnTrolley')
  r.skip(12, 'currentRackPosition')
  r.i32('rackPositionUID')
  const sizeInU = ranged(c, 'sizeInU', r.i32('sizeInU'), 1, 47)
  const shopItemSO = r.pptr('shopItemSO')
  r.string('modFolderName')
  r.bool('isModObject')
  return { objectInHandType, prefabId, sizeInU, shopItemSO }
}

// PlayerManager.ObjectInHand, which the shop also uses as its item type.
const HAND = { Server1U: 1, Server2U: 2, Server3U: 3, Switch: 4, PatchPanel: 7, SFPModule: 8, SFPBox: 9, Router: 11, Firewall: 12, StorageDisk: 14, StorageBox: 15, HBACard: 16, StorageSwitch: 17 }
// CableLink.TypeOfLink.
const LINK = { Server: 1, Switch: 2, Base: 3, PatchPanel: 5, StorageBox: 6, StorageSwitch: 7, HBA: 8 }

function cableLink(c) {
  const r = fields(c)
  interact(r)
  r.bool('isStartOrEnd')
  r.i32('cableIDsOnLink')
  r.string('switchID')
  const link = {
    typeOfLink: ranged(c, 'typeOfLink', r.i32('typeOfLink'), 0, 8),
    connectionSpeed: ranged(c, 'connectionSpeed', r.f32('connectionSpeed'), 0, 1000),
    CustomerID: r.i32('CustomerID'),
    isSANPort: r.bool('isSANPort'),
    sanSpeedGbit: ranged(c, 'sanSpeedGbit', r.i32('sanSpeedGbit'), 1, 1024),
    isSFPPort: r.bool('isSFPPort'),
    sfpTypeInserted: r.i32('sfpTypeInserted'),
    sfpTypeSupported: r.i32('sfpTypeSupported'),
    isFibrePort: r.bool('isFibrePort'),
  }
  r.skip(12, 'the last three values')
  r.end()
  return link
}

// Ports that are alike, counted: [{ count, kind, ... }]. `c` is the device they belong to, for error messages.
function portGroups(c, links) {
  const groups = new Map()
  for (const link of links) {
    let group
    if (link.isSANPort) group = { count: 0, kind: 'SAN', sanSpeedGbit: link.sanSpeedGbit }
    else {
      const speed = tidy(link.connectionSpeed)
      if (link.isSFPPort && link.sfpTypeSupported !== 0 && link.sfpTypeSupported !== 1) moved(label(c), 'sfpTypeSupported of a port', '0 or 1', link.sfpTypeSupported)
      const kind = link.isSFPPort ? ['SFP', 'QSFP'][link.sfpTypeSupported] : link.isFibrePort ? 'fibre' : 'RJ45'
      // A cage can come with a module already in it (some customer base ports do); -1 is an empty cage.
      const inserted = link.isSFPPort && link.sfpTypeInserted !== -1
      if (inserted) ranged(c, 'sfpTypeInserted of a port', link.sfpTypeInserted, 0, 99)
      // An SFP cage takes its speed from the module in it (CableLink.InsertSFP), so what is stored for an empty
      // cage is not converted.
      group = { count: 0, kind, connectionSpeed: speed, speedGbps: link.isSFPPort && !inserted ? null : tidy(speed * 5) }
      if (link.isSFPPort) group.sfpTypeSupported = link.sfpTypeSupported
      if (inserted) group.sfpTypeInserted = link.sfpTypeInserted
    }
    const key = JSON.stringify(group)
    if (!groups.has(key)) groups.set(key, group)
    groups.get(key).count++
  }
  return [...groups.values()]
}

// ShopItemSO path id -> { key, itemType, itemID }.
const shopItems = (file, managers) => memo(file, 'shopItems', () => {
  const items = new Map()
  for (const c of withScript(file, managers, 'ShopItemSO')) {
    const r = fields(c)
    r.string('itemName')
    r.skip(20, 'sprite, xpToUnlock and price')
    const itemType = ranged(c, 'itemType', r.i32('itemType'), 0, 200), itemID = ranged(c, 'itemID', r.i32('itemID'), 0, 999)
    r.skip(4, 'eol')
    r.bool('isCustomColor')
    r.end()
    items.set(c.pathId, { key: c.name, itemType, itemID })
  }
  if (!items.size) fail('no ShopItemSO objects: expected sharedassets1.assets')
  return items
})

// ---- device table -------------------------------------------------------------------------------------------------

export const INFERRED = [
  'iops: maxProcessingSpeed x 100,000, matched to the "5000 IOPS" on the shop card of a 3U server',
  'speedGbps: connectionSpeed (ports) or speed (SFP modules) x 5, matched to the 10, 25 and 40 Gbps in the SFP module names',
  'ports[].kind: RJ45, SFP, QSFP and fibre are labels put on isSFPPort, sfpTypeSupported (0 SFP, 1 QSFP) and isFibrePort; SAN is isSANPort',
  'ports[].speedGbps is null for empty SFP and QSFP cages: the inserted module is taken to set the speed, whatever connectionSpeed is stored',
  'shopKey of storage boxes, HBA cards and patch panels: their shopItemSO pointer is empty, so the key is the one ShopItemSO whose itemType equals objectInHandType and whose itemID equals prefabID (patch panels: patchPanelType)',
  'shopKey and modulesPerBox of SFP modules: those of the SFP box prefab whose sfpBoxType equals the module\'s sfpType; the box is matched to the shop by its sfpBoxType',
  'prefabId is the stored prefabID. The shop itemId equals it for servers, disks and SFP modules, but equals switchType for switches and patchPanelType for patch panels',
]

// The device table decoded from the prefabs in sharedassets1.assets. See INFERRED for what is not read directly.
export function hardware(shared1, managers) {
  const file = load(shared1, managers)
  const shop = shopItems(file, managers)
  const pathIds = byPathId(file, managers)
  const of = (script) => {
    const list = withScript(file, managers, script)
    if (!list.length) fail(`no ${script} prefabs: expected sharedassets1.assets`)
    return list
  }

  const transform = (id) => transformOf(file, id)
  // Path id of the GameObject at the top of the prefab that GameObject `go` belongs to.
  const rootOf = (go) => {
    let at = transform(gameObject(file, go).transform)
    for (let depth = 0; at.father; depth++) {
      if (depth >= MAX_DEPTH) fail(`GameObject ${go} is nested deeper than ${MAX_DEPTH}`)
      at = transform(at.father)
    }
    return at.go
  }

  const linksByRoot = new Map()
  for (const c of of('CableLink')) {
    const root = rootOf(c.go)
    if (!linksByRoot.has(root)) linksByRoot.set(root, [])
    linksByRoot.get(root).push({ ...cableLink(c), pathId: c.pathId })
  }

  // The ports under a device's prefab, grouped. Each must be of `typeOfLink`, and SAN ports only where expected.
  const ports = (c, typeOfLink, san) => {
    const links = linksByRoot.get(rootOf(c.go)) ?? []
    if (!links.length) moved(label(c), 'its ports', 'at least one CableLink in the prefab', 'none')
    for (const link of links) {
      if (link.typeOfLink !== typeOfLink) moved(label(c), 'typeOfLink of a port', typeOfLink, link.typeOfLink)
      if (link.isSANPort !== san) moved(label(c), 'isSANPort of a port', san, link.isSANPort)
    }
    return { groups: portGroups(c, links), links }
  }

  // `id` is what the shop's itemID is matched against when the prefab has no shopItemSO pointer.
  const shopKey = (c, base, id) => {
    if (base.shopItemSO.id !== 0) {
      const item = base.shopItemSO.file === 0 ? shop.get(base.shopItemSO.id) : null
      if (!item) moved(label(c), 'shopItemSO', 'a ShopItemSO in this file', `file ${base.shopItemSO.file}, object ${base.shopItemSO.id}`)
      return item.key
    }
    const matches = [...shop.values()].filter((item) => item.itemType === base.objectInHandType && item.itemID === id)
    return matches.length === 1 ? matches[0].key : null
  }
  const common = (c, base, id = base.prefabId) => ({ name: c.gameObject, shopKey: shopKey(c, base, id), prefabId: base.prefabId, objectInHandType: base.objectInHandType })
  const seconds = (c, r, field) => ranged(c, field, r.i32(field), 1, 10_000_000)
  const refersTo = (c, field, pptr, classes) => { if (pptr.id !== 0) target(file, pptr, classes, layout(label(c)), field) }
  const byPrefab = (a, b) => a.prefabId - b.prefabId

  const servers = of('Server').map((c) => {
    const r = fields(c)
    const base = usable(c, r, [HAND.Server1U, HAND.Server2U, HAND.Server3U])
    r.skip(36, 'canvas, txtIP and txtServerScreen')
    const maxProcessingSpeed = tidy(ranged(c, 'maxProcessingSpeed', r.f32('maxProcessingSpeed'), 0.0001, 10))
    r.skip(4, 'currentProcessingSpeed')
    const cablelinks = r.pptrs('cablelinks', 64)
    r.string('ServerID')
    r.i32('appID')
    r.string('IP')
    const serverType = ranged(c, 'serverType', r.i32('serverType'), 0, 3)
    const timeToBrake = seconds(c, r, 'timeToBrake'), eolTime = seconds(c, r, 'eolTime')
    r.bool('isBroken')
    r.bool('isWarningCleared')
    r.skip(24, 'customerLogo and appLogo')
    r.bool('isOn')
    r.skip(12, 'powerButton')
    const hbaSlot = r.pptr('hbaSlot')
    r.skip(12, 'insertedHBA')
    r.end()
    refersTo(c, 'hbaSlot', hbaSlot, [CLASS.Transform, CLASS.RectTransform])
    const found = ports(c, LINK.Server, false)
    // The server lists its own ports; they must be the CableLinks found under its prefab.
    const listed = cablelinks.map((pptr) => pptr.id).sort().join()
    if (listed !== found.links.map((link) => link.pathId).sort().join()) moved(label(c), 'cablelinks', 'the CableLinks under the prefab', `${cablelinks.length} other references`)
    return {
      ...common(c, base), serverType, sizeInU: base.sizeInU,
      maxProcessingSpeed, iops: Math.round(maxProcessingSpeed * 100_000), eolTime, timeToBrake,
      hasHbaSlot: hbaSlot.id !== 0, ports: found.groups,
    }
  }).sort(byPrefab)

  // The router and firewall prefabs are held as a Switch although the shop lists them under their own item types.
  const KINDS = { NetworkSwitch: ['switch', [HAND.Switch]], Router: ['router', [HAND.Switch, HAND.Router]], Firewall: ['firewall', [HAND.Switch, HAND.Firewall]] }
  const switches = Object.entries(KINDS).flatMap(([script, [kind, hands]]) => of(script).map((c) => {
    const r = fields(c)
    const base = usable(c, r, hands)
    r.skip(24, 'canvas and txtScreen')
    const switchType = ranged(c, 'switchType', r.i32('switchType'), 0, 99)
    r.bool('isOn')
    const timeToBrake = seconds(c, r, 'timeToBrake'), eolTime = seconds(c, r, 'eolTime')
    r.bool('isBroken')
    r.bool('isWarningCleared')
    r.skip(12, 'powerButton')
    // A router's subnets and routes and a firewall's rules follow; they are empty in the prefabs and not read.
    if (script === 'NetworkSwitch') r.end()
    return { ...common(c, base), kind, switchType, sizeInU: base.sizeInU, eolTime, timeToBrake, ports: ports(c, LINK.Switch, false).groups }
  }).sort((a, b) => a.switchType - b.switchType))

  const patchPanels = of('PatchPanel').map((c) => {
    const r = fields(c)
    const base = usable(c, r, [HAND.PatchPanel])
    r.string('patchPanelId')
    const patchPanelType = ranged(c, 'patchPanelType', r.i32('patchPanelType'), 0, 99)
    r.bool('isStaticPanel')
    r.end()
    return { ...common(c, base, patchPanelType), patchPanelType, sizeInU: base.sizeInU, ports: ports(c, LINK.PatchPanel, false).groups }
  }).sort((a, b) => a.patchPanelType - b.patchPanelType)

  const sfpBoxes = of('SFPBox').map((c) => {
    const r = fields(c)
    const base = usable(c, r, [HAND.SFPBox])
    const sfpBoxType = ranged(c, 'sfpBoxType', r.i32('sfpBoxType'), 0, 99)
    const sfpPositions = r.pptrs('sfpPositions', 64).length
    r.end()
    return { ...common(c, base, sfpBoxType), sfpBoxType, sfpPositions }
  })

  // Several prefabs share an sfpType (loose, boxed); they must agree, and one entry per type is returned.
  const modules = new Map()
  for (const c of of('SFPModule')) {
    const r = fields(c)
    const base = usable(c, r, [HAND.SFPModule])
    r.skip(12, 'link')
    const speed = tidy(ranged(c, 'speed', r.f32('speed'), 0.0001, 1000))
    const sfpType = ranged(c, 'sfpType', r.i32('sfpType'), 0, 99)
    r.skip(12, 'boxCollider')
    r.bool('isInTheBox')
    r.i32('positionInBox')
    r.end()
    const first = modules.get(sfpType)
    if (first && (first.speed !== speed || first.prefabId !== base.prefabId)) moved(label(c), 'speed and prefabID', `those of ${first.name} (${first.speed}, ${first.prefabId})`, `${speed}, ${base.prefabId}`)
    const box = sfpBoxes.find((b) => b.sfpBoxType === sfpType)
    if (!first) modules.set(sfpType, { name: c.gameObject, shopKey: box?.shopKey ?? null, prefabId: base.prefabId, sfpType, speed, speedGbps: tidy(speed * 5), modulesPerBox: box?.sfpPositions ?? null })
  }
  const sfpModules = [...modules.values()].sort((a, b) => a.sfpType - b.sfpType)

  const disks = of('StorageDisk').map((c) => {
    const r = fields(c)
    const base = usable(c, r, [HAND.StorageDisk])
    const capacityGB = ranged(c, 'capacityGB', r.i32('capacityGB'), 1, 1_000_000)
    r.skip(20, 'parentBox, slotIndex and insertStartOffset')
    r.end()
    return { ...common(c, base), capacityGB }
  }).sort(byPrefab)

  // SanDevice, the base of the storage box and the storage switch. Its own sanPorts array is empty in the prefabs.
  const sanDevice = (c, r, hand) => {
    const base = usable(c, r, [hand])
    r.string('deviceId')
    r.bool('isOn')
    r.skip(12, 'powerButton')
    r.skipArray('sanPorts', 12)
    return base
  }

  const boxes = of('StorageBox').map((c) => {
    const r = fields(c)
    const base = sanDevice(c, r, HAND.StorageBox)
    const diskSlots = r.pptrs('diskSlots', 256)
    for (const slot of diskSlots) target(file, slot, [CLASS.Transform, CLASS.RectTransform], layout(label(c)), 'diskSlots')
    r.zeros(8, 'the bytes after diskSlots')
    r.end()
    return { ...common(c, base), sizeInU: base.sizeInU, diskSlots: diskSlots.length, ports: ports(c, LINK.StorageBox, true).groups }
  }).sort(byPrefab)

  const storageSwitches = of('StorageSwitch').map((c) => {
    const r = fields(c)
    const base = sanDevice(c, r, HAND.StorageSwitch)
    r.skip(24, 'canvas and txtScreen')
    r.end()
    return { ...common(c, base), sizeInU: base.sizeInU, ports: ports(c, LINK.StorageSwitch, true).groups }
  }).sort(byPrefab)

  const hbaCards = of('HBACard').map((c) => {
    const r = fields(c)
    const base = usable(c, r, [HAND.HBACard])
    r.skipArray('ports', 12)
    r.skip(16, 'parentServer and insertStartOffset')
    r.end()
    return { ...common(c, base), ports: ports(c, LINK.HBA, true).groups }
  }).sort(byPrefab)

  const racks = of('Rack').map((c) => {
    const positions = fields(c).pptrs('positions', 100)
    for (const position of positions) {
      if (position.file !== 0 || pathIds.get(position.id)?.script !== 'RackPosition') moved(label(c), 'positions', 'references to RackPosition components', `object ${position.id}`)
    }
    if (!positions.length) moved(label(c), 'positions', 'at least one', 0)
    return { name: c.gameObject, positions: positions.length }
  })

  return { inferred: INFERRED, servers, switches, patchPanels, sfpModules, storage: { disks, boxes, hbaCards, switches: storageSwitches }, racks }
}

// ---- the scene (level1) -------------------------------------------------------------------------------------------

const sceneOf = (file, managers, script) => {
  const list = withScript(file, managers, script)
  if (!list.length) fail(`no ${script} components: expected level1`)
  return list
}

// The customer bases in the scene and their ports: [{ customerBaseId, portCount, ports }], by id.
// The ports are CustomerBase.cableLinks, each checked to be a CableLink of type Base, grouped as hardware() groups
// them. A group with sfpTypeInserted is a cage that already holds a module of that sfpType, so it takes a cable as
// it is; an SFP or QSFP group without it needs a module first.
export function customerBases(level1, managers) {
  const file = load(level1, managers)
  const pathIds = byPathId(file, managers)
  const seen = new Set()
  return sceneOf(file, managers, 'CustomerBase').map((c) => {
    const r = fields(c)
    const customerBaseId = ranged(c, 'customerBaseID', r.i32('customerBaseID'), 0, 9999)
    if (seen.has(customerBaseId)) moved(label(c), 'customerBaseID', 'a value no other base has', customerBaseId)
    seen.add(customerBaseId)
    r.i32('customerID')
    r.skip(36, 'customerLogo, customerItem and txtNumberOfServers')
    for (const field of ['txtApps', 'txtAppsTimeInfo', 'appsTypes', 'appsLogos']) r.skipArray(field, 12)
    r.skipArray('appsSpeedRequirements', 4)
    r.skipArray('appsSpeedCurrent', 4)
    r.skip(12, 'txtCurrentSpeed')
    const links = r.pptrs('cableLinks', 1024)
    const ports = links.map((pptr) => {
      const link = pptr.file === 0 ? pathIds.get(pptr.id) : null
      if (link?.script !== 'CableLink') moved(label(c), 'cableLinks', 'references to CableLink components', `object ${pptr.id}`)
      const port = cableLink(link)
      if (port.typeOfLink !== LINK.Base) moved(label(c), 'typeOfLink of a port', LINK.Base, port.typeOfLink)
      if (port.isSANPort) moved(label(c), 'isSANPort of a port', false, true)
      return port
    })
    if (!ports.length) moved(label(c), 'cableLinks', 'at least one port', 0)
    return { customerBaseId, portCount: ports.length, ports: portGroups(c, ports) }
  }).sort((a, b) => a.customerBaseId - b.customerBaseId)
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// The shop cards in the scene: [{ guid, key }], by key. `guid` is ShopItem.guid, the key a save's
// shopItemUnlockStates uses; `key` is the name of the ShopItemSO in sharedassets1.assets that the card sells.
export function shopGuids(level1, shared1, managers) {
  const file = load(level1, managers)
  const shop = shopItems(load(shared1, managers), managers)
  const sharedId = externalId(file, 'sharedassets1.assets')
  if (!sharedId) fail('this file does not refer to sharedassets1.assets: expected level1')
  return sceneOf(file, managers, 'ShopItem').map((c) => {
    const r = fields(c)
    r.skip(24, 'itemIcon and unlockButton')
    const shopItemSO = r.pptr('shopItemSO')
    r.skip(36, 'txtName, txtPrice and txtXpToUnlock')
    const guid = r.string('guid', 64)
    r.bool('isUnlocked')
    r.end()
    if (!GUID.test(guid)) moved(label(c), 'guid', 'a GUID', JSON.stringify(guid))
    const item = shopItemSO.file === sharedId ? shop.get(shopItemSO.id) : null
    if (!item) moved(label(c), 'shopItemSO', 'a ShopItemSO in sharedassets1.assets', `file ${shopItemSO.file}, object ${shopItemSO.id}`)
    return { guid, key: item.key }
  }).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

// The uid of every wall in the scene, in wall index order: entry i is the wall that isWallOpened[i] of a save refers
// to, and the values are what openedWallUIDs holds. A wall is a Wall component, and its uid is the `uid` field it
// inherits from Interact. The index order is the depth-first order of the walls under the object named "Walls",
// children in stored order.
export function wallUids(level1, managers) {
  const file = load(level1, managers)
  const uidOf = new Map()
  for (const c of sceneOf(file, managers, 'Wall')) {
    const r = fields(c)
    const uid = interact(r)
    r.bool('isWallOpened')
    r.bool('isOpeningDumpsterArea')
    r.i32('dumsterAreaID')
    r.end()
    if (uidOf.has(c.go)) moved(label(c), 'its GameObject', 'one Wall component', 'two')
    uidOf.set(c.go, uid)
  }
  let top = gameObject(file, uidOf.keys().next().value).transform
  for (let depth = 0; gameObject(file, transformOf(file, top).go).name !== 'Walls'; depth++) {
    top = transformOf(file, top).father
    if (!top || depth >= MAX_DEPTH) fail('the walls are not under an object named "Walls": expected level1')
  }
  const uids = []
  const stack = [top]
  for (let visited = 0; stack.length; visited++) {
    if (visited > file.count) fail('the objects under "Walls" form a loop')
    const at = transformOf(file, stack.pop())
    if (uidOf.has(at.go)) uids.push(uidOf.get(at.go))
    for (let k = at.children.length - 1; k >= 0; k--) stack.push(at.children[k])
  }
  if (uids.length !== uidOf.size) moved('Walls', 'the walls under it', `all ${uidOf.size} Wall components`, uids.length)
  return uids
}

// The building: buyable walls and rack mounts by area, the ports of the Internet device, the patch panels built into
// the walls between the two floors, and the price of the first wall.
//   floors            ground floor and second floor, in the order wallUids lists their walls; the one DMZ wall is last
//   dmz               rack mounts behind the DMZ wall and the ports under the Internet components
//   wallPrice         MainGameManager.wallPrice, the price before any wall is bought
//   floorPatchPanels  the static patch panels; linksEach is half a panel's ports, one row of them being on each floor
//   designerRoom      rack mounts in the Designer Room
// An object belongs to the area named by an object above it: "SecondFloor", "DMZ" or "EditRoom"; the DMZ wall is the
// one named "InternetWall", and it must be the only entry of MainGameManager.internetWalls.
export function building(level1, managers) {
  const file = load(level1, managers)
  const of = (script) => sceneOf(file, managers, script)
  // GameObject `go` and the objects above it, nearest first, as path ids.
  const chain = (go) => {
    const ids = [go]
    for (let at = transformOf(file, gameObject(file, go).transform); at.father; ids.push(at.go)) {
      if (ids.length > MAX_DEPTH) fail(`GameObject ${go} is nested deeper than ${MAX_DEPTH}`)
      at = transformOf(file, at.father)
    }
    return ids
  }
  const area = (go) => {
    const names = chain(go).map((id) => gameObject(file, id).name)
    return names.includes('EditRoom') ? 'designer' : names.includes('DMZ') || names[0] === 'InternetWall' ? 'dmz' : names.includes('SecondFloor') ? 'second' : 'ground'
  }
  const tally = (list) => list.reduce((n, c) => { n[area(c.go)]++; return n }, { ground: 0, second: 0, dmz: 0, designer: 0 })

  const wallList = of('Wall')
  const walls = tally(wallList), mounts = tally(of('RackMount'))
  const areaOf = new Map(wallList.map((c) => [interact(fields(c)), area(c.go)]))
  const order = wallUids(level1, managers).map((uid) => areaOf.get(uid))
  if (!/^(ground,)+(second,)+dmz$/.test(order.join())) moved('Walls', 'their order', 'the ground floor, the second floor, then one DMZ wall', `${walls.ground}, ${walls.second} and ${walls.dmz} walls in another order`)

  // MainGameManager is mostly object references and is not read field by field: internetWalls is found by what it
  // holds, one reference to the DMZ wall, and wallToBuy and wallPrice follow it.
  const [manager] = of('MainGameManager')
  const key = Buffer.alloc(16)
  key.writeUInt32LE(1, 0)
  key.writeBigInt64LE(BigInt(wallList.find((c) => area(c.go) === 'dmz').pathId), 8)
  const at = manager.bytes.indexOf(key, manager.fieldsAt)
  if (at < 0 || at % 4 || manager.bytes.indexOf(key, at + 1) >= 0) moved(label(manager), 'internetWalls', 'one reference to the DMZ wall', 'no such array, or more than one')
  const r = reader(manager.bytes, at + 16, manager.bytes.length, layout(label(manager)))
  r.zeros(12, 'wallToBuy')
  const wallPrice = tidy(ranged(manager, 'wallPrice', r.f32('wallPrice'), 1, 10_000_000))

  const panels = new Map()
  for (const c of of('PatchPanel')) {
    const p = fields(c)
    usable(c, p, [HAND.PatchPanel])
    p.string('patchPanelId')
    p.i32('patchPanelType')
    if (p.bool('isStaticPanel')) panels.set(c.go, 0)
    p.end()
  }
  const internet = new Set(of('Internet').map((c) => c.go))
  let internetPorts = 0
  for (const c of of('CableLink')) {
    for (const go of chain(c.go)) {
      if (internet.has(go)) internetPorts++
      else if (panels.has(go)) panels.set(go, panels.get(go) + 1)
    }
  }
  const ports = [...new Set(panels.values())]
  if (ports.length !== 1 || ports[0] < 2 || ports[0] % 2) moved('The static patch panels', 'their ports', 'the same even number on each', ports.join(', ') || 'no static panel')

  return {
    floors: [{ name: 'Ground floor', walls: walls.ground, rackMounts: mounts.ground }, { name: 'Second floor', walls: walls.second, rackMounts: mounts.second }],
    dmz: { rackMounts: mounts.dmz, internetPorts },
    wallPrice,
    floorPatchPanels: { count: panels.size, linksEach: ports[0] / 2 },
    designerRoom: { rackMounts: mounts.designer },
  }
}
