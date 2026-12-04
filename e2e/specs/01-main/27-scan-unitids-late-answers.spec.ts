import { createServer, type Server, type Socket } from 'net'
import { test, expect } from '../../fixtures/electron-app'
import {
  navigateToClient,
  disconnectClient,
  clearData,
  expectCell,
  selectRegisterType
} from '../../fixtures/helpers'

/**
 * A unit that answers after the timeout is on the bus, and Modbux says so.
 * The scan marks it LATE with how late and the timeout to set, and a scan
 * where no unit answered at all says to raise the timeout. A read says what
 * timeout to set, and over TCP shows the values the unit sent.
 *
 * Modbux's own server answers every request in time, so two servers here
 * answer unit 5 alone, 6 s after it was asked, the way a panel did on site on
 * 3 Dec 2026: one over Modbus TCP, one passing RTU frames over a socket the
 * way a gateway in transparent mode does. They cover the two places Modbux
 * listens, the frames modbus-serial took apart and the bytes under them. The
 * scans run at 500 ms, the reads at the default 5 s.
 */
const LATE_UNIT = 5
const LATE_BY = 6000
const TCP_PORT = 15031
const RTU_OVER_TCP_PORT = 15032
const SNACKBARS = '.notistack-SnackbarContainer'

const crc16 = (bytes: Uint8Array): number => {
  let crc = 0xffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1
  }
  return crc
}

/** Answers a Modbus TCP read of holding registers from `LATE_UNIT` alone, `LATE_BY` late. */
const tcpServer = (): Server =>
  createServer((socket) => {
    socket.on('data', (request) => {
      // MBAP: transaction id, protocol, length, then unit id and function code.
      if (request.readUInt8(6) !== LATE_UNIT) return
      const answer = Buffer.from([0, 0, 0, 0, 0, 5, LATE_UNIT, 3, 2, 0x12, 0x34])
      answer.writeUInt16BE(request.readUInt16BE(0), 0)
      setTimeout(() => socket.write(answer), LATE_BY)
    })
    socket.on('error', () => undefined)
  })

/** The same over RTU frames with their CRC, as a transparent gateway passes them. */
const rtuOverTcpServer = (): Server =>
  createServer((socket) => {
    socket.on('data', (request) => {
      if (request.readUInt8(0) !== LATE_UNIT) return
      const body = Buffer.from([LATE_UNIT, 3, 2, 0x12, 0x34])
      const crc = Buffer.alloc(2)
      crc.writeUInt16LE(crc16(body))
      setTimeout(() => socket.write(Buffer.concat([body, crc])), LATE_BY)
    })
    socket.on('error', () => undefined)
  })

/** The client's connections, which keep a server's close waiting until they end. */
const sockets = new Set<Socket>()
const tracked = (server: Server): Server =>
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })

const listen = (server: Server, port: number): Promise<void> =>
  new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))

test.describe.serial('Scan Unit IDs — a unit answering after the timeout', () => {
  const servers: Server[] = []

  test.beforeAll(async () => {
    const tcp = tracked(tcpServer())
    const rtuOverTcp = tracked(rtuOverTcpServer())
    servers.push(tcp, rtuOverTcp)
    await listen(tcp, TCP_PORT)
    await listen(rtuOverTcp, RTU_OVER_TCP_PORT)
  })

  test.afterAll(async () => {
    for (const socket of sockets) socket.destroy()
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
  })

  const connect = async (page: import('@playwright/test').Page, port: number): Promise<void> => {
    await page.getByTestId('tcp-host-input').locator('input').fill('127.0.0.1')
    await page.getByTestId('tcp-port-input').locator('input').fill(String(port))
    await page.getByTestId('client-unitid-input').locator('input').fill(String(LATE_UNIT))
    await page.getByTestId('connect-btn').click()
    await expect(page.getByTestId('connect-btn')).toContainText('Disconnect', { timeout: 10_000 })
  }

  /** Scans `count` unit ids from `start` at 500 ms and waits for the scan to end. */
  const scan = async (
    page: import('@playwright/test').Page,
    start: number,
    count: number
  ): Promise<void> => {
    await page.getByTestId('menu-btn').click()
    await page.getByTestId('scan-unitids-btn').click()
    await page.getByTestId('scan-start-unitid-input').locator('input').fill(String(start))
    await page.getByTestId('scan-unitid-count-input').locator('input').fill(String(count))
    await page.getByTestId('scan-unitid-address-input').locator('input').fill('0')
    await page.getByTestId('scan-unitid-length-input').locator('input').fill('1')
    await page.getByTestId('scan-unitid-timeout-input').locator('input').fill('500')
    // Holding registers alone: the dialog keeps what an earlier spec picked.
    for (const type of ['coils', 'discrete-inputs', 'input-registers', 'holding-registers']) {
      const button = page.getByTestId(`scan-unitid-type-${type}`)
      const selected = /Mui-selected/.test((await button.getAttribute('class')) ?? '')
      if (selected !== (type === 'holding-registers')) await button.click()
    }
    await expect(page.getByTestId('scan-unitid-type-holding-registers')).toHaveClass(/Mui-selected/)
    await expect(page.getByTestId('scan-unitid-type-coils')).not.toHaveClass(/Mui-selected/)
    await page.getByTestId('scan-unitid-start-stop-btn').click()
    await expect(page.getByTestId('scan-unitid-start-stop-btn')).toContainText('Stop Scanning')
    await expect(page.getByTestId('scan-unitid-start-stop-btn')).toContainText('Start Scanning', {
      timeout: 30_000
    })
  }

  const closeDialog = async (page: import('@playwright/test').Page): Promise<void> => {
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('scan-start-unitid-input')).not.toBeVisible()
    await page.keyboard.press('Escape')
  }

  const expectLateRow = async (page: import('@playwright/test').Page): Promise<void> => {
    const modal = page.locator('.MuiModal-root')
    // One row per unit id: the late answer replaced unit 5's row rather than
    // adding a second.
    await expect(modal.locator('.MuiDataGrid-row')).toHaveCount(8)
    const late = modal.locator(`.MuiDataGrid-row[data-id="${LATE_UNIT}"]`)
    await expect(late.locator('.scan-late')).toContainText('LATE')
    await expect(late).toContainText(
      /FC3:\s*Answered after 60\d\d ms, set the timeout to 9[01]00 ms/
    )
    await expect(modal.locator('.scan-silent')).toHaveCount(7)
    await expect(page.getByText('No unit answered')).toHaveCount(0)
  }

  test('connect over Modbus TCP', async ({ mainPage }) => {
    await navigateToClient(mainPage)
    await mainPage.getByTestId('protocol-tcp-btn').click()
    await selectRegisterType(mainPage, 'Holding Registers')
    await mainPage.getByTestId('menu-btn').click()
    await mainPage.getByTestId('rtu-over-tcp-checkbox').locator('input').uncheck()
    await mainPage.getByTestId('advanced-mode-checkbox').locator('input').check()
    await mainPage.keyboard.press('Escape')
    await connect(mainPage, TCP_PORT)
  })

  test('over Modbus TCP, the unit that answers late is LATE, and the others NO REPLY', async ({
    mainPage
  }) => {
    await scan(mainPage, 1, 8)
    await expectLateRow(mainPage)
    await closeDialog(mainPage)
  })

  /** Reads holding register 0 of `LATE_UNIT` and waits for its late answer. */
  const readLate = async (page: import('@playwright/test').Page): Promise<void> => {
    // The read timeout at 5 s, under the 6 s the unit takes.
    await page.getByTestId('time-settings-btn').click()
    const timeout = page.getByRole('slider', { name: 'Timeout' })
    await timeout.focus()
    await timeout.press('Home')
    for (let second = 1; second < 5; second++) await timeout.press('ArrowRight')
    await expect(timeout).toHaveAttribute('aria-valuenow', '5')
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('time-settings-popover')).not.toBeVisible()
    // readRegisters waits for a row the timeout never gives. Clear is
    // disabled on an empty grid.
    if (await page.getByTestId('clear-data-btn').isEnabled()) await clearData(page)
    await page.getByTestId('reg-address-input').locator('input').fill('0')
    await page.getByTestId('reg-length-input').locator('input').fill('1')
    await page.getByTestId('read-btn').click()
    await expect(page.locator(SNACKBARS)).toContainText(
      /Unit 5 answered after 60\d\d ms, past the 5 s timeout\. Set the timeout to (9|10) s\./,
      { timeout: 15_000 }
    )
  }

  test('over Modbus TCP, a read answered late shows its values and the timeout to set', async ({
    mainPage
  }) => {
    await readLate(mainPage)
    await expect(mainPage.locator(SNACKBARS)).toContainText('The values it sent are shown.')
    await expectCell(mainPage, 0, 'hex', '1234')
  })

  test('where no unit answers at all, the scan says to raise the timeout', async ({ mainPage }) => {
    await scan(mainPage, 1, 4)
    await expect(mainPage.locator(SNACKBARS)).toContainText(
      'No unit answered within 500 ms. If a device is there, raise the timeout'
    )
    await closeDialog(mainPage)
    await disconnectClient(mainPage)
  })

  test('over RTU over TCP, the unit that answers late is LATE too', async ({ mainPage }) => {
    await mainPage.getByTestId('menu-btn').click()
    await mainPage.getByTestId('rtu-over-tcp-checkbox').locator('input').check()
    await mainPage.keyboard.press('Escape')
    await connect(mainPage, RTU_OVER_TCP_PORT)
    await scan(mainPage, 1, 8)
    await expectLateRow(mainPage)
    await closeDialog(mainPage)
  })

  test('over RTU over TCP, a read answered late says the timeout to set, and shows no values', async ({
    mainPage
  }) => {
    await readLate(mainPage)
    await expect(mainPage.locator('.MuiDataGrid-row[data-id="0"]')).toHaveCount(0)
  })

  test('disconnect, and back to plain TCP', async ({ mainPage }) => {
    await disconnectClient(mainPage)
    await mainPage.getByTestId('menu-btn').click()
    await mainPage.getByTestId('rtu-over-tcp-checkbox').locator('input').uncheck()
    await mainPage.keyboard.press('Escape')
    await expect(mainPage.getByTestId('protocol-tcp-btn')).toHaveClass(/Mui-selected/)
  })
})
