declare module 'modbus-serial/utils/crc16' {
  /** Modbus's CRC-16 over `buffer`, as an RTU frame carries it, low byte first. */
  export default function crc16(buffer: Uint8Array): number
}
