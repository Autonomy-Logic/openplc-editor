import './frontend/locales/i18n'

import { createRoot } from 'react-dom/client'

import App from './App'
import { appStore, editorPorts } from './composition-root'
import { installMonacoCancellationGuard } from './frontend/utils/monaco-cancellation'
import { setUnitTestRunner } from './middleware/shared/ports/unit-test-runner'

installMonacoCancellationGuard()

// How the agent's `openplc test` builds and runs unit tests: the compiler port's runner, on the wasm toolchain.
setUnitTestRunner(editorPorts.compiler.runUnitTests?.bind(editorPorts.compiler) ?? null)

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
      },
    })
  })
}

const container = document.getElementById('root') as HTMLElement
const root = createRoot(container)
root.render(<App />)

postMessage({ payload: 'removeLoading' }, '*')
