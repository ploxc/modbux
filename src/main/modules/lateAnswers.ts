import type ModbusRTU from 'modbus-serial'
import crc16 from 'modbus-serial/utils/crc16'
import type { Protocol, RegisterType } from '@shared'

/** The function code each register type is read with. */
const FUNCTION_CODE: Record<RegisterType, number> = {
  coils: 1,
  discrete_inputs: 2,
  holding_registers: 3,
  input_registers: 4
}

/** The longest read answer: unit id, function code, a byte count of 255, the data and CRC. */
const LONGEST_FRAME = 260

/**
 * The length of the read answer or exception whose unit id is at `start` and
 * whose function code is `functionCode`. Undefined while its byte count has
 * not arrived.
 */
const frameLength = (bytes: Buffer, start: number, functionCode: number): number | undefined => {
  // Unit id, function code, exception code and CRC.
  if (functionCode & 0x80) return 5
  const byteCount = bytes[start + 2]
  // Unit id, function code, byte count, the data and CRC.
  return byteCount === undefined ? undefined : 3 + byteCount + 2
}

interface Listenable {
  on(event: 'data', listener: (chunk: Buffer) => void): unknown
  off(event: 'data', listener: (chunk: Buffer) => void): unknown
}

/**
 * What modbus-serial does not type. `_port` emits each frame it took apart as
 * an RTU frame, `_client` is the serial port or socket underneath it.
 */
interface PortInternals {
  _port: Listenable & { _client: Listenable }
}

interface Expected {
  askedAt: number
  /** How many bytes had arrived when the request timed out: its answer comes after them. */
  after: number
  onLate: (after: number, frame: Buffer) => void
}

const keyOf = (unitId: number, functionCode: number): string => `${unitId}:${functionCode}`

/**
 * Hears a unit answer a request that already timed out.
 *
 * modbus-serial drops such an answer: over TCP it finds the transaction by its
 * id and sees the timeout fired, and over RTU and RTU over TCP the port hands
 * over only a frame of the unit id asked at that moment. Measured on 4 Dec
 * 2026 against a slave answering unit 5 after 800 ms, at a 500 ms timeout: the
 * TCP port emitted the frame 805 ms after the request, and the serial port's
 * raw bytes held it 802 ms after, while the RTU port emitted nothing.
 *
 * So over TCP this listens on the port's frames, and otherwise on the bytes
 * under it, where it finds the frame by its unit id, function code and CRC.
 */
export class LateAnswers {
  private _expected = new Map<string, Expected>()
  /** The bytes kept for a frame still arriving, and how many came before them. */
  private _bytes = Buffer.alloc(0)
  private _dropped = 0
  private _source: Listenable

  constructor(
    client: ModbusRTU,
    protocol: Protocol,
    private _now: () => number = Date.now
  ) {
    const port = (client as unknown as PortInternals)._port
    this._source = protocol === 'ModbusTcp' ? port : port._client
    this._source.on('data', this._receive)
  }

  /** Whether a request that timed out may still be answered. */
  get waiting(): boolean {
    return this._expected.size > 0
  }

  /**
   * Waits for `unitId` to answer the `registerType` read asked at `askedAt`
   * that timed out, and calls `onLate` with how many milliseconds after it
   * asked the answer came and the answer as an RTU frame.
   */
  expect = (
    unitId: number,
    registerType: RegisterType,
    askedAt: number,
    onLate: (after: number, frame: Buffer) => void
  ): void => {
    this._expected.set(keyOf(unitId, FUNCTION_CODE[registerType]), {
      askedAt,
      after: this._dropped + this._bytes.length,
      onLate
    })
  }

  stop = (): void => {
    this._source.off('data', this._receive)
    this._expected.clear()
  }

  private _receive = (chunk: Buffer): void => {
    const bytes = Buffer.concat([this._bytes, chunk])
    let consumed = 0
    for (let start = 0; start + 1 < bytes.length; start++) {
      const functionCode = bytes.readUInt8(start + 1)
      const key = keyOf(bytes.readUInt8(start), functionCode & 0x7f)
      const expected = this._expected.get(key)
      // A frame that came before the timeout is not a late answer: one the RTU
      // port passed over for its length would read as one.
      if (expected === undefined || this._dropped + start < expected.after) continue
      const length = frameLength(bytes, start, functionCode)
      // Still arriving, or two bytes of data that read like a frame's start.
      if (length === undefined || start + length > bytes.length) continue
      const end = start + length
      if (crc16(bytes.subarray(start, end - 2)) !== bytes.readUInt16LE(end - 2)) continue
      this._expected.delete(key)
      expected.onLate(this._now() - expected.askedAt, Buffer.from(bytes.subarray(start, end)))
      consumed = end
      start = end - 1
    }
    const keep = Math.max(consumed, bytes.length - LONGEST_FRAME)
    this._dropped += keep
    this._bytes = bytes.subarray(keep)
  }
}
