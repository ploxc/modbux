import z from 'zod'
import { BITMAP_DATATYPE } from './types/bitmap'
import type { BitMapConfig } from './types/bitmap'
import type { DataType } from './types/datatype'
import { RegisterMapConfigSchema } from './types/client'
import type { RegisterMapConfig, RegisterMapping, RegisterMapValue } from './types/client'
import { MAX_REGISTER_ADDRESS } from './types/ranges'
import type { RegisterType } from './types/register'
import { emptyRegisterMapping } from './default'
import { formatZodError } from './migrations/shared'

/**
 * Reads a `.mbmap` file, the open Modbus register map format of
 * https://github.com/nobrega8/mbmap-library (SPEC.md), into the register mapping
 * the client keeps.
 *
 * The client's mapping holds less than a map does: a data type, a scaling
 * factor, a comment, a bit map, and one endianness for the whole client. What a
 * map says beyond that is not dropped without a word. `importMbmap` returns it
 * in `warnings`, and the Load button shows them.
 */

/** The only version of the format this reads. */
export const MBMAP_VERSION = 2

const MbmapAreaSchema = z.enum(['coil', 'discrete', 'input', 'holding'])
const MbmapOrderSchema = z.enum(['big', 'little'])
const MbmapTypeSchema = z.enum([
  'bool',
  'int16',
  'uint16',
  'int32',
  'uint32',
  'int64',
  'uint64',
  'float32',
  'float64',
  'string'
])
type MbmapType = z.infer<typeof MbmapTypeSchema>

const MbmapRegisterSchema = z.object({
  name: z.string().min(1),
  area: MbmapAreaSchema,
  address: z
    .number()
    .int()
    .min(0)
    .max(MAX_REGISTER_ADDRESS + 1),
  type: MbmapTypeSchema,
  length: z.number().int().min(1).optional(),
  bit: z.number().int().min(0).max(15).optional(),
  bits: z.number().int().min(1).max(16).optional(),
  scale: z.number().optional(),
  scale_factor: z.string().optional(),
  offset: z.number().optional(),
  unit: z.string().optional(),
  byte_order: MbmapOrderSchema.optional(),
  word_order: MbmapOrderSchema.optional(),
  description: z.string().optional()
})
type MbmapRegister = z.infer<typeof MbmapRegisterSchema>

const MbmapFileSchema = z.object({
  mbmap: z.literal(MBMAP_VERSION),
  vendor: z.string().optional(),
  model: z.string().optional(),
  address_base: z.union([z.literal(0), z.literal(1)]).default(0),
  byte_order: MbmapOrderSchema.default('big'),
  word_order: MbmapOrderSchema.default('big'),
  registers: z.array(MbmapRegisterSchema)
})

const REGISTER_TYPE_OF_AREA: Record<z.infer<typeof MbmapAreaSchema>, RegisterType> = {
  coil: 'coils',
  discrete: 'discrete_inputs',
  input: 'input_registers',
  holding: 'holding_registers'
}

const DATA_TYPE_OF_MBMAP_TYPE: Record<Exclude<MbmapType, 'bool'>, DataType> = {
  int16: 'int16',
  uint16: 'uint16',
  int32: 'int32',
  uint32: 'uint32',
  int64: 'int64',
  uint64: 'uint64',
  float32: 'float',
  float64: 'double',
  string: 'utf8'
}

/** How many registers the client reads for a string whose next mapped address is far. */
const CLIENT_MAX_STRING_REGISTERS = 24

export interface MbmapImport {
  config: RegisterMapConfig
  /** What the map says and the client cannot hold, one sentence each. */
  warnings: string[]
}

/** Whether the text is a JSON object that claims to be a `.mbmap`, whatever its version. */
export const isMbmapFile = (raw: string): boolean => {
  try {
    const parsed: unknown = JSON.parse(raw)
    return (
      typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && 'mbmap' in parsed
    )
  } catch {
    return false
  }
}

/** The text a register's row carries in the comment column: name, unit, description. */
const commentOf = (register: MbmapRegister): string => {
  const unit = register.unit ? ` [${register.unit}]` : ''
  const description = register.description ? ` - ${register.description}` : ''
  return `${register.name}${unit}${description}`
}

/**
 * The bits a register names, as the keys of a client bit map.
 *
 * A `bool` names one bit, and a `uint16` with `bits` names a run of them.
 */
const bitsOf = (register: MbmapRegister): number[] => {
  const first = register.bit ?? 0
  const width = register.type === 'bool' ? 1 : (register.bits ?? 1)
  return Array.from({ length: Math.min(width, 16 - first) }, (_, index) => first + index)
}

/**
 * Converts the text of a `.mbmap` file to a client config.
 *
 * Throws, with a message fit for the snackbar, on text that is not JSON, on a
 * version other than 2, and on a map that does not follow the format.
 */
export function importMbmap(raw: string): MbmapImport {
  const parsed: unknown = JSON.parse(raw)

  const version =
    typeof parsed === 'object' && parsed !== null && 'mbmap' in parsed ? parsed.mbmap : undefined
  if (version !== MBMAP_VERSION) {
    throw new Error(
      `Only .mbmap version ${MBMAP_VERSION} can be opened, this file says ${JSON.stringify(version)}`
    )
  }

  const result = MbmapFileSchema.safeParse(parsed)
  if (!result.success) {
    throw new Error(`Invalid .mbmap file: ${formatZodError(result.error)}`)
  }
  const file = result.data

  const warnings: string[] = []
  const registerMapping: RegisterMapping = emptyRegisterMapping()
  const bitsAt = new Map<string, BitMapConfig>()

  const fileWordOrder = file.word_order
  let unsupportedByteOrder = 0
  let unsupportedWordOrder = 0
  let unsupportedOffset = 0
  let unsupportedScaleFactor = 0

  for (const register of file.registers) {
    const wireAddress = register.address - file.address_base
    if (wireAddress < 0 || wireAddress > MAX_REGISTER_ADDRESS) {
      warnings.push(`${register.name}: address ${register.address} is outside 0-65535`)
      continue
    }

    const registerType = REGISTER_TYPE_OF_AREA[register.area]
    const mapping = registerMapping[registerType]
    const comment = commentOf(register)

    // The client configures a data type for registers only. A coil or a
    // discrete input takes a comment and nothing else.
    if (register.area === 'coil' || register.area === 'discrete') {
      if (mapping[wireAddress]) {
        warnings.push(`${register.name}: ${registerType} ${wireAddress} is already named`)
        continue
      }
      mapping[wireAddress] = { comment }
      continue
    }

    const type = register.type
    if (type === 'bool' || register.bit !== undefined) {
      const key = `${registerType}:${wireAddress}`
      const entries = bitsAt.get(key) ?? {}
      const bits = bitsOf(register)
      const label = bits.length > 1 ? `${comment} (bits ${bits[0]}-${bits.at(-1)})` : comment
      for (const bit of bits) entries[String(bit)] = { comment: label }
      bitsAt.set(key, entries)
      continue
    }

    if (mapping[wireAddress]) {
      warnings.push(`${register.name}: ${registerType} ${wireAddress} is already mapped`)
      continue
    }

    const dataType = DATA_TYPE_OF_MBMAP_TYPE[type]

    const value: RegisterMapValue = { dataType, comment }
    if (register.scale !== undefined && register.scale !== 1) value.scalingFactor = register.scale
    mapping[wireAddress] = value

    if (type === 'string' && (register.length ?? 0) > CLIENT_MAX_STRING_REGISTERS) {
      warnings.push(
        `${register.name}: only the first ${CLIENT_MAX_STRING_REGISTERS} registers of the string are read`
      )
    }
    if (register.offset !== undefined && register.offset !== 0) unsupportedOffset++
    if (register.scale_factor !== undefined) unsupportedScaleFactor++
    if ((register.byte_order ?? file.byte_order) === 'little' && type !== 'string') {
      unsupportedByteOrder++
    }
    const wordOrder = register.word_order ?? fileWordOrder
    if (wordOrder !== fileWordOrder && !['int16', 'uint16', 'string'].includes(type)) {
      unsupportedWordOrder++
    }
  }

  // Bits of one register become the client's bit map, unless the same register
  // also has a plain data type, which the grid would otherwise lose.
  for (const [key, entries] of bitsAt) {
    const [registerType, address] = key.split(':') as [RegisterType, string]
    const mapping = registerMapping[registerType]
    const existing = mapping[Number(address)]
    if (existing) {
      warnings.push(
        `${registerType} ${address}: its bits are named in the map, but the register is mapped as ${existing.dataType}`
      )
      continue
    }
    mapping[Number(address)] = { dataType: BITMAP_DATATYPE, bitMap: entries }
  }

  if (unsupportedByteOrder > 0) {
    warnings.push(
      `${unsupportedByteOrder} register(s) have little byte order, which the client cannot swap`
    )
  }
  if (unsupportedWordOrder > 0) {
    warnings.push(
      `${unsupportedWordOrder} register(s) have a word order other than the file's ${fileWordOrder}, and the client has one for all`
    )
  }
  if (unsupportedOffset > 0) {
    warnings.push(`${unsupportedOffset} register(s) have an offset, which is not applied`)
  }
  if (unsupportedScaleFactor > 0) {
    warnings.push(
      `${unsupportedScaleFactor} register(s) have a scale factor register, which is not applied`
    )
  }

  const name = [file.vendor, file.model].filter(Boolean).join(' ')
  const config = RegisterMapConfigSchema.parse({
    version: 2,
    modbuxVersion: '',
    name: name || undefined,
    littleEndian: fileWordOrder === 'little',
    registerMapping
  } satisfies RegisterMapConfig)

  return { config, warnings }
}
