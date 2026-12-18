/** @jest-environment node */
import { libraryPouRequirements, plcUnusablePous } from '@root/middleware/shared/utils/library/pou-requirements'
import { plcProvidedHeaders } from '@root/middleware/shared/utils/library/provided-headers'
import { type BoardInfoLike, resolveTargetCapabilities } from '@root/middleware/shared/utils/target-capabilities'
import {
  ESP32_WROOM,
  stockBoard,
} from '@root/middleware/shared/utils/target-capabilities/__tests__/fixtures/stock-boards'

import { getHalsFile } from '../../../firmware/hals-loader'
import type { HalsFileContent } from '../../../hardware/board-info-resolver'
import { bundledBuildLibraries } from '../../../library/__tests__/fixtures/bundled-libraries'

const hals = getHalsFile<HalsFileContent>()

const BLOCKS = ['MQTT_CLIENT', 'MQTT_PUBLISH', 'MQTT_SUBSCRIBE', 'MQTT_UNSUBSCRIBE']

describe('the bundled MQTT library', () => {
  it.each<[string, string, BoardInfoLike]>([
    ['none', 'the stock Arduino Uno', stockBoard('arduino:avr:uno')],
    ['none', 'the stock Arduino Due, which lists no network interface', stockBoard('autonomylogic:sam:arduino_due_x')],
    ['none', 'the stock Arduino MKR WiFi', stockBoard('arduino:samd:mkrwifi1010', ['Wi-Fi'])],
    ['none', 'the stock Siemens LOGO! 8', stockBoard('autonomylogic:tm4c:logo8', ['Ethernet'])],
    ['none', 'the stock Arduino Uno R4 WiFi', stockBoard('arduino:renesas_uno:unor4wifi', ['Wi-Fi'])],
    ['none', 'the stock ESP32-WROOM', ESP32_WROOM],
    ['none', 'OpenPLC Runtime v4', hals['OpenPLC Runtime v4']],
    ['all', 'OpenPLC Runtime v3', hals['OpenPLC Runtime v3']],
  ])('hides %s of the four MQTT blocks from %s', (hidden, _target, board) => {
    const requirements = libraryPouRequirements(bundledBuildLibraries())
    const names = requirements.map((library) => library.name)
    const headers = plcProvidedHeaders(resolveTargetCapabilities(board))

    expect([...(plcUnusablePous(requirements, names, headers).get('MQTT')?.keys() ?? [])].sort()).toEqual(
      hidden === 'all' ? BLOCKS : [],
    )
  })
})
