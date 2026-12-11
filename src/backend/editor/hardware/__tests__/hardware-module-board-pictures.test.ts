import type { PackageManifest } from '../../../../middleware/shared/ports/types'

jest.mock('electron', () => ({ app: { isPackaged: false, getPath: jest.fn(() => '/mock/path') } }))
jest.mock('serialport', () => ({ SerialPort: { list: jest.fn(() => Promise.resolve([])) } }))
jest.mock('../../services/logger-service', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))
jest.mock('../../../shared/firmware/hals-loader', () => ({
  readHalsFile: jest.fn(() =>
    Promise.resolve({
      'Both Pictures': {
        compiler: 'simulator',
        core: '',
        preview: 'simulator.png',
        previewDark: 'simulator-dark.png',
        specs: {},
      },
      'Light Only': { compiler: 'arduino-cli', core: 'arduino:avr', preview: 'uno.png', specs: {} },
    }),
  ),
}))

const listInstalled = jest.fn((): unknown[] => [])
const getInstalledPackageManifest = jest.fn((): PackageManifest | null => null)

jest.mock('../../package-manager', () => ({
  PackageManagerModule: jest.fn(() => ({ listInstalled, getInstalledPackageManifest })),
}))

import { HardwareModule } from '../hardware-module'

type ManifestDevice = PackageManifest['devices'][number]

const LIGHT_DEVICE: ManifestDevice = {
  id: 'light',
  name: 'Vendor Light',
  preview: 'assets/board.png',
  target: { type: 'runtime-v4' },
  hal: { type: 'runtime-v4', pluginEntry: 'hal/plugin/main.cpp' },
}

const DARK_DEVICE: ManifestDevice = {
  ...LIGHT_DEVICE,
  id: 'dark',
  name: 'Vendor Dark',
  previewDark: 'assets/board-dark.png',
}

const MANIFEST: PackageManifest = {
  formatVersion: '1.0',
  package: {
    id: 'com.acme.boards',
    name: 'Acme boards',
    version: '1.0.0',
    vendor: { name: 'Acme', logo: 'assets/logo.png' },
    description: '',
  },
  devices: [LIGHT_DEVICE, DARK_DEVICE],
}

describe('editor board catalogue: board pictures', () => {
  beforeEach(() => {
    jest.spyOn(HardwareModule, 'readJSONFile').mockResolvedValue([])
    listInstalled.mockReturnValue([
      { packageId: 'com.acme.boards', version: '1.0.0', installedAt: '', path: '/packages/acme', devices: [] },
    ])
    getInstalledPackageManifest.mockReturnValue(MANIFEST)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('carries the dark picture of a built-in board', async () => {
    const board = (await new HardwareModule().getAvailableBoards()).get('Both Pictures')

    expect(board?.preview).toBe('simulator.png')
    expect(board?.previewDark).toBe('simulator-dark.png')
  })

  it('leaves a built-in board without a dark picture as it was', async () => {
    const board = (await new HardwareModule().getAvailableBoards()).get('Light Only')

    expect(board?.preview).toBe('uno.png')
    expect(board && 'previewDark' in board).toBe(false)
  })

  it('carries the dark picture a vendor package device declares', async () => {
    const board = (await new HardwareModule().getAvailableBoards()).get('Vendor Dark')

    expect(board?.preview).toBe('assets/board.png')
    expect(board?.previewDark).toBe('assets/board-dark.png')
  })

  it('leaves a vendor package device without a dark picture as it was', async () => {
    const board = (await new HardwareModule().getAvailableBoards()).get('Vendor Light')

    expect(board?.preview).toBe('assets/board.png')
    expect(board && 'previewDark' in board).toBe(false)
  })
})
