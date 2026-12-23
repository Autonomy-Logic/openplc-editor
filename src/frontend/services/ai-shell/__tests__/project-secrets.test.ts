// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import type { BoardInfo, OpcUaUser } from '@root/middleware/shared/ports/types'

import { SECRET_PLACEHOLDER } from '../commands/values'
import { hideStoredSecrets } from '../project-secrets'
import { agentShellSession, type AgentShellSession, endAgentShellSession } from '../session'

const USER_PASSWORD = 'Op3rator-Pass!'
const LEGACY_HASH = 'pbkdf2$legacy$digest'
const PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----'
const JOIN_CODE = 'w1fi-join-code'
const CLOUD_KEY = 'cloud-bridge-key'
const OTHER_BOARD_TOKEN = 'other-board-token'
const SECRETS = [USER_PASSWORD, LEGACY_HASH, PRIVATE_KEY, 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC', JOIN_CODE, CLOUD_KEY]
const ALL_SECRETS = [...SECRETS, OTHER_BOARD_TOKEN]

const NETWORK_SCREEN = {
  sections: [
    {
      id: 'wifi',
      layout: 'form',
      fields: [
        { id: 'ssid', type: 'text' },
        { id: 'join', type: 'password', persistAs: 'joinCode' },
      ],
    },
    {
      id: 'cloud',
      layout: 'form',
      persistence: 'vpp-extensions',
      fields: [
        { id: 'endpoint', type: 'text' },
        { id: 'bridge', type: 'password', persistAs: 'bridgeKey' },
      ],
    },
  ],
}

const BOARD = (packageId: string): BoardInfo => ({
  compiler: 'arduino-cli',
  core: 'arduino:avr',
  platform: 'arduino:avr:mega',
  preview: '',
  specs: {},
  capabilities: { opcuaServer: true },
  vpp: {
    packageId,
    vendor: 'Vendor',
    deviceId: 'dev',
    packagePath: `/packages/${packageId}`,
    screens: { Network: NETWORK_SCREEN },
    moduleSystem: null,
  },
})

const user = (id: string, username: string, credential: Partial<OpcUaUser>): OpcUaUser => ({
  id,
  type: 'password',
  username,
  passwordHash: null,
  certificateId: null,
  role: 'operator',
  ...credential,
})

let store: OpenPLCStore
let session: AgentShellSession

/** Everything the model reads from one shell command: its output and its error output. */
async function modelText(command: string): Promise<string> {
  const result = await session.run(command)
  return `${result.stdout}\n${result.stderr}`
}

async function run(command: string): Promise<string> {
  const result = await session.run(command)
  if (result.exitCode !== 0) throw new Error(`${command}\n${result.stderr}`)
  return result.stdout
}

const parsed = (text: string): unknown => JSON.parse(text)

const expectNoSecret = (text: string, secrets: readonly string[] = ALL_SECRETS) => {
  for (const secret of secrets) expect(text).not.toContain(secret)
}

const server = () => store.getState().project.data.servers?.find((candidate) => candidate.name === 'ua')
const liveUser = (username: string) =>
  server()?.opcuaServerConfig?.users.find((candidate) => candidate.username === username)
const reviewText = () => {
  const { changeItems, textChanges } = store.getState().aiShell
  return JSON.stringify({ changeItems, textChanges })
}

beforeEach(async () => {
  store = createTestStore()
  const state = store.getState()
  state.deviceActions.setAvailableOptions({
    availableBoards: new Map([
      ['Board A', BOARD('com.vendor.a')],
      ['Board B', BOARD('com.vendor.b')],
    ]),
  })
  state.deviceActions.setDeviceBoard('Board B')
  store.getState().deviceActions.setVendorScreenData('wifi', { ssid: 'plant', apiToken: OTHER_BOARD_TOKEN })
  store.getState().deviceActions.setDeviceBoard('Board A')
  store.getState().deviceActions.setVendorScreenData('wifi', { ssid: 'plant', joinCode: JOIN_CODE })
  store.getState().projectActions.setVppExtension('com.vendor.a', 'cloud', { endpoint: 'mqtt', bridgeKey: CLOUD_KEY })
  expect(store.getState().projectActions.createServer({ data: { name: 'ua', protocol: 'opcua' } }).ok).toBe(true)
  const actions = store.getState().projectActions
  actions.addOpcUaUser('ua', user('u1', 'op', { password: USER_PASSWORD }))
  actions.addOpcUaUser('ua', user('u2', 'legacy', { passwordHash: LEGACY_HASH }))
  actions.updateOpcUaServerCertificateStrategy('ua', 'custom', 'CERTIFICATE', PRIVATE_KEY)
  expect(store.getState().projectActions.createServer({ data: { name: 'mb', protocol: 'modbus-tcp' } }).ok).toBe(true)
  session = agentShellSession(store)
})

afterEach(() => endAgentShellSession(store))

describe('stored credentials in the project files the agent reads', () => {
  it('shows the placeholder in place of every credential, in each file that holds one', async () => {
    expect(parsed(await run('cat devices/servers/ua.json'))).toMatchObject({
      opcuaServerConfig: {
        users: [
          { username: 'op', password: SECRET_PLACEHOLDER, passwordHash: null },
          { username: 'legacy', passwordHash: SECRET_PLACEHOLDER },
        ],
        security: { serverPrivateKeyCustom: SECRET_PLACEHOLDER, serverCertificateCustom: 'CERTIFICATE' },
      },
    })
    expect(parsed(await run('cat devices/configuration.json'))).toMatchObject({
      vendorScreenData: { wifi: { ssid: 'plant', joinCode: SECRET_PLACEHOLDER } },
      vendorScreenDataByBoard: { 'Board B': { wifi: { ssid: 'plant', apiToken: SECRET_PLACEHOLDER } } },
    })
    expect(parsed(await run('cat project.json'))).toMatchObject({
      data: { vppExtensions: { 'com.vendor.a': { cloud: { endpoint: 'mqtt', bridgeKey: SECRET_PLACEHOLDER } } } },
    })
  })

  it('leaves the stored credentials in the project itself', async () => {
    await run('cat devices/servers/ua.json devices/configuration.json project.json')
    expect(liveUser('op')?.password).toBe(USER_PASSWORD)
    expect(liveUser('legacy')?.passwordHash).toBe(LEGACY_HASH)
    expect(server()?.opcuaServerConfig?.security.serverPrivateKeyCustom).toBe(PRIVATE_KEY)
    expect(store.getState().deviceDefinitions.configuration.vendorScreenData?.wifi).toEqual({
      ssid: 'plant',
      joinCode: JOIN_CODE,
    })
  })

  it('never shows a credential to cat, grep, diff, find, or a copy outside the project', async () => {
    const texts = [
      await modelText('cat devices/servers/*.json devices/configuration.json project.json'),
      await modelText(`grep -r -e '${USER_PASSWORD}' -e 'BEGIN PRIVATE' -e '${JOIN_CODE}' -e '${CLOUD_KEY}' /`),
      await modelText(
        'grep -rn -i -e password -e passwordHash -e PrivateKey -e joinCode -e bridgeKey -e Token /project',
      ),
      await modelText('cp devices/servers/ua.json /tmp/ua.json && sed -i s/operator/engineer/ /tmp/ua.json'),
      await modelText('diff devices/servers/ua.json /tmp/ua.json'),
      await modelText(
        'cp devices/configuration.json /attachments/configuration.json && cat /attachments/configuration.json',
      ),
      await modelText('cp project.json /scratch/project.json && cat /scratch/project.json'),
      await modelText('find / -name "*.json" -path "*devices*" -exec cat {} \\;'),
      await modelText('head -c 100000 devices/servers/ua.json | base64'),
    ]
    for (const text of texts) expectNoSecret(text)
    expect(texts[1]).not.toContain('ua.json')
    expect(texts[2]).toContain(SECRET_PLACEHOLDER)
  })

  it('never shows a credential in openplc command output or in the review', async () => {
    const texts = [
      await run('openplc device show'),
      await run('openplc device screens'),
      await run('openplc server node list ua'),
      await run('openplc server user set ua op role=engineer'),
      await run("openplc server user set ua op 'password=(hidden)'"),
      await run('openplc server user set ua op password=Brand-New-1'),
      await run('openplc server user add ua --username guest --password Guest-Pass-1 --role viewer'),
      await run("openplc device screen set Network wifi ssid=line2 'join=(hidden)'"),
      await run('openplc device screen set Network wifi join=Changed-Join-1'),
      await run('openplc device screen set Network cloud bridge=Changed-Bridge-1'),
      await modelText('openplc server user add ua --username op2 --password x'),
      await run('cat devices/servers/ua.json devices/configuration.json project.json'),
      reviewText(),
    ]
    for (const text of texts)
      expectNoSecret(text, [...ALL_SECRETS, 'Brand-New-1', 'Guest-Pass-1', 'Changed-Join-1', 'Changed-Bridge-1'])
    expect(store.getState().aiShell.changeItems.length).toBeGreaterThanOrEqual(6)
  })

  it('refuses a text write to a file that holds credentials, which keeps them', async () => {
    const result = await session.run('sed -i s/operator/engineer/ devices/servers/ua.json')
    expect(result.exitCode).not.toBe(0)
    expect(`${result.stdout}${result.stderr}`).toContain('configuration changes only through openplc commands')
    expectNoSecret(`${result.stdout}${result.stderr}`)
    expect(await session.acceptAll()).toBe(true)
    expect(liveUser('op')?.password).toBe(USER_PASSWORD)
    expect(parsed(await run('cat devices/servers/ua.json'))).toMatchObject({
      opcuaServerConfig: { users: [{ password: SECRET_PLACEHOLDER }, {}] },
    })
  })
})

describe('the placeholder given back in a command', () => {
  it('keeps the stored OPC-UA password, and a new value replaces it', async () => {
    await run("openplc server user set ua op 'password=(hidden)' role=engineer")
    expect(await session.acceptAll()).toBe(true)
    expect(liveUser('op')).toMatchObject({ password: USER_PASSWORD, role: 'engineer' })

    await run('openplc server user set ua op password=Brand-New-1')
    expect(await session.acceptAll()).toBe(true)
    expect(liveUser('op')?.password).toBe('Brand-New-1')
  })

  it('is refused as the password of a new OPC-UA user', async () => {
    const result = await session.run("openplc server user add ua --username guest --password '(hidden)' --role viewer")
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain(`${SECRET_PLACEHOLDER} stands for a stored password`)
    expect(liveUser('guest')).toBeUndefined()
  })

  it('keeps a stored vendor screen password, and a new value replaces it', async () => {
    await run("openplc device screen set Network wifi ssid=line2 'join=(hidden)'")
    expect(await session.acceptAll()).toBe(true)
    expect(store.getState().deviceDefinitions.configuration.vendorScreenData?.wifi).toEqual({
      ssid: 'line2',
      joinCode: JOIN_CODE,
    })

    await run('openplc device screen set Network wifi join=Changed-Join-1')
    expect(await session.acceptAll()).toBe(true)
    expect(store.getState().deviceDefinitions.configuration.vendorScreenData?.wifi).toMatchObject({
      joinCode: 'Changed-Join-1',
    })
  })

  it('keeps every stored credential when an unrelated change to the same file is accepted', async () => {
    await run('openplc server set ua port=4841')
    expect(await session.acceptAll()).toBe(true)
    expect(liveUser('op')?.password).toBe(USER_PASSWORD)
    expect(liveUser('legacy')?.passwordHash).toBe(LEGACY_HASH)
    expect(server()?.opcuaServerConfig?.security.serverPrivateKeyCustom).toBe(PRIVATE_KEY)
  })
})

describe('hideStoredSecrets', () => {
  it('returns a file with no credential, or of another kind, byte for byte', async () => {
    const modbus = JSON.stringify(
      store.getState().project.data.servers?.find((s) => s.name === 'mb'),
      null,
      2,
    )
    expect(hideStoredSecrets(store, 'devices/servers/mb.json', modbus)).toBe(modbus)
    const pou = "PROGRAM main\n  VAR password : STRING := 'x'; END_VAR\nEND_PROGRAM\n"
    expect(hideStoredSecrets(store, 'pous/programs/main.st', pou)).toBe(pou)
    expect(hideStoredSecrets(store, 'devices/servers/ua.json', 'not json')).toBe('not json')
  })

  it('keeps an empty or missing password as it is, so the agent can tell a user without one', async () => {
    store.getState().projectActions.addOpcUaUser('ua', user('u3', 'blank', { password: '' }))
    expect(parsed(await run('cat devices/servers/ua.json'))).toMatchObject({
      opcuaServerConfig: {
        users: [
          { username: 'op', password: SECRET_PLACEHOLDER },
          { username: 'legacy', passwordHash: SECRET_PLACEHOLDER },
          { username: 'blank', password: '' },
        ],
      },
    })
  })
})
