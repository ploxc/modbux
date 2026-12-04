import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import ModbusRTU from 'modbus-serial'
import crc16 from 'modbus-serial/utils/crc16'
import { LateAnswers } from '../lateAnswers'

/** `body` with its CRC, as an RTU frame carries it. */
const frame = (...body: number[]): Buffer => {
  const bytes = Buffer.from(body)
  const crc = Buffer.alloc(2)
  crc.writeUInt16LE(crc16(bytes))
  return Buffer.concat([bytes, crc])
}

/** A client whose port and the bytes under it are emitters the test drives. */
const clientOf = (): { client: ModbusRTU; port: EventEmitter; bytes: EventEmitter } => {
  const bytes = new EventEmitter()
  const port = Object.assign(new EventEmitter(), { _client: bytes })
  return { client: { _port: port } as unknown as ModbusRTU, port, bytes }
}

describe('LateAnswers', () => {
  it('over TCP hears the port answer a read that timed out, and says how late', () => {
    const { client, port } = clientOf()
    const late = new LateAnswers(client, 'ModbusTcp', () => 1805)
    const onLate = vi.fn()
    late.expect(5, 'holding_registers', 1000, onLate)
    expect(late.waiting).toBe(true)

    port.emit('data', frame(5, 3, 2, 0x12, 0x34))
    expect(onLate).toHaveBeenCalledWith(805, frame(5, 3, 2, 0x12, 0x34))
    expect(late.waiting).toBe(false)
  })

  it('over RTU finds the frame in the bytes, also split over several chunks and behind noise', () => {
    const { client, bytes, port } = clientOf()
    const late = new LateAnswers(client, 'ModbusRtu', () => 900)
    const onLate = vi.fn()
    late.expect(7, 'coils', 100, onLate)

    // The port's own frames are not where an RTU answer to another unit goes.
    port.emit('data', frame(7, 1, 1, 0x01))
    expect(onLate).not.toHaveBeenCalled()

    const answer = frame(7, 1, 1, 0x01)
    bytes.emit('data', Buffer.concat([Buffer.from([0xff, 0x00]), answer.subarray(0, 2)]))
    expect(onLate).not.toHaveBeenCalled()
    bytes.emit('data', answer.subarray(2))
    expect(onLate).toHaveBeenCalledWith(800, answer)
  })

  it('hears RTU over TCP in the bytes too', () => {
    const { client, bytes } = clientOf()
    const late = new LateAnswers(client, 'ModbusRtuOverTcp', () => 0)
    const onLate = vi.fn()
    late.expect(2, 'input_registers', 0, onLate)
    bytes.emit('data', frame(2, 4, 2, 0, 1))
    expect(onLate).toHaveBeenCalledTimes(1)
  })

  it('takes an exception as an answer', () => {
    const { client, port } = clientOf()
    const late = new LateAnswers(client, 'ModbusTcp', () => 0)
    const onLate = vi.fn()
    late.expect(5, 'discrete_inputs', 0, onLate)
    port.emit('data', frame(5, 0x82, 2))
    expect(onLate).toHaveBeenCalledTimes(1)
  })

  it('passes over a frame with a wrong CRC, of another unit, or of another function code', () => {
    const { client, port } = clientOf()
    const late = new LateAnswers(client, 'ModbusTcp', () => 0)
    const onLate = vi.fn()
    late.expect(5, 'holding_registers', 0, onLate)

    const broken = frame(5, 3, 2, 0x12, 0x34)
    broken.writeUInt8(0x35, 4)
    port.emit('data', broken)
    port.emit('data', frame(6, 3, 2, 0x12, 0x34))
    port.emit('data', frame(5, 4, 2, 0x12, 0x34))
    expect(onLate).not.toHaveBeenCalled()
    expect(late.waiting).toBe(true)
  })

  it('passes over a frame that came before the timeout, as one the RTU port passed over for its length', () => {
    const { client, bytes } = clientOf()
    const late = new LateAnswers(client, 'ModbusRtu', () => 0)
    const onLate = vi.fn()
    // In time, but four data bytes where two were asked: the port never hands it over.
    bytes.emit('data', frame(5, 3, 4, 0, 1, 0, 2))
    late.expect(5, 'holding_registers', 0, onLate)
    bytes.emit('data', Buffer.from([0x00]))
    expect(onLate).not.toHaveBeenCalled()

    bytes.emit('data', frame(5, 3, 2, 0x12, 0x34))
    expect(onLate).toHaveBeenCalledTimes(1)
  })

  it('finds a late frame behind bytes that read like the start of a longer one', () => {
    const { client, bytes } = clientOf()
    const late = new LateAnswers(client, 'ModbusRtu', () => 0)
    const onLate = vi.fn()
    late.expect(7, 'holding_registers', 0, onLate)
    late.expect(5, 'holding_registers', 0, onLate)
    // 07 03 FF reads as unit 7 starting a 260-byte answer that never comes.
    bytes.emit('data', Buffer.concat([Buffer.from([0x07, 0x03, 0xff]), frame(5, 3, 2, 0x12, 0x34)]))
    expect(onLate).toHaveBeenCalledTimes(1)
  })

  it('hears each late answer once', () => {
    const { client, port } = clientOf()
    const late = new LateAnswers(client, 'ModbusTcp', () => 0)
    const onLate = vi.fn()
    late.expect(5, 'holding_registers', 0, onLate)
    port.emit('data', frame(5, 3, 2, 0x12, 0x34))
    port.emit('data', frame(5, 3, 2, 0x12, 0x34))
    expect(onLate).toHaveBeenCalledTimes(1)
  })

  it('hears nothing more once stopped, and waits for nothing', () => {
    const { client, port } = clientOf()
    const late = new LateAnswers(client, 'ModbusTcp', () => 0)
    const onLate = vi.fn()
    late.expect(5, 'holding_registers', 0, onLate)
    late.stop()
    expect(late.waiting).toBe(false)
    expect(port.listenerCount('data')).toBe(0)
  })
})
