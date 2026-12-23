import {
  agentHistoryStoreContract,
  createMemoryAgentHistoryCloud,
  createMemoryAgentHistoryFiles,
  sampleConversation,
} from '../../../../backend/shared/ai-agent/agent-history/testing'
import { type AgentHistoryScope, UNLIMITED_AGENT_HISTORY } from '../../../shared/ports/agent-history'
import { createEditorAgentHistoryAdapter } from '../agent-history-adapter'

type Outcome<T> = { ok: true; value: T } | { ok: false; error: string }

const ok = <T>(value: T): Promise<Outcome<T>> => Promise.resolve({ ok: true, value })

const EDGE_ID = 'proj_42'

/** The main process's agent history channels over in-memory files, with a record of each call. */
function historyBridge(locations: ReadonlySet<string> = new Set()) {
  const files = createMemoryAgentHistoryFiles()
  const calls: string[] = []
  const bridge = {
    agentHistoryRead: (path: string) => {
      calls.push(`read ${path}`)
      return files.read(path).then(ok)
    },
    agentHistoryWrite: (path: string, data: Uint8Array) => {
      calls.push(`write ${path}`)
      return files.write(path, data).then(ok)
    },
    agentHistoryRemove: (path: string) => {
      calls.push(`remove ${path}`)
      return files.remove(path).then(ok)
    },
    agentHistoryRemoveTree: (path: string) => {
      calls.push(`remove-tree ${path}`)
      return files.removeTree(path).then(ok)
    },
    agentHistoryList: (path: string) => {
      calls.push(`list ${path}`)
      return files.list(path).then(ok)
    },
    agentHistoryLocationExists: (location: string) => {
      calls.push(`location-exists ${location}`)
      return ok(locations.has(location))
    },
  }
  return { bridge, files, calls }
}

function useBridge(bridge: object): void {
  Object.defineProperty(window, 'bridge', { value: bridge, configurable: true, writable: true })
}

const scope = (projectPath: string): AgentHistoryScope => ({
  userId: 'user_1',
  projectPath,
  projectName: 'Plant',
  limits: UNLIMITED_AGENT_HISTORY,
})

describe('the desktop agent history', () => {
  describe('meets the store contract through the main process channels', () => {
    for (const contract of agentHistoryStoreContract) {
      it(contract.name, async () => {
        useBridge(historyBridge().bridge)
        const port = createEditorAgentHistoryAdapter(undefined)
        await contract.run({
          open: (project) => port.open(scope(`/work/${project}`)),
          put: (store, _project, conversation) => store.save(conversation),
          keepsTranscripts: true,
        })
      })
    }
  })

  it('reads, writes, lists and removes through every channel', async () => {
    const { bridge, calls } = historyBridge()
    useBridge(bridge)
    const store = createEditorAgentHistoryAdapter(undefined).open(scope('/work/plant'))
    await store.save(sampleConversation('c1', 1000), { sessionId: 's1', data: 'AAAA' })
    await store.list()
    await store.transcript('c1')
    await store.remove('c1')
    await store.clear()
    const channels = new Set(calls.map((call) => call.split(' ')[0]))
    expect([...channels].sort()).toEqual(['list', 'read', 'remove', 'remove-tree', 'write'])
  })

  it('asks the main process whether the location of another project still exists', async () => {
    const { bridge, calls } = historyBridge(new Set(['/work/other']))
    useBridge(bridge)
    const port = createEditorAgentHistoryAdapter(undefined)
    await port.open(scope('/work/other')).save(sampleConversation('c1', 1000))
    await port.open(scope('/work/plant')).list()
    expect(calls).toContain('location-exists /work/other')
  })

  it('keeps an Edge project in Edge when a cloud is given', () => {
    useBridge(historyBridge().bridge)
    const port = createEditorAgentHistoryAdapter(createMemoryAgentHistoryCloud())
    expect(port.locate(EDGE_ID)).toEqual({ storage: 'cloud', projectId: EDGE_ID })
    expect(port.locate('/work/plant')).toEqual({ storage: 'client' })
  })

  it('keeps every project on this computer when there is no cloud', () => {
    useBridge(historyBridge().bridge)
    expect(createEditorAgentHistoryAdapter(undefined).locate(EDGE_ID)).toEqual({ storage: 'client' })
  })

  it('fails with the error the main process gave', async () => {
    const { bridge } = historyBridge()
    useBridge({ ...bridge, agentHistoryList: () => Promise.resolve({ ok: false, error: 'disk is full' }) })
    await expect(createEditorAgentHistoryAdapter(undefined).open(scope('/work/plant')).list()).rejects.toThrow(
      'disk is full',
    )
  })

  it('names the missing channel when this build of the editor lacks it', async () => {
    const { bridge } = historyBridge()
    useBridge({ ...bridge, agentHistoryList: undefined })
    await expect(createEditorAgentHistoryAdapter(undefined).open(scope('/work/plant')).list()).rejects.toThrow(
      'The agent history is unavailable in this build of the editor (agent-history:list is missing).',
    )
  })
})
