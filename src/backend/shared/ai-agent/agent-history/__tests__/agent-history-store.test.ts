// @vitest-environment node
import {
  type AgentHistoryLimits,
  type AgentHistoryMechanisms,
  UNLIMITED_AGENT_HISTORY,
} from '../../../../../middleware/shared/ports/agent-history'
import { createAgentHistoryPort } from '../agent-history-port'
import { createClientAgentHistoryStore, normaliseLocation, projectHash } from '../client-history-store'
import { createCloudAgentHistoryStore } from '../cloud-history-store'
import {
  agentHistoryLimitsContract,
  agentHistoryStoreContract,
  createMemoryAgentHistoryCloud,
  createMemoryAgentHistoryFiles,
  SAMPLE_TRANSCRIPT,
  sampleConversation,
  transcriptOfSize,
} from '../testing'

const DAY = 24 * 60 * 60 * 1000

describe('the client agent history store (in memory)', () => {
  for (const contract of agentHistoryStoreContract) {
    it(contract.name, async () => {
      const files = createMemoryAgentHistoryFiles()
      await contract.run({
        open: (project) =>
          createClientAgentHistoryStore(
            { files, localProjectLocation: (path) => path },
            {
              userId: 'user_1',
              projectPath: `/work/${project}`,
              projectName: project,
              limits: UNLIMITED_AGENT_HISTORY,
            },
          ),
        put: (store, _project, conversation) => store.save(conversation),
        keepsTranscripts: true,
      })
    })
  }
})

describe('the cloud agent history store', () => {
  for (const contract of agentHistoryStoreContract) {
    it(contract.name, async () => {
      const cloud = createMemoryAgentHistoryCloud()
      await contract.run({
        open: (project) => createCloudAgentHistoryStore(cloud, project),
        put: (_store, project, conversation) => {
          cloud.seed(project, conversation)
          return Promise.resolve()
        },
        keepsTranscripts: false,
      })
    })
  }

  it('shows the commands an answer ran as its steps, as a live turn does', async () => {
    const cloud = createMemoryAgentHistoryCloud()
    cloud.seed('p1', sampleConversation('c1', 1_000_000))
    const original = await cloud.get('c1')
    const stored = original.messages[1]
    if (!stored) throw new Error('no answer')
    stored.content = [
      { type: 'text', text: 'Looking.' },
      { type: 'tool_use', id: 't1', name: 'shell', input: { command: 'ls', description: 'Listing the POUs' } },
      { type: 'tool_result', tool_use_id: 't1', content: 'main.st' },
    ]
    const read = await createCloudAgentHistoryStore(cloud, 'p1').get('c1')
    expect(read?.messages[1]).toEqual({
      id: 'c1-a',
      role: 'assistant',
      content: 'Looking.\n\n- _Listing the POUs_',
      timestamp: 1_000_001,
      commands: [{ command: 'ls', description: 'Listing the POUs' }],
    })
    expect(read?.tier).toBeNull()
  })
})

describe('the agent history port', () => {
  const mechanisms = (isEdgeProject: (path: string) => boolean): AgentHistoryMechanisms => ({
    isEdgeProject,
    cloud: createMemoryAgentHistoryCloud(),
    files: createMemoryAgentHistoryFiles(),
    localProjectLocation: (path) => path,
  })

  it('keeps an Edge project in the cloud and a local project in the editor', () => {
    const port = createAgentHistoryPort(mechanisms(() => true))
    expect(port.locate('cm1abc_project-9')).toEqual({ storage: 'cloud', projectId: 'cm1abc_project-9' })
    expect(port.locate('/home/me/plc/pump')).toEqual({ storage: 'client' })
    expect(port.locate('C:\\plc\\pump')).toEqual({ storage: 'client' })
    expect(port.locate('')).toEqual({ storage: 'client' })
    const scope = { userId: 'u1', projectName: 'Pump', limits: UNLIMITED_AGENT_HISTORY }
    expect(port.open({ ...scope, projectPath: 'cm1abc' }).location).toEqual({ storage: 'cloud', projectId: 'cm1abc' })
    expect(port.open({ ...scope, projectPath: '/plc/pump' }).location).toEqual({ storage: 'client' })
  })

  it('keeps every project in the editor where no project lives on Edge', () => {
    const port = createAgentHistoryPort(mechanisms(() => false))
    expect(port.locate('local')).toEqual({ storage: 'client' })
    expect(port.locate('cm1abc')).toEqual({ storage: 'client' })
  })

  it('keeps a project the platform says is not on Edge, such as a partner session, in the editor', () => {
    const port = createAgentHistoryPort(mechanisms((path) => !path.startsWith('eph_')))
    expect(port.locate('eph_123')).toEqual({ storage: 'client' })
    expect(port.locate('cm1abc')).toEqual({ storage: 'cloud', projectId: 'cm1abc' })
  })
})

describe('the client store layout', () => {
  it('keys a project by the SHA-256 of its normalised location', async () => {
    expect(normaliseLocation('/home/me/plc/pump/')).toBe('/home/me/plc/pump')
    expect(normaliseLocation('/home/me/plc/pump/project.json')).toBe('/home/me/plc/pump')
    expect(normaliseLocation('C:\\Users\\Me\\PLC\\Pump\\')).toBe('c:/users/me/plc/pump')
    expect(normaliseLocation('\\\\server\\share\\Pump')).toBe('//server/share/pump')
    expect(await projectHash('/home/me/plc/pump/')).toBe(await projectHash('/home/me/plc/pump'))
    expect(await projectHash('/home/me/plc/pump')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('writes the chat, the transcript and the index where the layout says', async () => {
    const files = createMemoryAgentHistoryFiles(() => 5)
    const store = createClientAgentHistoryStore(
      { files, localProjectLocation: (path) => path, now: () => 5 },
      { userId: 'user_1', projectPath: '/plc/pump', projectName: 'Pump', limits: UNLIMITED_AGENT_HISTORY },
    )
    await store.save(sampleConversation('conv_1', 1), SAMPLE_TRANSCRIPT)
    const hash = await projectHash('/plc/pump')
    expect(files.paths()).toEqual(
      [
        `user_1/${hash}/conversations/conv_1.json`,
        `user_1/${hash}/conversations/conv_1.jsonl.gz`,
        'user_1/index.json',
      ].sort(),
    )
    const index = await files.read('user_1/index.json')
    expect(JSON.parse(new TextDecoder().decode(index ?? new Uint8Array()))).toEqual({
      version: 1,
      projects: { [hash]: { location: '/plc/pump', name: 'Pump', lastSeen: 5 } },
    })
    const transcript = await files.read(`user_1/${hash}/conversations/conv_1.jsonl.gz`)
    expect(Array.from(transcript ?? []).slice(0, 2)).toEqual([0x1f, 0x8b])
  })

  it('keeps the transcript when only the chat changes, and refuses an id that is not one', async () => {
    const files = createMemoryAgentHistoryFiles()
    const store = createClientAgentHistoryStore(
      { files, localProjectLocation: (path) => path },
      { userId: null, projectPath: '/plc/pump', projectName: 'Pump', limits: UNLIMITED_AGENT_HISTORY },
    )
    await store.save(sampleConversation('c1', 1), SAMPLE_TRANSCRIPT)
    await store.save({ ...sampleConversation('c1', 2), title: 'Renamed by a save' })
    expect(await store.transcript('c1')).toEqual(SAMPLE_TRANSCRIPT)
    expect((await store.list())[0]?.title).toBe('Renamed by a save')
    await expect(store.save(sampleConversation('../evil', 1))).rejects.toThrow('Invalid conversation id')
    expect(files.paths().every((path) => path.startsWith('no-account/'))).toBe(true)
  })
})

describe('a transcript and the chat file that names it', () => {
  const T2 = { sessionId: 'sess-2', data: btoa('second transcript') }
  const storeOn = (files: Parameters<typeof createClientAgentHistoryStore>[0]['files']) =>
    createClientAgentHistoryStore(
      { files, localProjectLocation: (path) => path },
      { userId: 'u1', projectPath: '/plc/pump', projectName: 'Pump', limits: UNLIMITED_AGENT_HISTORY },
    )

  it('continues without the transcript when a save stopped after the transcript and before the chat', async () => {
    const shared = createMemoryAgentHistoryFiles()
    await storeOn(shared).save(sampleConversation('c1', 1), SAMPLE_TRANSCRIPT)
    const crashing = {
      ...shared,
      write: (path: string, data: Uint8Array) =>
        path.endsWith('/c1.json') ? Promise.reject(new Error('crash')) : shared.write(path, data),
    }
    await expect(storeOn(crashing).save(sampleConversation('c1', 2), T2)).rejects.toThrow('crash')
    expect(await storeOn(shared).transcript('c1')).toBeNull()
    expect((await storeOn(shared).get('c1'))?.updatedAt).toBe(1)
    await storeOn(shared).save(sampleConversation('c1', 3), T2)
    expect(await storeOn(shared).transcript('c1')).toEqual(T2)
  })

  it('reads no transcript from a chat file that names none by its hash', async () => {
    const shared = createMemoryAgentHistoryFiles()
    const store = storeOn(shared)
    await store.save(sampleConversation('c1', 1), SAMPLE_TRANSCRIPT)
    const path = shared.paths().find((file) => file.endsWith('/c1.json'))
    if (!path) throw new Error('no chat file')
    const bytes = await shared.read(path)
    const stored: Record<string, unknown> = JSON.parse(new TextDecoder().decode(bytes ?? new Uint8Array()))
    delete stored.transcriptSha256
    await shared.write(path, new TextEncoder().encode(JSON.stringify(stored)))
    expect(await store.transcript('c1')).toBeNull()
  })
})

describe('the plan limits on a client store', () => {
  let clock: number
  const files = () => createMemoryAgentHistoryFiles(() => clock)
  const storeOf = (
    shared: ReturnType<typeof createMemoryAgentHistoryFiles>,
    limits: Partial<AgentHistoryLimits>,
    project = '/plc/pump',
    userId = 'user_1',
  ) =>
    createClientAgentHistoryStore(
      { files: shared, localProjectLocation: (path) => path, now: () => clock },
      { userId, projectPath: project, projectName: 'P', limits: { ...UNLIMITED_AGENT_HISTORY, ...limits } },
    )
  const ids = async (store: ReturnType<typeof storeOf>) => (await store.list()).map((summary) => summary.id)

  beforeEach(() => {
    clock = 100 * DAY
  })

  it('removes the conversations older than the retention when the history is opened', async () => {
    const shared = files()
    const unlimited = storeOf(shared, {})
    await unlimited.save(sampleConversation('old', clock))
    clock += 10 * DAY
    await unlimited.save(sampleConversation('recent', clock))
    clock += 85 * DAY
    expect(await ids(storeOf(shared, { retentionDays: 90 }))).toEqual(['recent'])
  })

  it('removes the oldest while over the count, on save, and keeps the one just saved', async () => {
    const shared = files()
    const store = storeOf(shared, { maxConversations: 2 })
    for (const id of ['c1', 'c2', 'c3']) {
      clock += DAY
      await store.save(sampleConversation(id, clock))
    }
    expect(await ids(store)).toEqual(['c3', 'c2'])
    // Saving an old conversation again makes it the newest.
    clock += DAY
    await store.save(sampleConversation('c2', clock))
    clock += DAY
    await store.save(sampleConversation('c4', clock))
    expect(await ids(store)).toEqual(['c4', 'c2'])
  })

  it('removes the oldest while over the size, transcripts included', async () => {
    const shared = files()
    const big = { sessionId: 's', data: btoa('x'.repeat(400 * 1024)) }
    const store = storeOf(shared, { maxMegabytes: 1 })
    for (const id of ['c1', 'c2', 'c3']) {
      clock += DAY
      await store.save(sampleConversation(id, clock), big)
    }
    expect(await ids(store)).toEqual(['c3', 'c2'])
    expect(shared.paths().some((path) => path.includes('/c1.'))).toBe(false)
  })

  for (const contract of agentHistoryLimitsContract) {
    it(contract.name, async () => {
      const shared = files()
      await contract.run({
        open: (project, limits, user) => storeOf(shared, limits, `/plc/${project}`, user),
        now: () => clock,
        advance: (ms) => {
          clock += ms
        },
      })
    })
  }

  it('never refuses a save or the history list when the limits cannot be applied', async () => {
    const shared = files()
    const failing = {
      ...shared,
      remove: () => Promise.reject(new Error('disk full')),
      removeTree: () => Promise.reject(new Error('disk full')),
    }
    const storeOn = (project: string) =>
      createClientAgentHistoryStore(
        { files: failing, localProjectLocation: (path) => path, now: () => clock },
        {
          userId: 'user_1',
          projectPath: project,
          projectName: 'P',
          limits: { maxConversations: 1, maxMegabytes: 1, retentionDays: 1 },
        },
      )
    await storeOn('/plc/a').save(sampleConversation('a1', clock))
    clock += 2 * DAY
    await expect(
      storeOn('/plc/b').save(sampleConversation('b1', clock), transcriptOfSize(2 * 1024 * 1024)),
    ).resolves.toBeUndefined()
    expect((await storeOn('/plc/b').list()).map((summary) => summary.id)).toEqual(['b1'])
    expect(await storeOn('/plc/b').transcript('b1')).not.toBeNull()
    expect((await storeOn('/plc/a').list()).map((summary) => summary.id)).toEqual(['a1'])
  })

  it('never removes the conversation on screen when the history is listed', async () => {
    const shared = files()
    const unlimited = storeOf(shared, {})
    await unlimited.save(sampleConversation('on-screen', clock))
    clock += DAY
    await unlimited.save(sampleConversation('newer', clock))
    const limited = storeOf(shared, { maxConversations: 1, maxMegabytes: 0 })
    expect((await limited.list('on-screen')).map((summary) => summary.id)).toEqual(['newer', 'on-screen'])
    expect((await limited.list()).map((summary) => summary.id)).toEqual(['newer'])
  })

  it('never trims an unlimited history', async () => {
    const shared = files()
    const store = storeOf(shared, {})
    for (let i = 0; i < 30; i++) await store.save(sampleConversation(`c${i}`, i))
    clock += 1000 * DAY
    expect(await ids(store)).toHaveLength(30)
  })
})

describe('orphan cleanup of a client store', () => {
  it('removes the history of a project whose location is gone for more than 30 days', async () => {
    let clock = 1_000 * DAY
    const present = new Set(['/plc/a', '/plc/b'])
    const shared = createMemoryAgentHistoryFiles(() => clock)
    const storeOf = (project: string) =>
      createClientAgentHistoryStore(
        {
          files: shared,
          localProjectLocation: (path) => path,
          locationExists: (location) => Promise.resolve(present.has(location)),
          now: () => clock,
        },
        { userId: 'u1', projectPath: project, projectName: project, limits: UNLIMITED_AGENT_HISTORY },
      )
    await storeOf('/plc/a').save(sampleConversation('a1', clock))
    await storeOf('/plc/b').save(sampleConversation('b1', clock))
    const hashB = await projectHash('/plc/b')

    present.delete('/plc/b')
    await storeOf('/plc/a').list()
    clock += 20 * DAY
    // Back before the 30 days: the clock starts again.
    present.add('/plc/b')
    await storeOf('/plc/a').list()
    present.delete('/plc/b')
    clock += 20 * DAY
    await storeOf('/plc/a').list()
    expect(shared.paths().some((path) => path.startsWith(`u1/${hashB}/`))).toBe(true)

    clock += 31 * DAY
    await storeOf('/plc/a').list()
    expect(shared.paths().some((path) => path.startsWith(`u1/${hashB}/`))).toBe(false)
    const index: { projects: Record<string, unknown> } = JSON.parse(
      new TextDecoder().decode((await shared.read('u1/index.json')) ?? new Uint8Array()),
    )
    expect(Object.keys(index.projects)).toEqual([await projectHash('/plc/a')])
    expect(await storeOf('/plc/a').list()).toHaveLength(1)
  })

  it('keeps the history of a project on a drive that is not mounted, however long', async () => {
    let clock = 1_000 * DAY
    let answer: boolean | null = true
    const shared = createMemoryAgentHistoryFiles(() => clock)
    const storeOf = (project: string) =>
      createClientAgentHistoryStore(
        {
          files: shared,
          localProjectLocation: (path) => path,
          locationExists: (location) => Promise.resolve(location === '/plc/a' ? true : answer),
          now: () => clock,
        },
        { userId: 'u1', projectPath: project, projectName: project, limits: UNLIMITED_AGENT_HISTORY },
      )
    await storeOf('/plc/a').save(sampleConversation('a1', clock))
    await storeOf('/Volumes/usb/b').save(sampleConversation('b1', clock))
    const hashB = await projectHash('/Volumes/usb/b')

    answer = false
    await storeOf('/plc/a').list()
    answer = null
    clock += 100 * DAY
    await storeOf('/plc/a').list()
    expect(shared.paths().some((path) => path.startsWith(`u1/${hashB}/`))).toBe(true)
    const index: { projects: Record<string, { missingSince?: number }> } = JSON.parse(
      new TextDecoder().decode((await shared.read('u1/index.json')) ?? new Uint8Array()),
    )
    expect(index.projects[hashB]?.missingSince).toBeUndefined()

    // Mounted again with the folder gone: the 30 days start then.
    answer = false
    await storeOf('/plc/a').list()
    clock += 29 * DAY
    await storeOf('/plc/a').list()
    expect(shared.paths().some((path) => path.startsWith(`u1/${hashB}/`))).toBe(true)
  })
})
