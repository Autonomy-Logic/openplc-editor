import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, type Page, test } from '@playwright/test'

import { waitForText } from './helpers/app-console'
import { buildFromMenu, launch, quitApp } from './helpers/ethercat-project'
import { writeStProgramProject } from './helpers/st-program-project'

const PROJECT_NAME = 'mqtt_system_library'
const BLOCKS = ['MQTT_CLIENT', 'MQTT_PUBLISH', 'MQTT_SUBSCRIBE', 'MQTT_UNSUBSCRIBE']
const COMPILE_ONLY_DONE = /Compile only mode — skipping upload to runtime\./

const PROGRAM =
  'PROGRAM main\n' +
  '  VAR\n' +
  '    connect : BOOL := TRUE;\n' +
  '    send : BOOL;\n' +
  '    client1 : MQTT_CLIENT;\n' +
  '    pub : MQTT_PUBLISH;\n' +
  '  END_VAR\n\n' +
  "client1(ENABLE := connect, BROKER := '10.0.0.5', TLS := FALSE);\n" +
  "pub(CLIENT := client1.CONNECTION, EXECUTE := send, TOPIC := 'plant/line1/state', PAYLOAD := 'p1');\n\n" +
  'END_PROGRAM\n'

/** The text of every generated C or C++ source file directly in `dir`, keyed by file name. */
function generatedSources(dir: string): Record<string, string> {
  const files: Record<string, string> = {}
  for (const name of readdirSync(dir).filter((file) => /\.(c|cpp|h|hpp)$/.test(file))) {
    files[name] = readFileSync(join(dir, name), 'utf-8')
  }
  return files
}

async function openSystemLibraries(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Manage libraries…' }).click({ timeout: 30000 })
  await page.getByRole('tab', { name: 'System Libraries' }).click()
}

test('TC51: MQTT is a bundled system library with its four blocks, and an ST program wiring CLIENT from CONNECTION builds', async () => {
  test.setTimeout(240000)
  const { project, userData } = writeStProgramProject('openplc-e2e-mqtt-system-library', {
    name: PROJECT_NAME,
    program: PROGRAM,
    enums: [],
  })
  const { app, page } = await launch(userData)
  try {
    await page.getByText(PROJECT_NAME, { exact: true }).first().click({ timeout: 30000 })

    await openSystemLibraries(page)
    await page.getByRole('button', { name: /^MQTT\s*v1\.0\.0/ }).click()
    await expect(page.getByText('Bundled with strucpp', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Uninstall library' })).toBeDisabled()

    const tree = page.getByTestId('library-tree-mqtt')
    await expect(tree).toBeVisible()
    await tree.click()
    for (const block of BLOCKS) {
      await expect(page.getByTestId(`library-tree-mqtt-block-${block}`)).toBeVisible()
    }

    await buildFromMenu(page, 'Build only')
    await waitForText(page, COMPILE_ONLY_DONE, { timeout: 180000 })
  } finally {
    await quitApp(app, page)
  }

  const generated = generatedSources(join(project, 'build', 'OpenPLC Runtime v4', 'src'))
  expect(generated['pou_MAIN.cpp']).toMatch(/\bPUB\.CLIENT = CLIENT1\.CONNECTION;/)
  expect(Object.values(generated).some((source) => /#\s*include\s*"openplc_mqtt\.h"/.test(source))).toBe(true)
})
