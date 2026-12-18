import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

import type { PLCProjectCertificate } from '@root/backend/shared/types/PLC/open-plc'
import type { OpenPLCStore } from '@root/frontend/store'
import { createStoreWrapper, createTestPorts, createTestStore } from '@root/frontend/store/testing'
import {
  craftedPem,
  fakePemBlock,
  PLANT_CA_2025,
  PLANT_CA_2026,
  PLANT_CA_2026_SHA256,
  readCompiledCertTable,
  syntheticCertificate,
} from '@root/frontend/utils/__tests__/fixtures/project-certificates'
import { generateProjectCertTable } from '@root/frontend/utils/certificates/generate-project-cert-table'
import { EDITOR_CAPABILITIES } from '@root/middleware/shared/ports/platform-capabilities'

import { CertificatesEditor } from '../index'

let store: OpenPLCStore

/** Renders the screen over a project holding `certificates`. */
function renderList(certificates: PLCProjectCertificate[] = []) {
  store = createTestStore()
  store.setState((s) => ({ ...s, project: { ...s.project, data: { ...s.project.data, certificates } } }))
  render(<CertificatesEditor />, {
    wrapper: createStoreWrapper(store, createTestPorts({ capabilities: EDITOR_CAPABILITIES })),
  })
}

/** The project's certificate list as the store holds it. */
function listed(): PLCProjectCertificate[] {
  return store.getState().project.data.certificates ?? []
}

/** The list as the generated Runtime v4 table holds it, PEM compared without surrounding whitespace. */
function tableOf(certificates: PLCProjectCertificate[]): PLCProjectCertificate[] {
  const source = generateProjectCertTable(certificates)
  if (source === null) return []
  return readCompiledCertTable(source).map((entry) => ({ name: entry.name, pem: entry.pem.trim() }))
}

async function openAddDialog() {
  fireEvent.click(screen.getByTestId('project-cert-add'))
  await screen.findByTestId('project-cert-name-input')
}

function typeName(name: string) {
  fireEvent.change(screen.getByTestId('project-cert-name-input'), { target: { value: name } })
}

function pastePem(pem: string) {
  fireEvent.change(screen.getByTestId('project-cert-pem-input'), { target: { value: pem } })
}

/** A file as the file picker hands it over, readable with `text()` as well as with a FileReader. */
function pickedFile(content: string, fileName: string): File {
  const file = new File([content], fileName, { type: 'application/x-pem-file' })
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(content) })
  return file
}

function chooseFile(file: File) {
  fireEvent.change(screen.getByTestId('project-cert-file-input'), { target: { files: [file] } })
}

async function saveWhenEnabled() {
  await waitFor(() => expect(screen.getByTestId('project-cert-save')).toHaveProperty('disabled', false))
  fireEvent.click(screen.getByTestId('project-cert-save'))
}

/** Waits for the dialog's refusal, then checks Save stays disabled; returns the refusal text. */
async function refusal(): Promise<string> {
  const error = await screen.findByTestId('project-cert-error')
  expect(screen.getByTestId('project-cert-save')).toHaveProperty('disabled', true)
  return error.textContent ?? ''
}

afterEach(() => {
  cleanup()
})

describe('TC74 / AC18 b2: the certificate name rule (BR58)', () => {
  it.each<[string, string, string]>([
    ['an empty name', '', 'Enter a name for the certificate.'],
    [
      'the name "plant ca"',
      'plant ca',
      'The name "plant ca" holds a character that is not allowed. Use only letters, digits, underscore, hyphen and dot.',
    ],
    ['a 65-character name', 'p'.repeat(65), 'The name has 65 characters; a name has at most 64.'],
  ])('refuses %s and leaves the list unchanged', async (_case, name, message) => {
    renderList()
    await openAddDialog()
    pastePem(PLANT_CA_2026)
    typeName('p')
    typeName(name)

    expect(await refusal()).toContain(message)
    expect(listed()).toEqual([])
  })

  it('adds an entry under a 64-character name and lists it under that name exactly as typed', async () => {
    const name = `Plant-CA_2026.${'r'.repeat(50)}`
    renderList()
    await openAddDialog()
    typeName(name)
    pastePem(PLANT_CA_2026)
    await saveWhenEnabled()

    expect(await screen.findByTestId(`project-cert-row-${name}`)).toBeTruthy()
    expect(listed().map((entry) => entry.name)).toEqual([name])
  })

  it('refuses "Plant-CA" while the list holds "plant-ca", comparing names without regard to case', async () => {
    renderList([{ name: 'plant-ca', pem: PLANT_CA_2025 }])
    await openAddDialog()
    pastePem(PLANT_CA_2026)
    typeName('Plant-CA')

    expect(await refusal()).toContain(
      'The list already holds "plant-ca", and names are compared without regard to case. Pick another name, or use Replace on that row.',
    )
    expect(listed()).toEqual([{ name: 'plant-ca', pem: PLANT_CA_2025 }])
  })
})

describe("TC74 rows 11-12 / AC18 b2: a private key is pointed to MQTT_CLIENT's key input", () => {
  it('refuses the file "plc01-key.pem", which holds a private key, keeping the key out of the PEM field', async () => {
    renderList()
    await openAddDialog()
    typeName('plc01-key')
    chooseFile(pickedFile(fakePemBlock('EC PRIVATE KEY'), 'plc01-key.pem'))

    expect(await refusal()).toContain(
      "This file holds a private key. Private keys are not stored in the certificate list; pass the key to MQTT_CLIENT's CLIENT_KEY input.",
    )
    expect(screen.getByTestId('project-cert-pem-input')).toHaveProperty('value', '')
    expect(listed()).toEqual([])
  })
})

describe('the certificate list limits (TD14)', () => {
  it('holds at most 16 entries: Add Certificate is disabled at 16 and says why', () => {
    const sixteen = Array.from({ length: 16 }, (_, i) => ({
      name: `ca-${String(i + 1).padStart(2, '0')}`,
      pem: PLANT_CA_2026,
    }))
    renderList(sixteen)

    expect(screen.getByTestId('project-cert-add')).toHaveProperty('disabled', true)
    expect(
      screen.getByText('The list holds 16 certificates, the most a project can hold. Remove one to add another.'),
    ).toBeTruthy()
  })

  it('refuses an entry of 9 certificate blocks', async () => {
    renderList()
    await openAddDialog()
    typeName('plant-bundle')
    pastePem(PLANT_CA_2026.repeat(9))

    expect(await refusal()).toContain('This entry holds 9 certificate blocks; one entry holds at most 8.')
    expect(listed()).toEqual([])
  })

  it('refuses a file of 18.4 KiB, over the 16 KiB of one entry, leaving the PEM field empty', async () => {
    renderList()
    await openAddDialog()
    typeName('big-ca')
    chooseFile(pickedFile('A'.repeat(18842), 'big-ca.pem'))

    expect(await refusal()).toContain('This file is 18.4 KiB; one certificate entry holds at most 16 KiB.')
    expect(screen.getByTestId('project-cert-pem-input')).toHaveProperty('value', '')
    expect(listed()).toEqual([])
  })

  it('refuses an entry that would take the list to 64.3 KiB, over the 64 KiB in total', async () => {
    const bulk = [1, 2, 3, 4].map((i) => ({ name: `bulk-${i}`, pem: syntheticCertificate(11988, i) }))
    renderList(bulk)
    await openAddDialog()
    typeName('plant-ca')
    pastePem(PLANT_CA_2026)

    expect(await refusal()).toContain(
      'With this certificate the list would hold 64.3 KiB; the list holds at most 64 KiB in total.',
    )
    expect(listed()).toEqual(bulk)
  })
})

describe('AS-ED-02: a crafted certificate file is refused where it enters the list', () => {
  it('refuses a CERTIFICATE block followed by a line holding a double quote, "};" and /*AS-ED-02*/, alone', async () => {
    renderList([{ name: 'plant-ca', pem: PLANT_CA_2026 }])
    await openAddDialog()
    typeName('ca1')
    pastePem(craftedPem('AS-ED-02'))

    expect(await refusal()).toContain(
      'This is not a certificate. Only -----BEGIN CERTIFICATE----- blocks are accepted, with nothing but whitespace between them.',
    )
    expect(listed()).toEqual([{ name: 'plant-ca', pem: PLANT_CA_2026 }])
  })
})

describe('TC74 rows 1-6 / AC18 b1: the Runtime v4 table follows the list', () => {
  it('adds "Plant CA 2026" as "plant-ca": the table holds it', async () => {
    renderList()
    await openAddDialog()
    typeName('plant-ca')
    pastePem(PLANT_CA_2026)
    await saveWhenEnabled()
    await screen.findByTestId('project-cert-row-plant-ca')

    expect(tableOf(listed())).toEqual([{ name: 'plant-ca', pem: PLANT_CA_2026.trim() }])
  })

  it('replaces "plant-ca" holding "Plant CA 2025" with "Plant CA 2026": the table holds the new certificate', async () => {
    renderList([{ name: 'plant-ca', pem: PLANT_CA_2025 }])
    fireEvent.click(screen.getByTestId('project-cert-replace-plant-ca'))
    const name = await screen.findByTestId('project-cert-name-input')
    expect(name).toHaveProperty('value', 'plant-ca')
    expect(name).toHaveProperty('disabled', true)
    pastePem(PLANT_CA_2026)
    await saveWhenEnabled()
    await waitFor(() => expect(screen.queryByTestId('project-cert-name-input')).toBeNull())

    expect(tableOf(listed())).toEqual([{ name: 'plant-ca', pem: PLANT_CA_2026.trim() }])
  })

  it('removes "plant-ca" once the removal is confirmed: no table is generated and the weak empty default stands', async () => {
    renderList([{ name: 'plant-ca', pem: PLANT_CA_2026 }])
    fireEvent.click(screen.getByTestId('project-cert-remove-plant-ca'))
    fireEvent.click(await screen.findByTestId('project-cert-remove-confirm'))
    await waitFor(() => expect(screen.queryByTestId('project-cert-row-plant-ca')).toBeNull())

    expect(listed()).toEqual([])
    expect(generateProjectCertTable(listed())).toBeNull()
  })
})

describe('the remove confirmation (TD24)', () => {
  it('warns about "certificate name unknown", and Cancel leaves the list unchanged', async () => {
    renderList([{ name: 'plant-ca', pem: PLANT_CA_2026 }])
    fireEvent.click(screen.getByTestId('project-cert-remove-plant-ca'))
    const dialog = await screen.findByTestId('project-cert-remove-dialog')

    expect(dialog.textContent).toContain('Remove the certificate "plant-ca"?')
    expect(dialog.textContent).toContain(
      'MQTT_CLIENT blocks that use this name will end with "certificate name unknown" after the next upload.',
    )
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByTestId('project-cert-remove-dialog')).toBeNull())

    expect(listed()).toEqual([{ name: 'plant-ca', pem: PLANT_CA_2026 }])
    expect(screen.getByTestId('project-cert-row-plant-ca')).toBeTruthy()
  })
})

describe('the details of an entry (TD24)', () => {
  it('shows the blocks, the size in KiB and the SHA-256 of the first block shortened to 8 pairs', async () => {
    const pairs = PLANT_CA_2026_SHA256.split(':')
    renderList([{ name: 'plant-ca', pem: PLANT_CA_2026 + PLANT_CA_2025 }])
    const row = await screen.findByTestId('project-cert-row-plant-ca')

    await waitFor(() => expect(row.textContent).toContain(pairs.slice(0, 8).join(':')))
    expect(row.textContent).toContain('…')
    expect(row.textContent).not.toContain(pairs.slice(7, 9).join(':'))
    expect(within(row).getByText('2')).toBeTruthy()
    expect(within(row).getByText('1.4 KiB')).toBeTruthy()
  })
})
