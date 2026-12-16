import { describe, it, expect } from 'vitest'
import { importMbmap, isMbmapFile } from '../mbmap'

const mapOf = (overrides: Record<string, unknown>, registers: unknown[]): string =>
  JSON.stringify({ mbmap: 2, vendor: 'Example Corp', model: 'EM-100', registers, ...overrides })

describe('isMbmapFile', () => {
  it('takes an object with an mbmap key, whatever its version', () => {
    expect(isMbmapFile('{"mbmap": 2}')).toBe(true)
    expect(isMbmapFile('{"mbmap": 1}')).toBe(true)
  })

  it('leaves a Modbux config, an array and text that is not JSON', () => {
    expect(isMbmapFile('{"version": 2, "registerMapping": {}}')).toBe(false)
    expect(isMbmapFile('[{"mbmap": 2}]')).toBe(false)
    expect(isMbmapFile('not json')).toBe(false)
  })
})

describe('importMbmap', () => {
  it('names the config after the vendor and the model', () => {
    const { config } = importMbmap(mapOf({}, []))
    expect(config.name).toBe('Example Corp EM-100')
    expect(config.version).toBe(2)
  })

  it('files each area under its own register type', () => {
    const { config, warnings } = importMbmap(
      mapOf({}, [
        { name: 'Voltage', area: 'input', address: 0, type: 'float32', unit: 'V' },
        { name: 'Energy', area: 'holding', address: 256, type: 'uint32', scale: 0.01 },
        { name: 'Reset', area: 'coil', address: 0, type: 'bool', description: 'Write 1' },
        { name: 'Alarm', area: 'discrete', address: 3, type: 'bool' }
      ])
    )
    expect(warnings).toEqual([])
    expect(config.registerMapping.input_registers[0]).toEqual({
      dataType: 'float',
      comment: 'Voltage [V]'
    })
    expect(config.registerMapping.holding_registers[256]).toEqual({
      dataType: 'uint32',
      comment: 'Energy',
      scalingFactor: 0.01
    })
    expect(config.registerMapping.coils[0]).toEqual({ comment: 'Reset - Write 1' })
    expect(config.registerMapping.discrete_inputs[3]).toEqual({ comment: 'Alarm' })
  })

  it('names the client data type of every mbmap type', () => {
    const types = ['int16', 'uint16', 'int32', 'uint32', 'int64', 'uint64', 'float32', 'float64']
    const { config } = importMbmap(
      mapOf(
        {},
        types.map((type, index) => ({ name: type, area: 'holding', address: index * 4, type }))
      )
    )
    expect(
      Object.values(config.registerMapping.holding_registers).map((value) => value?.dataType)
    ).toEqual(['int16', 'uint16', 'int32', 'uint32', 'int64', 'uint64', 'float', 'double'])
  })

  it('reads a string as utf8 at its first register', () => {
    const { config } = importMbmap(
      mapOf({}, [{ name: 'Serial', area: 'holding', address: 1024, type: 'string', length: 8 }])
    )
    expect(config.registerMapping.holding_registers[1024]?.dataType).toBe('utf8')
  })

  it('turns an address base of 1 into the address on the wire', () => {
    const { config } = importMbmap(
      mapOf({ address_base: 1 }, [{ name: 'First', area: 'holding', address: 1, type: 'int16' }])
    )
    expect(config.registerMapping.holding_registers[0]?.comment).toBe('First')
    expect(config.registerMapping.holding_registers[1]).toBeUndefined()
  })

  it('gathers the bits of one register into a bit map', () => {
    const { config, warnings } = importMbmap(
      mapOf({}, [
        { name: 'Relay', area: 'holding', address: 512, type: 'bool', bit: 3 },
        { name: 'Alarm', area: 'holding', address: 512, type: 'bool', bit: 4 },
        { name: 'Mode', area: 'holding', address: 512, type: 'uint16', bit: 8, bits: 2 }
      ])
    )
    expect(warnings).toEqual([])
    expect(config.registerMapping.holding_registers[512]).toEqual({
      dataType: 'bitmap',
      bitMap: {
        '3': { comment: 'Relay' },
        '4': { comment: 'Alarm' },
        '8': { comment: 'Mode (bits 8-9)' },
        '9': { comment: 'Mode (bits 8-9)' }
      }
    })
  })

  it('keeps a plain register over bits that share its address, and says so', () => {
    const { config, warnings } = importMbmap(
      mapOf({}, [
        { name: 'Status', area: 'holding', address: 5, type: 'uint16' },
        { name: 'Relay', area: 'holding', address: 5, type: 'bool', bit: 0 }
      ])
    )
    expect(config.registerMapping.holding_registers[5]?.dataType).toBe('uint16')
    expect(warnings).toHaveLength(1)
  })

  it('takes the word order of the file as the client endianness', () => {
    expect(importMbmap(mapOf({ word_order: 'little' }, [])).config.littleEndian).toBe(true)
    expect(importMbmap(mapOf({}, [])).config.littleEndian).toBe(false)
  })

  it('lists what the client cannot hold instead of dropping it', () => {
    const { warnings } = importMbmap(
      mapOf({}, [
        { name: 'Offset', area: 'holding', address: 0, type: 'int16', offset: 5 },
        { name: 'Power', area: 'holding', address: 1, type: 'int16', scale_factor: 'W_SF' },
        { name: 'Swapped', area: 'holding', address: 2, type: 'int32', byte_order: 'little' },
        { name: 'Words', area: 'holding', address: 4, type: 'int32', word_order: 'little' }
      ])
    )
    expect(warnings).toHaveLength(4)
    expect(warnings.join(' ')).toMatch(/offset/)
    expect(warnings.join(' ')).toMatch(/scale factor/)
    expect(warnings.join(' ')).toMatch(/byte order/)
    expect(warnings.join(' ')).toMatch(/word order/)
  })

  it('refuses a version other than 2 and says which', () => {
    expect(() => importMbmap('{"mbmap": 1}')).toThrow('Only .mbmap version 2 can be opened')
  })

  it('refuses a map that does not follow the format', () => {
    expect(() =>
      importMbmap(mapOf({}, [{ name: 'Bad', area: 'nowhere', address: 0, type: 'int16' }]))
    ).toThrow('Invalid .mbmap file')
  })

  it('skips an address outside the range with a warning', () => {
    const { config, warnings } = importMbmap(
      mapOf({}, [{ name: 'Far', area: 'holding', address: 65536, type: 'int16' }])
    )
    expect(config.registerMapping.holding_registers).toEqual({})
    expect(warnings).toEqual(['Far: address 65536 is outside 0-65535'])
  })
})
