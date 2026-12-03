import type { BoardInfo } from '../../../ports/types'
import { resolveTargetCapabilities } from '../../target-capabilities'
import { firstBoardRtuPort, type ModbusMasterProfile, resolveModbusMasterProfile } from '..'

const baremetal = (serialPorts: string[]): BoardInfo => ({
  compiler: 'arduino-cli',
  core: 'arduino:avr',
  preview: '',
  specs: {},
  serialPorts,
  defaultSerial: 'Serial',
  capabilities: { modbusTcpMaster: true },
})

const profileOf = (board: BoardInfo): ModbusMasterProfile =>
  resolveModbusMasterProfile(board, resolveTargetCapabilities(board))

/** Arduino Mega: the debugger on `Serial`, spare UARTs `Serial1` to `Serial3`. */
const MEGA = baremetal(['Serial', 'Serial1', 'Serial2', 'Serial3'])

/** A board whose only spare UART is `Serial1`. */
const ONE_SPARE_UART = baremetal(['Serial', 'Serial1'])

describe("firstBoardRtuPort: the default RTU port skips the Modbus RTU server's UART (C7)", () => {
  it.each<[string, BoardInfo, string]>([
    ["the server's UART is the first spare one", MEGA, 'Serial2'],
    ["the server's UART is the only spare one", ONE_SPARE_UART, 'Serial1'],
  ])('%s', (_case, board, expected) => {
    expect(firstBoardRtuPort(profileOf(board), 'Serial1')).toBe(expected)
  })
})
