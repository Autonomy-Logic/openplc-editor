import './frontend/locales/i18n'

import { createRoot } from 'react-dom/client'

import App from './App'
import { webCryptoSkillCrypto } from './backend/shared/skills/skill-archive'
import { httpSkillSource, loadPublishedSkills, SKILL_PACKAGE_ID } from './backend/shared/skills/skill-catalog'
import { TRUSTED_SKILL_KEYS } from './backend/shared/skills/trusted-skill-keys'
import { appStore, editorPorts } from './composition-root'
import { APP_VERSION } from './frontend/data/constants/app-version'
import { registerAgentConsentDialog } from './frontend/services/agent-consent-dialog'
import { installSkillBundle } from './frontend/services/ai-shell/skills'
import { CreateEditorObjectFromTab } from './frontend/store/slices/tabs/utils'
import { installMonacoCancellationGuard } from './frontend/utils/monaco-cancellation'
import { catalogBaseUrl } from './middleware/adapters/editor/package-adapter'
import { setShellEsiPort } from './middleware/shared/ports/esi-port-registry'
import { setHmiChecker } from './middleware/shared/ports/hmi-checker'
import { setProgramChecker } from './middleware/shared/ports/program-checker'
import { setUnitTestRunner } from './middleware/shared/ports/unit-test-runner'

installMonacoCancellationGuard()

// How the agent's `openplc test` builds and runs unit tests: the compiler port's runner, on the wasm toolchain.
setUnitTestRunner(editorPorts.compiler.runUnitTests?.bind(editorPorts.compiler) ?? null)

// How the agent's `openplc build --check` compiles the project, with no device.
setProgramChecker(editorPorts.compiler.checkProgram?.bind(editorPorts.compiler) ?? null)

// How the agent's `openplc ethercat` reads the ESI repository.
setShellEsiPort(editorPorts.esi ?? null)

// How the agent's `openplc hmi check` builds the HMI: the preview build, with no session started.
const hmiPreview = editorPorts.hmiPreview
setHmiChecker(
  hmiPreview ? { build: (request) => hmiPreview.build(request), stlibSource: editorPorts.stlibSource } : null,
)

// How the agent's `openplc debug` asks the user before it acts on a real device: the editor's message dialog.
registerAgentConsentDialog(appStore)

// The agent's skills: the newest published release this editor supports replaces the ones it started with.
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

// Development only: connects the AI panel to a local agent harness relay, which runs the agent outside the app.
// The test of NODE_ENV stays alone in its `if`: a production build then drops the block, the import included.
if (process.env.NODE_ENV !== 'production') {
  const agentHarnessUrl = process.env.OPENPLC_AGENT_HARNESS_URL
  if (agentHarnessUrl) {
    void import('./dev/agent-harness').then((module) => module.startAgentHarness(agentHarnessUrl))
  }
}

// End-to-end builds only: drives the agent's shell from a test until the chat panel does.
if (process.env.OPENPLC_E2E_DEBUG_SEAM === '1') {
  void import('./frontend/services/ai-shell/session').then(({ agentShellSession, openAgentReview }) => {
    Object.assign(window, {
      openplcAgentShell: {
        run: (command: string) => agentShellSession(appStore).run(command),
        review: () => openAgentReview(appStore),
        // The changes list lives in the chat panel, which stays closed until the assistant is set up.
        showChat: () => {
          const actions = appStore.getState().aiActions
          actions.setAIEnabled(true)
          actions.setAIConsented(true)
          actions.setChatOpen(true)
        },
        // Opens the source-control diff tab on `filePath`, with `head` standing in for its committed content.
        showDiff: (filePath: string, head: string) => {
          const state = appStore.getState()
          state.versionControlActions.mergeHeadContent({ [filePath]: head })
          const tab = { name: `Diff: ${filePath}`, elementType: { type: 'diff-viewer' as const, filePath } }
          state.tabsActions.updateTabs(tab)
          const model = state.editorActions.getEditorFromEditors(tab.name) ?? CreateEditorObjectFromTab(tab)
          state.editorActions.addModel(model)
          state.editorActions.setEditor(model)
        },
      },
    })
  })
}

const container = document.getElementById('root') as HTMLElement
const root = createRoot(container)
root.render(<App />)

postMessage({ payload: 'removeLoading' }, '*')
