import './frontend/locales/i18n'

import { createRoot } from 'react-dom/client'

import App from './App'
import { webCryptoSkillCrypto } from './backend/shared/skills/skill-archive'
import { httpSkillSource, loadPublishedSkills, SKILL_PACKAGE_ID } from './backend/shared/skills/skill-catalog'
import { TRUSTED_SKILL_KEYS } from './backend/shared/skills/trusted-skill-keys'
import { emitSfcPouSt } from './backend/shared/transpilers/st-transpiler/sfc-pou-st'
import { appStore, editorPorts } from './composition-root'
import { APP_VERSION } from './frontend/data/constants/app-version'
import { registerAgentConsentDialog } from './frontend/services/agent-consent-dialog'
import { installSkillBundle } from './frontend/services/ai-shell/skills'
import { installMonacoCancellationGuard } from './frontend/utils/monaco-cancellation'
import { catalogBaseUrl } from './middleware/adapters/editor/package-adapter'
import { setShellEsiPort } from './middleware/shared/ports/esi-port-registry'
import { setHmiChecker } from './middleware/shared/ports/hmi-checker'
import { setProgramChecker } from './middleware/shared/ports/program-checker'
import { setSfcStEmitter } from './middleware/shared/ports/sfc-st-emitter'
import { setUnitTestRunner } from './middleware/shared/ports/unit-test-runner'

installMonacoCancellationGuard()

/**
 * Connects the agent shell's commands to this platform: unit tests (`openplc test`), SFC to ST (`openplc pou st`),
 * the program check (`openplc build --check`), the ESI repository, the HMI check and the debug consent dialog.
 */
function registerAgentShellPorts(): void {
  setUnitTestRunner(editorPorts.compiler.runUnitTests?.bind(editorPorts.compiler) ?? null)
  setSfcStEmitter(emitSfcPouSt)
  setProgramChecker(editorPorts.compiler.checkProgram?.bind(editorPorts.compiler) ?? null)
  setShellEsiPort(editorPorts.esi ?? null)
  const hmiPreview = editorPorts.hmiPreview
  setHmiChecker(
    hmiPreview ? { build: (request) => hmiPreview.build(request), stlibSource: editorPorts.stlibSource } : null,
  )
  registerAgentConsentDialog(appStore)
}

/** Replaces the agent's bundled skills with the newest signed release this editor supports, when one loads. */
function loadAgentSkills(): void {
  void loadPublishedSkills({
    packageId: SKILL_PACKAGE_ID,
    editorVersion: APP_VERSION,
    source: httpSkillSource(catalogBaseUrl()),
    trustedKeys: TRUSTED_SKILL_KEYS,
    crypto: webCryptoSkillCrypto,
  }).then((result) => {
    if (result.ok) installSkillBundle(result.skills)
    else console.info(`[skills] keeping the installed skills: ${result.reason}`)
  })
}

registerAgentShellPorts()
loadAgentSkills()

const container = document.getElementById('root') as HTMLElement
const root = createRoot(container)
root.render(<App />)

postMessage({ payload: 'removeLoading' }, '*')
