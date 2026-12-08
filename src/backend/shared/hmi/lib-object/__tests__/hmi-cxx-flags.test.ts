import { SIMULATOR_CXX_FLAGS } from '../../../compile/steps/build-simulator-wasm-request'
import { HMI_CLIENT_CXX_FLAGS } from '../../artefact/compose-hmi-artefact'
import { HMI_PREVIEW_CXX_FLAGS, HMI_PREVIEW_PRELUDE_FLAGS } from '../../preview/build-hmi-preview'
import { HMI_LIBRARY_CXX_FLAGS } from '../library-unit'

describe('HMI C++ flags', () => {
  it('build every HMI unit without variable forcing, so the preview, its prelude and its library objects agree', () => {
    for (const flags of [HMI_LIBRARY_CXX_FLAGS, HMI_PREVIEW_CXX_FLAGS, HMI_PREVIEW_PRELUDE_FLAGS, HMI_CLIENT_CXX_FLAGS])
      expect(flags).toContain('-DSTRUCPP_NO_FORCING')
  })

  it('keep variable forcing in the OpenPLC Simulator, whose debugger forces variables', () => {
    expect(SIMULATOR_CXX_FLAGS).not.toContain('-DSTRUCPP_NO_FORCING')
  })
})
