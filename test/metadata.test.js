// Pure checks always run. Checks against the real game run only when it is installed; it is found the way the
// server finds it (Steam's library folders, or DATACENTER_DIR), through the repo's src/game.js.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { constants, stringLiterals } from '../src/metadata.js'
import { assetPath } from '../src/game.js'
import { loadTypes, declarations } from '../src/assemblies.js'

const read = (key) => { try { return fs.readFileSync(assetPath(key)) } catch { return null } }
const metadata = read('metadata')
const assembly = read('gameAssembly')
const needsGame = { skip: metadata ? false : 'Data Center is not installed' }
const needsAssembly = { skip: metadata && assembly ? false : 'no game or no MelonLoader-generated assembly' }

const READERS = { stringLiterals, constants }
const MAGIC = 0xfab11baf
const header = (version, size = 8) => {
  const buf = Buffer.alloc(size)
  buf.writeUInt32LE(MAGIC, 0)
  buf.writeInt32LE(version, 4)
  return buf
}
// Small repeatable generator, so a failing fuzz case can be run again.
const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
// Runs both readers on bad input: each must throw this module's own error, and quickly.
const mustRefuse = (buf, pattern = /global-metadata\.dat/) => {
  for (const [name, reader] of Object.entries(READERS)) {
    const started = performance.now()
    assert.throws(() => reader(buf), (e) => e instanceof Error && !(e instanceof RangeError) && pattern.test(e.message), name)
    assert.ok(performance.now() - started < 1000, `${name} took too long to refuse`)
  }
}

test('input that is not a metadata file is refused', () => {
  mustRefuse(Buffer.alloc(0), /wrong magic/)
  mustRefuse(Buffer.from('not metadata at all'), /wrong magic/)
  const next = random(1)
  mustRefuse(Buffer.from(Array.from({ length: 1 << 16 }, () => Math.floor(next() * 256))), /wrong magic/)
  mustRefuse('a string', /expected a Buffer/)
})

test('an unverified version is refused by name', () => {
  for (const version of [24, 31, 107, 109]) mustRefuse(header(version, 4096), new RegExp(`version ${version}\\. Supported: 108`))
})

test('a header that is cut short or points past the end is refused', () => {
  mustRefuse(header(108), /header is cut short/)
  mustRefuse(header(108, 600), /header is cut short/) // all zero: no section table at all
  const far = header(108, 600)
  far.writeUInt32LE(500, 8)
  far.writeUInt32LE(0x7fffffff, 12)
  mustRefuse(far, /runs past the end of the file/)
  // Sections that fit but are empty: the tables then turn out not to fit together.
  const empty = header(108, 600)
  for (let at = 8; at < 500; at += 12) empty.writeUInt32LE(500, at)
  mustRefuse(empty, /literal table does not match|System\.Int32 was not found/)
})

test('string literals from the real game', needsGame, () => {
  const started = performance.now()
  const literals = stringLiterals(metadata)
  assert.ok(performance.now() - started < 2000, 'reading the literals took too long')
  assert.ok(literals.length > 10_000)
  for (const known of ['[ModLoader] No config.json found in ', 'workshop_{0}', '[Coop]AutoSave_Backup_']) {
    assert.ok(literals.includes(known), known)
  }
  assert.ok(literals.every((s) => typeof s === 'string'))
})

test('constants from the real game match values known by another route', needsGame, () => {
  const started = performance.now()
  const all = constants(metadata)
  assert.ok(performance.now() - started < 2000, 'reading the constants took too long')
  const find = (owner, name) => all.find((c) => c.owner === owner && c.name === name) ?? assert.fail(`${owner}.${name} is missing`)
  const expect = (owner, name, type, value) => assert.deepEqual(find(owner, name), { owner, name, type, value })

  // Game values: a save's service request text ("Reward: 10000"), the SAN tutorial (text uid 377: 6 disks,
  // 2.5:1, 1 TB needs 1 Gbit) and the shop unlock key that saves store.
  expect('ServiceRequests', 'SRMoneyReward', 'float', 10000)
  expect('StorageBox', 'MinDisksForRaid', 'int', 6)
  expect('StorageBox', 'DataReductionRatio', 'float', 2.5)
  expect('SanNetwork', 'GbitPerTB', 'float', 1)
  expect('ComputerShop', 'designerRoomGuid', 'string', 'designer-room-unlock')
  // Text uid 344 only shows this as "{0}%"; the 0.25 itself comes from the review that asked for this pin.
  expect('ServiceRequests', 'IncomePenaltyPerOpenSR', 'float', 0.25)

  // Library values fixed by .NET, xxHash and Unity's Input System, one per stored type.
  expect('System.DateTime', 'TicksPerSecond', 'long', 10000000)
  expect('System.DateTime', 'MaxTicks', 'long', '3155378975999999999')
  expect('System.DateTime', 'KindLocal', 'ulong', '9223372036854775808')
  expect('System.DateTime', 'OADateMinAsDouble', 'double', -657435)
  expect('System.DateTime', 'DaysTo1970', 'int', 719162)
  expect('System.DateTime', 'TicksField', 'string', 'ticks')
  expect('System.Enum', 'enumSeperator', 'string', ', ')
  expect('Unity.Core.XXHash', 'prime32v1', 'uint', 2654435761)
  expect('Unity.Core.XXHash', 'prime64v1', 'ulong', '11400714785074694791')
  expect('Unity.Cinemachine.ClipperOffset', 'TwoPi', 'double', 2 * Math.PI)
  expect('UnityEngine.InputSystem.InputBinding', 'Separator', 'char', ';')
  expect('UnityEngine.Rendering.LightmapUtils', 'LightmapIndexNull', 'short', -1)
  expect('Unity.Entities.ComponentDependencyManager', 'NullTypeIndex', 'ushort', 65535)
  expect('Newtonsoft.Json.JsonSerializerSettings', 'DefaultCheckAdditionalContent', 'bool', false)
  expect('CoopWorldSync', 'KindRouter', 'byte', 3)

  assert.ok(all.length > 1000)
  assert.ok(all.every((c) => c.value !== undefined && !c.owner.startsWith('<PrivateImplementationDetails>')))
})

test('constants join to the game assembly and agree with its types', needsAssembly, () => {
  const types = loadTypes(assembly)
  const kinds = new Map(types.map((t) => [t.nestedIn ? `${t.nestedIn}.${t.name}` : t.namespace ? `${t.namespace}.${t.name}` : t.name, t.kind]))
  const declared = new Map(declarations(types).map((d) => [d.name, d.declaration]))
  const game = constants(metadata).filter((c) => kinds.has(c.owner))
  assert.ok(game.length > 50)
  for (const c of game) {
    assert.notEqual(kinds.get(c.owner), 'enum', `${c.owner} is an enum`)
    const declaration = declared.get(`${c.owner}.${c.name}`) ?? assert.fail(`${c.owner}.${c.name} is not in the assembly`)
    // A constant of an enum type would read int here; none exists in 1.2.1, so the names must agree outright.
    assert.equal(declaration, `static ${c.type} ${c.name}`)
  }
})

test('a truncated real file is refused quickly', needsGame, () => {
  for (const length of [7, 8, 100, 499, 500, 87_232, 1_000_000, 7_600_000, 11_600_000, metadata.length - 1]) {
    mustRefuse(metadata.subarray(0, length))
  }
})

test('a corrupted real file never hangs and never fails with anything but its own error', needsGame, () => {
  const section = (position) => ({ start: metadata.readUInt32LE(8 + position * 12), size: metadata.readUInt32LE(12 + position * 12) })
  const corrupt = (change) => { const copy = Buffer.from(metadata); change(copy); return copy }

  const offsets = section(0)
  assert.throws(() => stringLiterals(corrupt((b) => b.writeUInt32LE(0xffffffff, offsets.start + 400))), /string literal offset/)
  const types = section(19)
  // Every type claims the first 65,535 fields, then the first 65,535 nested types: sums no table can hold.
  const everyType = (change) => corrupt((b) => { for (let at = types.start; at < types.start + types.size; at += 66) change(b, at) })
  mustRefuseConstants(everyType((b, at) => { b.writeUInt32LE(0, at + 20); b.writeUInt16LE(0xffff, at + 46) }), /field ranges overlap/)
  mustRefuseConstants(everyType((b, at) => { b.writeUInt16LE(0, at + 32); b.writeUInt16LE(0xffff, at + 50) }), /nested type ranges overlap/)

  // Random damage to each table the readers use: any outcome is fine except a hang or a foreign error.
  const next = random(2)
  for (const position of [0, 1, 2, 7, 8, 11, 15, 19]) {
    for (let round = 0; round < 3; round++) {
      const { start, size } = section(position)
      const damaged = corrupt((b) => {
        const at = start + Math.floor(next() * Math.max(1, size - 4096))
        for (let i = at; i < Math.min(at + 4096, start + size); i++) b[i] = Math.floor(next() * 256)
      })
      for (const [name, reader] of Object.entries(READERS)) {
        const started = performance.now()
        try { reader(damaged) } catch (e) {
          assert.ok(e instanceof Error && !(e instanceof RangeError) && /global-metadata\.dat/.test(e.message), `${name}: ${e.stack}`)
        }
        assert.ok(performance.now() - started < 2000, `${name} took too long on a damaged file`)
      }
    }
  }
})

function mustRefuseConstants(buf, pattern) {
  const started = performance.now()
  assert.throws(() => constants(buf), pattern)
  assert.ok(performance.now() - started < 1000, 'constants took too long to refuse')
}
