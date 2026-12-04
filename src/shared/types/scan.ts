import { RegisterType, RegisterTypeSchema } from './client'
import { z } from 'zod'

/**
 * The timeout a scan gives each request, in milliseconds. Zero switches the
 * timer off in modbus-serial and the scan then hangs on the first silent unit;
 * ten seconds an address is already a long afternoon.
 */
export const SCAN_TIMEOUT_MIN = 100
export const SCAN_TIMEOUT_MAX = 10000

/**
 * The timeout to advise for a unit that answered `after` milliseconds after it
 * was asked: half as long again, so a unit a little slower on the next request
 * still makes it, rounded up to 100 ms and no longer than a scan allows. None
 * where the unit took the longest timeout or more, which is also where the
 * read's Timeout slider ends.
 */
export const adviseTimeout = (after: number): number | undefined =>
  after >= SCAN_TIMEOUT_MAX
    ? undefined
    : Math.min(SCAN_TIMEOUT_MAX, Math.ceil((after * 1.5) / 100) * 100)

// Scan Registers
export interface ScanRegistersParameters {
  addressRange: [number, number]
  length: number
  timeout: number
}

//
//
// Scan Unit ID parameters
export interface ScanUnitIDParameters {
  range: [number, number]
  address: number
  length: number
  registerTypes: RegisterType[]
  timeout: number
}

const ScanUnitIdErrorMessageSchema = z.object({
  coils: z.string(),
  discrete_inputs: z.string(),
  input_registers: z.string(),
  holding_registers: z.string()
})

export const ScanUnitIDResultSchema = z.object({
  id: z.number(),
  /** Answered with data. */
  registerTypes: z.array(RegisterTypeSchema),
  /**
   * Answered with a Modbus exception. A refusal is still an answer: the unit
   * is there and talking, which is the opposite of the silence a unit ID that
   * is not on the bus gives back.
   */
  refusedRegisterTypes: z.array(RegisterTypeSchema).default([]),
  /**
   * Answered after the request had timed out. The unit is there, and slower
   * than the timeout the scan ran at.
   */
  lateRegisterTypes: z.array(RegisterTypeSchema).default([]),
  requestedRegisterTypes: z.array(RegisterTypeSchema),
  errorMessage: ScanUnitIdErrorMessageSchema
})

export type ScanUnitIDResult = z.infer<typeof ScanUnitIDResultSchema>
