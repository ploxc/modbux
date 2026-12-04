import ModbusRTU from 'modbus-serial'
import { AppState } from '../state'
import {
  AddressGroup,
  adviseTimeout,
  BackendMessage,
  SCAN_TIMEOUT_MAX,
  BaseDataType,
  ClientState,
  convertBitData,
  convertRegisterData,
  createRegisters,
  groupAddressInfos,
  humanizeSerialError,
  PROTOCOL_LABELS,
  RawTransaction,
  RegisterData,
  RegisterType,
  ScanRegistersParameters,
  ScanUnitIDParameters,
  ScanUnitIDResult,
  Transaction,
  Windows,
  WriteParameters
} from '@shared'
import { WriteCoilResult, WriteMultipleResult, WriteRegisterResult } from 'modbus-serial/ModbusRTU'
import round from 'lodash/round'
import { DateTime } from 'luxon'
import { v4 } from 'uuid'
import { LateAnswers } from './lateAnswers'

type TryReadFn = (type: RegisterType, address: number, length: number) => Promise<RegisterData[]>

type ScanUnitIdFn = ({
  id,
  address,
  length,
  registerTypes,
  scan
}: Omit<ScanUnitIDParameters, 'range' | 'timeout'> & {
  id: number
  scan: UnitIdScan
}) => Promise<ScanUnitIDResult | undefined>

/** What one unit id scan keeps across its units. */
interface UnitIdScan {
  lateAnswers: LateAnswers
  /** Each unit's result, from the moment it is sent. */
  results: ScanUnitIDResult[]
  /** The requests sent, and how many of them timed out. */
  requests: number
  timeouts: number
}

/**
 * An exception reply rather than silence.
 *
 * modbus-serial hangs `modbusCode` on the error it builds from an exception
 * frame, and nothing else it throws carries one: a timeout is a
 * TransactionTimedOutError, a closed port is a PortNotOpenError. So the code
 * is the whole test, and it separates a unit that refused a request from a
 * unit that was never there.
 */
const isModbusException = (error: unknown): boolean =>
  typeof (error as { modbusCode?: unknown })?.modbusCode === 'number'

/** modbus-serial's TransactionTimedOutError, the one error a late answer can follow. */
const isTimeout = (error: unknown): boolean => (error as { errno?: unknown })?.errno === 'ETIMEDOUT'

/**
 * How long a unit id scan listens, after its last request, for a unit
 * answering one that timed out: the unit asked last may be the one on the bus.
 * As long as the longest timeout a scan takes. On site on 3 Dec 2026 a panel
 * gave no answer within 3 s, and a PLC read it at a 6 s timeout.
 */
const LATE_ANSWER_WAIT = SCAN_TIMEOUT_MAX

/** The values in the data of a read answer, the way modbus-serial hands them over. */
const wordsOf = (buffer: Buffer): number[] =>
  Array.from({ length: buffer.length / 2 }, (_, i) => buffer.readUInt16BE(i * 2))
const bitsOf = (buffer: Buffer): boolean[] =>
  Array.from(
    { length: buffer.length * 8 },
    (_, i) => ((buffer.readUInt8(i >> 3) >> (i & 7)) & 1) === 1
  )

/** A read of one block, as it was sent. */
interface SentRead {
  unitId: number
  type: RegisterType
  address: number
  length: number
  timeout: number
  littleEndian: boolean
}

/** Neither data, nor an exception, nor a late answer, to any request. */
const heardNothing = (result: ScanUnitIDResult): boolean =>
  result.registerTypes.length === 0 &&
  result.refusedRegisterTypes.length === 0 &&
  result.lateRegisterTypes.length === 0

/** Modbus frames read the way a protocol analyser prints them. */
const toHexString = (bytes: Uint8Array | undefined): string =>
  bytes === undefined
    ? ''
    : Array.from(bytes)
        .map((byte) => Number(byte).toString(16).toUpperCase().padStart(2, '0'))
        .join(' ')

export interface ClientParams {
  appState: AppState
  windows: Windows
}

export class ModbusClient {
  private _client: ModbusRTU
  private _appState: AppState
  private _windows: Windows

  private _clientState: ClientState = {
    connectState: 'disconnected',
    polling: false,
    scanningUniId: false,
    scanningRegisters: false
  }

  private _pollTimeout: NodeJS.Timeout | undefined
  /** Listening for a late answer to the last read, and when it stops. */
  private _readLate: LateAnswers | undefined
  private _readLateTimeout: NodeJS.Timeout | undefined
  private _totalScans = 1
  private _scansDone = 1

  private _reconnectTimeout: NodeJS.Timeout | undefined
  private _shouldAutoReconnect = true
  private _reconnectDelay = 3000 // ms
  private _consecutiveReconnects = 0
  private _maxConsecutiveReconnects = 5
  private _reconnectResetTimeout: NodeJS.Timeout | undefined
  private _reconnectWasPolling = false
  private _reconnectResumePollingTimeout: NodeJS.Timeout | undefined

  private _deliberateDisconnect = false

  constructor({ appState, windows }: ClientParams) {
    this._client = new ModbusRTU()
    this._appState = appState
    this._windows = windows

    this._client
      .on('error', (error) => {
        this._clientState.connectState = 'disconnected'
        this._sendClientState()
        this._emitMessage({
          message: (error as Error).message || 'Connection error',
          variant: 'error',
          error: error
        })
      })
      .on('close', () => {
        // If we were connected, go to 'connecting' and try to reconnect
        if (this._shouldAutoReconnect) {
          // Remeber polling state before trying to reconnect
          this._reconnectWasPolling = this._clientState.polling

          // Only emit reconnecting message if not already in connecting state
          if (!this._reconnectTimeout) {
            this._emitMessage({
              message: `Connection lost, reconnecting (${this._consecutiveReconnects + 1}/${this._maxConsecutiveReconnects})...`,
              variant: 'warning',
              error: null
            })
          }
          this._clientState.connectState = 'connecting'
          this._sendClientState()
          this._scheduleReconnect()
        } else {
          this._clientState.connectState = 'disconnected'
          this._sendClientState()
          if (!this._deliberateDisconnect) {
            this._emitMessage({
              message: 'Connection closed unexpectedly',
              variant: 'error',
              error: null
            })
          } else {
            this._deliberateDisconnect = false
          }
        }
      })
  }

  // Events
  private _emitMessage = (message: BackendMessage): void => {
    this._windows.send('backend_message', message)
  }
  private _sendClientState = (): void => {
    this._windows.send('client_state', this._clientState)
  }
  private _sendData = (data: RegisterData[]): void => {
    this._windows.send('register_data', data)
  }
  private _sendTransaction = (transaction: Transaction): void => {
    this._windows.send('transaction', transaction)
  }
  private _sendUnitIdResult = (result: ScanUnitIDResult): void => {
    this._windows.send('scan_unit_id_result', result)
  }

  private _sendGroups = (groups: AddressGroup[]): void => {
    this._windows.send('address_groups', groups)
  }

  private _sendScanProgress = async (): Promise<void> => {
    this._scansDone++
    const progress = round((this._scansDone / this._totalScans) * 100, 2)
    this._windows.send('scan_progress', progress)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }

  //
  //
  // Utils
  private _setConnected = (): void => {
    this._clientState.connectState = 'connected'
    this._sendClientState()
  }
  private _setDisconnected = (): void => {
    this._clientState.connectState = 'disconnected'
    this.stopPolling()
    this._sendClientState()
  }

  //
  //
  // Connect
  // --- Auto-reconnect logic ---
  private _reconnectTriggered = false
  private _scheduleReconnect = (): void => {
    this._consecutiveReconnects++

    if (this._consecutiveReconnects >= this._maxConsecutiveReconnects) {
      this._shouldAutoReconnect = false
      this._emitMessage({
        message: 'Too many consecutive reconnect attempts, giving up',
        variant: 'error',
        error: null
      })
      this._reconnectWasPolling = false
      clearTimeout(this._reconnectResumePollingTimeout)
      this._setDisconnected()
      return
    }

    if (this._reconnectTimeout) clearTimeout(this._reconnectTimeout)
    this._reconnectTimeout = setTimeout(() => {
      this._reconnectTriggered = true
      this.connect()
    }, this._reconnectDelay)
  }

  // --- Override connect/disconnect to manage auto-reconnect ---
  public connect = async (): Promise<void> => {
    this._shouldAutoReconnect = true
    this._deliberateDisconnect = false
    if (!this._reconnectTriggered) this._consecutiveReconnects = 0
    if (this._reconnectTimeout) clearTimeout(this._reconnectTimeout)
    this._reconnectTimeout = undefined
    this._clientState.connectState = 'connecting'
    this._sendClientState()

    const { protocol, tcp, rtu, unitId } = this._appState.connectionConfig
    const { host, options: tcpOptions } = tcp
    const { com, options: rtuOptions } = rtu

    if (this._client.isOpen) {
      this._emitMessage({ message: 'Already connected', variant: 'warning', error: null })
      this._setConnected()
      this._reconnectTriggered = false
      return
    }

    this._client.setTimeout(3000)
    this._client.setID(unitId)

    // Enables storing transaction requests and responses for logging purposes
    this._client['isDebugEnabled'] = true

    // Connect
    rtuOptions['autoOpen'] = true

    try {
      if (protocol === 'ModbusTcp') {
        await this._client.connectTCP(host, tcpOptions)
      } else if (protocol === 'ModbusRtuOverTcp') {
        // Encapsulated RTU: a full RTU frame (with CRC) sent raw over a TCP
        // socket, for serial-to-Ethernet gateways in transparent mode.
        // connectTelnet writes the RTU frame unchanged; connectTcpRTUBuffered
        // would instead rewrap it as MBAP (i.e. plain Modbus TCP), which is
        // not RTU over TCP.
        await this._client.connectTelnet(host, {
          port: tcpOptions.port,
          timeout: tcpOptions.timeout
        })
      } else {
        await this._client.connectRTUBuffered(com, {
          baudRate: Number(rtuOptions.baudRate),
          dataBits: rtuOptions.dataBits,
          stopBits: rtuOptions.stopBits,
          parity: rtuOptions.parity
        })
      }
      if (this._reconnectTriggered) {
        this._emitMessage({
          message: `Reconnected over ${PROTOCOL_LABELS[protocol]}`,
          variant: 'success',
          error: null
        })
        // Resume polling
        clearTimeout(this._reconnectResumePollingTimeout)
        this._reconnectResumePollingTimeout = setTimeout(() => {
          if (this._reconnectWasPolling) this.startPolling()
          this._reconnectWasPolling = false
        }, 1000)
      } else {
        this._emitMessage({
          message: `Connected over ${PROTOCOL_LABELS[protocol]}`,
          variant: 'success',
          error: null
        })
      }

      if (this._reconnectResetTimeout) clearTimeout(this._reconnectResetTimeout)
      this._reconnectResetTimeout = setTimeout(() => {
        this._consecutiveReconnects = 0
      }, 10000)
      this._setConnected()
    } catch (error) {
      const port = protocol === 'ModbusRtu' ? com : undefined
      this._emitMessage({
        message: humanizeSerialError(error as Error, port),
        variant: 'error',
        error
      })
      this._setDisconnected()
    }

    this._reconnectTriggered = false
  }

  //
  //
  // Disconnect
  private _disconnectTimeout: NodeJS.Timeout | undefined
  public disconnect = async (): Promise<void> => {
    this._stopReadLate()
    this._shouldAutoReconnect = false
    // Set before closing: a serial port emits 'close' during close(), which is
    // sooner than the callback below, and the handler reads this flag to decide
    // whether the close was ours.
    this._deliberateDisconnect = true
    this._consecutiveReconnects = 0
    if (this._reconnectResetTimeout) clearTimeout(this._reconnectResetTimeout)
    if (this._reconnectTimeout) clearTimeout(this._reconnectTimeout)

    const wasConnecting = this._clientState.connectState === 'connecting'

    this._clientState.connectState = 'disconnecting'
    this._sendClientState()
    if (!this._client.isOpen) {
      if (!wasConnecting) {
        this._emitMessage({ message: 'Already disconnected', variant: 'warning', error: null })
      }
      this._client.destroy(() => {})
      this._setDisconnected()
      return
    }

    try {
      await new Promise<void>((resolve) => {
        this._disconnectTimeout = setTimeout(() => {
          this._client.destroy(() => {
            const message = 'Disconnect timeout, client destroyed'
            this._emitMessage({ message, variant: 'warning', error: null })
            resolve()
            this._client = new ModbusRTU()
          })
        }, 5000)

        this._client.close(() => {
          clearTimeout(this._disconnectTimeout)
          resolve()
        })
      })
      this._emitMessage({
        message: 'Disconnected from server',
        variant: 'default',
        error: null
      })
      this._setDisconnected()
    } catch (error) {
      this._emitMessage({ message: (error as Error).message, variant: 'error', error: error })

      // ? Don't know what to do here, I think when there's an error we are not connected anymore
      this._setDisconnected()
    }
  }

  public read = async (): Promise<void> => {
    if (this._clientState.polling) {
      this._emitMessage({ message: 'Already polling', variant: 'warning', error: null })
      return
    }

    this._stopReadLate()
    // modbus-serial has no port before the first connect; the read says so.
    if (this._clientState.connectState !== 'connected' || !this._client.isOpen) {
      await this._read()
      return
    }
    const late = new LateAnswers(this._client, this._appState.connectionConfig.protocol)
    this._readLate = late
    await this._read(late)
    // A read started meanwhile stopped this one's listener and holds its own.
    if (this._readLate !== late) return
    if (!late.waiting) {
      this._stopReadLate()
      return
    }
    this._readLateTimeout = setTimeout(this._stopReadLate, LATE_ANSWER_WAIT)
  }

  /**
   * Stops listening for a late answer to the last read. Anything that sends
   * another request of the same kind stops it first, so a late frame the
   * listener takes answers that read.
   */
  private _stopReadLate = (): void => {
    clearTimeout(this._readLateTimeout)
    this._readLate?.stop()
    this._readLate = undefined
  }

  /**
   * A read the unit answered `after` milliseconds after it was sent, past its
   * timeout. Over TCP the values are shown, where the grid still asks for the
   * same block; over RTU and RTU over TCP the frame carries no transaction id
   * to tie it to the read, so the message alone.
   */
  private _answeredLate = (read: SentRead, after: number, frame: Buffer): void => {
    const { type, address, length } = this._appState.registerConfig
    const exception = (frame.readUInt8(1) & 0x80) !== 0
    const shown =
      this._appState.connectionConfig.protocol === 'ModbusTcp' &&
      !exception &&
      type === read.type &&
      address === read.address &&
      length === read.length
    if (shown) {
      const buffer = frame.subarray(3, frame.length - 2)
      const rows =
        type === 'coils' || type === 'discrete_inputs'
          ? convertBitData({ data: bitsOf(buffer), buffer }, address, length, false)
          : convertRegisterData(
              { data: wordsOf(buffer), buffer },
              address,
              read.littleEndian,
              false
            )
      rows.forEach((row) => {
        row.groupIndex = 0
      })
      this._sendGroups([[address, length]])
      this._sendData(rows)
    }
    const advised = adviseTimeout(after)
    this._emitMessage({
      message:
        `Unit ${read.unitId} answered after ${after} ms, past the ${read.timeout / 1000} s timeout` +
        `${exception ? ', with an exception' : ''}. ` +
        (advised === undefined
          ? `No timeout is long enough: the longest is ${SCAN_TIMEOUT_MAX / 1000} s.`
          : `Set the timeout to ${Math.ceil(advised / 1000)} s.`) +
        `${shown ? ' The values it sent are shown.' : ''}`,
      variant: 'warning',
      error: null
    })
  }

  private _read = async (late?: LateAnswers): Promise<void> => {
    if (this._clientState.connectState !== 'connected' || !this._client.isOpen) {
      if (!this._clientState.polling) {
        this._emitMessage({
          message: 'Cannot read, not connected',
          variant: 'warning',
          error: null
        })
      }
      this._setDisconnected()
      return
    }

    // Set unit id before reading (in case of TCP)
    const { unitId } = this._appState.connectionConfig
    this._client.setID(unitId)
    this._client.setTimeout(this._appState.registerConfig.timeout)

    let errorMessage: string | undefined
    const data: RegisterData[] = []

    const { type, address, length } = this._appState.registerConfig

    const configGroups = this._appState.readConfiguration
      ? groupAddressInfos(this._appState.registerMapping?.[type])
      : []
    const groups = configGroups.length > 0 ? configGroups : ([[address, length]] as AddressGroup[])

    for (let gi = 0; gi < groups.length; gi++) {
      const [a, l] = groups[gi]
      const askedAt = Date.now()
      try {
        const rows = await this._tryRead(type, a, l)
        rows.forEach((r) => {
          r.groupIndex = gi
        })
        data.push(...rows)
      } catch (error) {
        const readError = error as Error
        errorMessage = readError.message
        // A read of several blocks asks the same unit and function code for
        // each, so a later block's answer would pass for an earlier one's.
        if (late && groups.length === 1 && isTimeout(error)) {
          const read: SentRead = {
            unitId,
            type,
            address: a,
            length: l,
            timeout: this._appState.registerConfig.timeout,
            littleEndian: this._appState.registerConfig.littleEndian
          }
          late.expect(unitId, type, askedAt, (after, frame) =>
            this._answeredLate(read, after, frame)
          )
        }

        if (this._appState.readConfiguration) {
          // Generate error placeholder rows for configured addresses in this failed group
          const mapping = this._appState.registerMapping?.[type]
          if (mapping) {
            for (const [addressKey, mapValue] of Object.entries(mapping)) {
              const address = Number(addressKey)
              if (
                address >= a &&
                address < a + l &&
                mapValue?.dataType &&
                mapValue.dataType !== 'none'
              ) {
                data.push({
                  id: address,
                  buffer: new Uint8Array(2),
                  hex: '0000',
                  words: undefined,
                  bit: false,
                  isScanned: false,
                  error: errorMessage,
                  groupIndex: gi
                })
              }
            }
          }
        } else {
          this._emitMessage({
            message: `${errorMessage} [addr:${a}, len:${l}, id:${this._appState.connectionConfig.unitId}]`,
            variant: 'error',
            error
          })
        }
      }
      this._logTransaction(errorMessage)
      if (this._clientState.connectState !== 'connected') break
    }

    if (data.length > 0) {
      // Send the groups so we can slice the utf8 string correctly.
      this._sendGroups(groups)
      this._sendData(data)
    }
  }

  //
  //
  //
  //
  // Log Transaction
  //
  // Everything here is read out of modbus-serial's internals, so it is worth
  // writing down what those actually guarantee.
  //
  // A transaction is created by the writeFCx methods and never removed again:
  // the library only ever assigns _transactions in its constructor. Clearing
  // it is ours to do, or a session grows one entry per request.
  //
  // request and responses are stashed only while debug mode is on, and only
  // by the write that reaches the port, so a transaction can carry neither.
  // The library checks for them before using them; this used to not, and a
  // scan that met one crashed the handler it ran in.
  //
  // The key is a transaction id on TCP and UDP, and nothing at all on a
  // serial port: RTU has no transaction ids, so every serial transaction is
  // filed under the string "undefined". It is a map key, not a number.
  private _logTransaction = (errorMessage: string | undefined): void => {
    const rawTransactions = Object.entries(this._client['_transactions']) as [
      string,
      RawTransaction
    ][]
    const lastTransaction = rawTransactions.at(-1)
    if (!lastTransaction) return

    // Clear the transactions so we don't log a transaction twice
    // For example when encountering an error we would log the same last transaction again
    this._client['_transactions'] = {}

    const [transactionIdKey, rawTransaction] = lastTransaction

    const transaction: Transaction = {
      id: `${transactionIdKey}__${v4()}`,
      timestamp: DateTime.now().toMillis(),
      unitId: rawTransaction.nextAddress,
      address: rawTransaction.nextDataAddress,
      code: rawTransaction.nextCode,
      responseLength: rawTransaction.nextLength,
      timeout: rawTransaction._timeoutFired,
      request: toHexString(rawTransaction.request),
      responses: (rawTransaction.responses ?? []).map(toHexString),
      errorMessage
    }

    this._sendTransaction(transaction)
  }

  //
  //
  //
  //
  // Polling
  public startPolling = (): void => {
    this._stopReadLate()
    clearTimeout(this._pollTimeout)
    this._clientState.polling = true
    this._sendClientState()
    this._poll()
  }

  public stopPolling = (): void => {
    clearTimeout(this._pollTimeout)
    this._clientState.polling = false
    this._sendClientState()
  }

  private _poll = async (): Promise<void> => {
    clearTimeout(this._pollTimeout)
    if (!this._clientState.polling) return
    await this._read()
    this._pollTimeout = setTimeout(this._poll, this._appState.registerConfig.pollRate)
  }

  //
  //
  // Reading
  private _tryRead: TryReadFn = async (type, address, length) => {
    let data: RegisterData[] = []

    switch (type) {
      case 'coils':
        data = await this._readCoils(address, length)
        break
      case 'discrete_inputs':
        data = await this._readDiscreteInputs(address, length)
        break
      case 'input_registers':
        data = await this._readInputRegisters(address, length)
        break
      case 'holding_registers':
        data = await this._readHoldingRegisters(address, length)
        break
    }

    return data
  }

  private _readCoils = async (address: number, length: number): Promise<RegisterData[]> => {
    const result = await this._client.readCoils(address, length)
    return convertBitData(
      result,
      address,
      this._appState.registerConfig.length,
      this._clientState.scanningRegisters
    )
  }

  private _readDiscreteInputs = async (
    address: number,
    length: number
  ): Promise<RegisterData[]> => {
    const result = await this._client.readDiscreteInputs(address, length)
    return convertBitData(
      result,
      address,
      this._appState.registerConfig.length,
      this._clientState.scanningRegisters
    )
  }

  private _readInputRegisters = async (
    address: number,
    length: number
  ): Promise<RegisterData[]> => {
    const result = await this._client.readInputRegisters(address, length)
    return convertRegisterData(
      result,
      address,
      this._appState.registerConfig.littleEndian,
      this._clientState.scanningRegisters
    )
  }

  private _readHoldingRegisters = async (
    address: number,
    length: number
  ): Promise<RegisterData[]> => {
    const result = await this._client.readHoldingRegisters(address, length)
    return convertRegisterData(
      result,
      address,
      this._appState.registerConfig.littleEndian,
      this._clientState.scanningRegisters
    )
  }

  //
  //
  //
  //
  // Write
  public write = async (writeParameters: WriteParameters): Promise<void> => {
    const { address, type, value, dataType, single } = writeParameters

    let errorMessage: string | undefined

    switch (type) {
      case 'coils':
        errorMessage = await this._writeCoil(address, value, single)
        break
      case 'holding_registers':
        errorMessage = await this._writeRegister(address, value, dataType, single)
        break
    }

    // Log the write transaction.
    this._logTransaction(errorMessage)

    // When specified, perform a read after writing the register.
    if (!this._clientState.polling) this.read()
  }

  private _writeCoil = async (
    address: number,
    value: boolean[],
    single: boolean
  ): Promise<string | undefined> => {
    const { unitId } = this._appState.connectionConfig

    try {
      if (single) {
        // Wrtie single coil
        await new Promise<WriteCoilResult>((resolve, reject) =>
          this._client.writeFC5(unitId, address, value[0], (err, data) => {
            if (err) {
              reject(err)
              return
            }
            resolve(data)
          })
        )
        return
      }
      // Write multiple coils
      await new Promise<WriteMultipleResult>((resolve, reject) =>
        this._client.writeFC15(unitId, address, value, (err, data) => {
          if (err) {
            reject(err)
            return
          }
          resolve(data)
        })
      )
    } catch (error) {
      this._emitMessage({ message: (error as Error).message, variant: 'error', error })
      return (error as Error).message
    }

    return undefined
  }

  private _writeRegister = async (
    address: number,
    value: number,
    dataType: BaseDataType,
    single: boolean
  ): Promise<string | undefined> => {
    const { littleEndian } = this._appState.registerConfig

    if (single && !['int16', 'uint16'].includes(dataType)) {
      this._emitMessage({
        message: 'Single register only supported fot 16 bit values',
        variant: 'warning',
        error: undefined
      })
      return
    }

    const { unitId } = this._appState.connectionConfig
    const registers = createRegisters(dataType, value, littleEndian)

    try {
      if (single) {
        // Write single register
        await new Promise<WriteRegisterResult>((resolve, reject) =>
          this._client.writeFC6(unitId, address, registers[0], (err, data) => {
            if (err) {
              reject(err)
              return
            }
            resolve(data)
          })
        )
        return
      }
      // Write multiple registers
      await new Promise<WriteMultipleResult>((resolve, reject) =>
        this._client.writeFC16(unitId, address, registers, (err, data) => {
          if (err) {
            reject(err)
            return
          }
          resolve(data)
        })
      )
    } catch (error) {
      this._emitMessage({ message: (error as Error).message, variant: 'error', error: error })
      return (error as Error).message
    }
    return undefined
  }

  //
  //
  //
  //
  // Scan Unit ID
  public scanUnitIds = async (params: ScanUnitIDParameters): Promise<void> => {
    if (this._clientState.polling) {
      this._emitMessage({
        message: 'Cannot scan while polling is enabled',
        variant: 'warning',
        error: undefined
      })
      return
    }

    this._stopReadLate()
    this._client.setTimeout(params.timeout)
    this._clientState.scanningUniId = true
    this._sendClientState()

    const { range } = params

    // The wait for late answers takes as many steps of the progress as a
    // request at this timeout would, each as long.
    const lateSteps = Math.ceil(LATE_ANSWER_WAIT / params.timeout)
    this._totalScans = (range[1] - range[0] + 1) * params.registerTypes.length + lateSteps
    this._scansDone = 0

    const scan: UnitIdScan = {
      lateAnswers: new LateAnswers(this._client, this._appState.connectionConfig.protocol),
      results: [],
      requests: 0,
      timeouts: 0
    }
    for (let id = range[0]; id <= range[1]; id++) {
      const result = await this._scanUnitIds({ id, ...params, scan })
      if (result) scan.results.push(result)
    }
    for (
      let step = 0;
      step < lateSteps && scan.lateAnswers.waiting && this._clientState.scanningUniId;
      step++
    ) {
      await new Promise((resolve) => setTimeout(resolve, LATE_ANSWER_WAIT / lateSteps))
      await this._sendScanProgress()
    }
    scan.lateAnswers.stop()

    if (this._clientState.scanningUniId) {
      // Every unit answered in time, or the last late answer came in.
      this._windows.send('scan_progress', 100)
      // An empty bus and a timeout shorter than every unit's answer read the
      // same, and through a gateway its own timeout drops a late answer before
      // it reaches this one.
      if (
        scan.requests > 0 &&
        scan.timeouts === scan.requests &&
        scan.results.every(heardNothing)
      ) {
        this._emitMessage({
          message: `No unit answered within ${params.timeout} ms. If a device is there, raise the timeout; through a gateway, check the gateway's own timeout too.`,
          variant: 'warning',
          error: undefined
        })
      }
    }

    this._clientState.scanningUniId = false
    this._sendClientState()
  }

  public stopScanningUnitIds = (): void => {
    // Set scanning unit id to false so the scanning is stopped
    // after the last asynchonous operation has completed.
    this._clientState.scanningUniId = false
  }

  /**
   * Asks the unit in `result` for `registerType` through `read` and writes the
   * answer into `result`. A request that times out is left to the scan's
   * `lateAnswers`; where the unit answers it after all and its result was
   * already sent, the result goes again.
   */
  private _askUnit = async (
    result: ScanUnitIDResult,
    registerType: RegisterType,
    read: () => Promise<unknown>,
    scan: UnitIdScan
  ): Promise<void> => {
    const askedAt = Date.now()
    scan.requests++
    try {
      await read()
      result.registerTypes.push(registerType)
    } catch (error) {
      result.errorMessage[registerType] = (error as Error).message
      if (isModbusException(error)) result.refusedRegisterTypes.push(registerType)
      if (isTimeout(error)) {
        scan.timeouts++
        scan.lateAnswers.expect(result.id, registerType, askedAt, (after) => {
          result.lateRegisterTypes.push(registerType)
          const advised = adviseTimeout(after)
          result.errorMessage[registerType] =
            advised === undefined
              ? `Answered after ${after} ms, later than the longest timeout, ${SCAN_TIMEOUT_MAX} ms`
              : `Answered after ${after} ms, set the timeout to ${advised} ms`
          // A unit still being asked sends its result when it is done.
          if (scan.results.includes(result)) this._sendUnitIdResult(result)
        })
      }
    }
    await this._sendScanProgress()
  }

  private _scanUnitIds: ScanUnitIdFn = async ({ address, id, length, registerTypes, scan }) => {
    this._client.setID(id)

    const result: ScanUnitIDResult = {
      id,
      registerTypes: [],
      refusedRegisterTypes: [],
      lateRegisterTypes: [],
      requestedRegisterTypes: registerTypes,
      errorMessage: {
        coils: '',
        discrete_inputs: '',
        input_registers: '',
        holding_registers: ''
      }
    }

    if (!this._clientState.scanningUniId) {
      this._sendClientState()
      return
    }

    if (registerTypes.includes('coils')) {
      // Coils
      await this._askUnit(result, 'coils', () => this._client.readCoils(address, length), scan)
    }

    if (!this._clientState.scanningUniId) {
      this._sendClientState()
      return
    }

    // Discrete Inputs
    if (registerTypes.includes('discrete_inputs')) {
      await this._askUnit(
        result,
        'discrete_inputs',
        () => this._client.readDiscreteInputs(address, length),
        scan
      )
    }
    if (!this._clientState.scanningUniId) {
      this._sendClientState()
      return
    }

    // Input Registers
    if (registerTypes.includes('holding_registers')) {
      await this._askUnit(
        result,
        'holding_registers',
        () => this._client.readHoldingRegisters(address, length),
        scan
      )
    }

    if (!this._clientState.scanningUniId) {
      this._sendClientState()
      return
    }

    // Holding Registers
    if (registerTypes.includes('input_registers')) {
      await this._askUnit(
        result,
        'input_registers',
        () => this._client.readInputRegisters(address, length),
        scan
      )
    }

    if (!this._clientState.scanningUniId) {
      this._sendClientState()
      return
    }

    await new Promise((resolve) => setTimeout(resolve, 10))
    this._sendUnitIdResult(result)
    return result
  }

  //
  //
  //
  //
  // Scan Registers
  public scanRegisters = async (params: ScanRegistersParameters): Promise<void> => {
    this._stopReadLate()
    if (this._clientState.polling) {
      this._emitMessage({
        message: 'Cannot scan while polling is enabled',
        variant: 'warning',
        error: undefined
      })
      return
    }

    const { unitId } = this._appState.connectionConfig
    this._client.setID(unitId)
    this._client.setTimeout(params.timeout)

    this._totalScans = Math.ceil(
      (params.addressRange[1] - params.addressRange[0] + 1) / params.length
    )
    this._scansDone = 0

    this._clientState.scanningRegisters = true
    this._sendClientState()

    const { addressRange, length } = params
    for (let address = addressRange[0]; address <= addressRange[1]; address += length) {
      await this._scanRegister(address, length)
      await this._sendScanProgress()
      if (!this._clientState.scanningRegisters) break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }

    this._clientState.scanningRegisters = false
    this._sendClientState()
  }

  private _scanRegister = async (address: number, length: number): Promise<void> => {
    const type = this._appState.registerConfig.type
    if (address + length > 65536) length = 65536 - address

    let data: RegisterData[] | undefined
    let errorMessage: string | undefined

    try {
      data = await this._tryRead(type, address, length)
    } catch (error) {
      const readError = error as Error
      errorMessage = readError.message
      this._emitMessage({ message: errorMessage, variant: 'error', error })
    }

    this._logTransaction(errorMessage)

    if (!data) return
    data = data.filter((d) =>
      ['coils', 'discrete_inputs'].includes(type) ? d.bit : d.hex !== '0000'
    )
    this._sendData(data)
  }

  public stopScanningRegisters = (): void => {
    // Set scanning registers to false so the scanning is stopped
    // after the last asynchonous operation has completed.
    this._clientState.scanningRegisters = false
  }

  // Serial port discovery
  public listSerialPorts = async (): Promise<{ path: string; manufacturer?: string }[]> => {
    try {
      const ports = await ModbusRTU.getPorts()
      return ports.map((p) => ({
        path: p.path,
        manufacturer: p.manufacturer ?? undefined
      }))
    } catch (error) {
      const message = humanizeSerialError(error as Error)
      this._emitMessage({ message, variant: 'error', error })
      return []
    }
  }

  public validateSerialPort = async (
    portPath: string
  ): Promise<{ valid: boolean; message: string }> => {
    try {
      const ports = await ModbusRTU.getPorts()
      const found = ports.some((p) => p.path.toLowerCase() === portPath.toLowerCase())
      return {
        valid: found,
        message: found
          ? `Port "${portPath}" is available`
          : `Port "${portPath}" was not found in available ports`
      }
    } catch (error) {
      const message = humanizeSerialError(error as Error, portPath)
      this._emitMessage({ message, variant: 'error', error })
      return { valid: false, message }
    }
  }

  get state(): ClientState {
    return this._clientState
  }
}
