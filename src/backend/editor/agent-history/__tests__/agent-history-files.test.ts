/**
 * @jest-environment node
 */
import { mkdtempSync, promises, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { createClientAgentHistoryStore } from '../../../shared/ai-agent/agent-history/client-history-store'
import {
  agentHistoryLimitsContract,
  agentHistoryStoreContract,
  SAMPLE_TRANSCRIPT,
  sampleConversation,
} from '../../../shared/ai-agent/agent-history/testing'
import {
  type AgentHistoryFiles as AgentHistoryFilesPort,
  UNLIMITED_AGENT_HISTORY,
} from '../../../../middleware/shared/ports/agent-history'
import { AgentHistoryFiles, MAX_AGENT_HISTORY_FILE_BYTES, volumeRoot } from '../agent-history-files'

describe('the desktop agent history store (files in a temporary settings folder)', () => {
  let root: string
  let files: AgentHistoryFiles

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-history-')))
    files = new AgentHistoryFiles(join(root, 'agent-history'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const storeOf = (project: string, limits = UNLIMITED_AGENT_HISTORY) =>
    createClientAgentHistoryStore(
      {
        files,
        localProjectLocation: (path) => path,
        locationExists: (location) => files.locationExists(location),
      },
      { userId: 'user_1', projectPath: join(root, project), projectName: project, limits },
    )

  for (const contract of agentHistoryStoreContract) {
    it(contract.name, async () => {
      await contract.run({
        open: (project) => storeOf(project),
        put: (store, _project, conversation) => store.save(conversation),
        keepsTranscripts: true,
      })
    })
  }

  for (const contract of agentHistoryLimitsContract) {
    it(`over every project folder: ${contract.name}`, async () => {
      let clock = Date.UTC(2026, 0, 1)
      // The real files, each stamped with the test clock as its modification time once written.
      const stamped: AgentHistoryFilesPort = {
        read: (path) => files.read(path),
        write: async (path, data) => {
          await files.write(path, data)
          await promises.utimes(join(root, 'agent-history', ...path.split('/')), new Date(clock), new Date(clock))
        },
        remove: (path) => files.remove(path),
        removeTree: (path) => files.removeTree(path),
        list: (path) => files.list(path),
      }
      await contract.run({
        open: (project, limits, user = 'user_1') =>
          createClientAgentHistoryStore(
            { files: stamped, localProjectLocation: (path) => path, now: () => clock },
            { userId: user, projectPath: join(root, project), projectName: project, limits },
          ),
        now: () => clock,
        advance: (ms) => {
          clock += ms
        },
      })
    })
  }

  it('writes the transcript as gzip bytes beside the chat, under the user and project folders', async () => {
    await storeOf('pump').save(sampleConversation('c1', 1), SAMPLE_TRANSCRIPT)
    const listed = (await files.list('')).map((file) => file.path).sort()
    expect(listed).toHaveLength(3)
    expect(listed[0]).toMatch(/^user_1\/[0-9a-f]{64}\/conversations\/c1\.json$/)
    expect(listed[1]).toMatch(/^user_1\/[0-9a-f]{64}\/conversations\/c1\.jsonl\.gz$/)
    expect(listed[2]).toBe('user_1/index.json')
    const gzip = await promises.readFile(join(root, 'agent-history', listed[1] ?? ''))
    expect([gzip[0], gzip[1]]).toEqual([0x1f, 0x8b])
  })

  it('removes the oldest conversations over the count, by when they were written', async () => {
    const store = storeOf('pump', { ...UNLIMITED_AGENT_HISTORY, maxConversations: 2 })
    await store.save(sampleConversation('c1', 1))
    await store.save(sampleConversation('c2', 2))
    const listed = await files.list('user_1')
    const chat = (id: string) => listed.find((file) => file.path.endsWith(`/${id}.json`))?.path ?? ''
    await promises.utimes(join(root, 'agent-history', chat('c1')), 1000, 1000)
    await promises.utimes(join(root, 'agent-history', chat('c2')), 2000, 2000)
    await store.save(sampleConversation('c3', 3))
    expect((await store.list()).map((summary) => summary.id)).toEqual(['c3', 'c2'])
  })

  it('tells whether a project folder the index lists is still there', async () => {
    await promises.mkdir(join(root, 'pump'))
    await storeOf('pump').save(sampleConversation('c1', 1))
    await storeOf('gone').save(sampleConversation('c2', 1))
    expect(await files.locationExists(join(root, 'pump'))).toBe(true)
    expect(await files.locationExists(join(root, 'gone'))).toBe(false)
  })

  it('checks only the locations an index lists', async () => {
    await storeOf('pump').save(sampleConversation('c1', 1))
    await expect(files.locationExists('/etc/passwd')).rejects.toThrow('Unknown agent history location')
    await expect(files.locationExists(`${join(root, 'pump')}/`)).rejects.toThrow('Unknown agent history location')
    await expect(files.locationExists(42)).rejects.toThrow('Invalid agent history location')
  })

  it('cannot tell whether a folder is gone while the drive it is on is not mounted', async () => {
    const unplugged = '/Volumes/openplc-test-drive-that-is-not-mounted/pump'
    const store = createClientAgentHistoryStore(
      { files, localProjectLocation: (path) => path },
      { userId: 'user_1', projectPath: unplugged, projectName: 'pump', limits: UNLIMITED_AGENT_HISTORY },
    )
    await store.save(sampleConversation('c1', 1))
    expect(await files.locationExists(unplugged)).toBeNull()
  })

  it('finds the drive root of a location', () => {
    expect(volumeRoot('d:/plc/pump')).toBe('d:/')
    expect(volumeRoot('//server/share/plc/pump')).toBe('//server/share')
    expect(volumeRoot('/Volumes/USB/plc/pump')).toBe('/Volumes/USB')
    expect(volumeRoot('/media/me/USB/pump')).toBe('/media/me/USB')
    expect(volumeRoot('/run/media/me/USB/pump')).toBe('/run/media/me/USB')
    expect(volumeRoot('/mnt/data/pump')).toBe('/mnt/data')
    expect(volumeRoot('/home/me/plc/pump')).toBeNull()
  })

  it('refuses arguments of the wrong type and files over the size cap', async () => {
    await expect(files.read(7)).rejects.toThrow('Invalid agent history path')
    await expect(files.write('user_1/a.json', 'text')).rejects.toThrow('Invalid agent history data')
    await expect(files.write('user_1/a.json', [1, 2])).rejects.toThrow('Invalid agent history data')
    await expect(files.write('user_1/a.json', new Uint8Array(MAX_AGENT_HISTORY_FILE_BYTES + 1))).rejects.toThrow(
      'too large',
    )
    await expect(files.list({ path: '' })).rejects.toThrow('Invalid agent history path')
    expect(await files.read('user_1/a.json')).toBeNull()
  })

  it('keeps concurrent writes of one file whole, each through its own temporary file', async () => {
    const payloads = Array.from({ length: 8 }, (_, i) => new Uint8Array(64 * 1024).fill(i + 1))
    await Promise.all(payloads.map((data) => files.write('user_1/same.json', data)))
    const written = await files.read('user_1/same.json')
    expect(written?.length).toBe(64 * 1024)
    expect(new Set(written).size).toBe(1)
    expect(await promises.readdir(join(root, 'agent-history', 'user_1'))).toEqual(['same.json'])
  })

  it('refuses a path that leaves the history folder', async () => {
    await expect(files.read('../secrets')).rejects.toThrow('Invalid agent history path')
    await expect(files.write('/etc/passwd', new Uint8Array())).rejects.toThrow('Invalid agent history path')
    await expect(files.removeTree('user_1/../..')).rejects.toThrow('Invalid agent history path')
    expect(await files.list('nothing-here')).toEqual([])
    expect(await files.read('user_1/missing.json')).toBeNull()
  })
})
