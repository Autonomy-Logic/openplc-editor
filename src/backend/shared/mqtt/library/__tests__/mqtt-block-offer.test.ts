/** @jest-environment node */
import { PLC_PROVIDED_HEADERS } from '@root/middleware/shared/utils/hmi/widget-libraries'
import { plcProvidedHeaders } from '@root/middleware/shared/utils/library/provided-headers'
import { libraryPouRequirements, plcUnusablePous } from '@root/middleware/shared/utils/library/pou-requirements'
import { MQTT_API_VERSION } from '@root/middleware/shared/utils/mqtt/api-version'
import { resolveTargetCapabilities } from '@root/middleware/shared/utils/target-capabilities'

import hals from '../../../firmware/hals.json'
import { bundledBuildLibraries } from '../../../library/__tests__/fixtures/bundled-libraries'

const BLOCKS = ['MQTT_CLIENT', 'MQTT_PUBLISH', 'MQTT_SUBSCRIBE', 'MQTT_UNSUBSCRIBE']

describe('the bundled MQTT library', () => {
  it('offers its blocks to a target providing openplc_mqtt.h, and hides them from a board without MQTT', () => {
    const requirements = libraryPouRequirements(bundledBuildLibraries())
    const names = requirements.map((library) => library.name)
    const uno = resolveTargetCapabilities({
      compiler: 'arduino-cli',
      vpp: true,
      capabilities: { pinMapping: true },
    })
    const runtimeV4 = resolveTargetCapabilities(
      hals['OpenPLC Runtime v4'] as Parameters<typeof resolveTargetCapabilities>[0],
    )
    const hidden = (headers: ReturnType<typeof plcProvidedHeaders>): string[] =>
      [...(plcUnusablePous(requirements, names, headers).get('MQTT')?.keys() ?? [])].sort()

    expect(plcProvidedHeaders(runtimeV4)).toEqual([
      ...PLC_PROVIDED_HEADERS,
      { name: 'openplc_mqtt.h', version: String(MQTT_API_VERSION) },
    ])
    expect(plcProvidedHeaders(uno)).toEqual([...PLC_PROVIDED_HEADERS])
    expect(hidden(plcProvidedHeaders(uno))).toEqual(BLOCKS)
    expect(hidden(plcProvidedHeaders(runtimeV4))).toEqual([])
  })
})
