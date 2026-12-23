// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'

import { defineCommand } from '@root/frontend/vendor/just-bash/browser'

import { AgentShell, STOPPED_EXIT_CODE } from '../agent-shell'
import { createOpenplcCommand } from '../commands/openplc-command'
import { AgentOverlay } from '../overlay'

const MAIN = 'pous/programs/main.st'

let store: OpenPLCStore
let overlay: AgentOverlay
let shell: AgentShell

const liveBody = (): unknown => store.getState().project.data.pous.find((p) => p.name === 'main')?.body.value
const shadowBody = async (): Promise<unknown> =>
  (await overlay.shadowStore()).getState().project.data.pous.find((p) => p.name === 'main')?.body.value

beforeEach(() => {
  store = createTestStore()
  expect(store.getState().pouActions.create({ type: 'program', name: 'main', language: 'st' }).ok).toBe(true)
  store.getState().projectActions.updatePou({ name: 'main', content: { language: 'st', value: 'counter := 1;' } })
  store.getState().projectActions.setPouVariablesText('main', 'VAR\n  counter : INT;\nEND_VAR', false)
  overlay = new AgentOverlay(store)
  shell = new AgentShell(overlay)
})

describe('AgentShell', () => {
  it('shows the project as files', async () => {
    const listing = await shell.run('ls pous/programs && cat pous/programs/main.st')
    expect(listing.exitCode).toBe(0)
    expect(listing.stdout).toContain('main.st')
    expect(listing.stdout).toContain('counter := 1;')
  })

  it('keeps a valid write in the overlay, out of the live project', async () => {
    const result = await shell.run(`sed -i 's/counter := 1;/counter := 2;/' ${MAIN}`)
    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
    expect(liveBody()).toBe('counter := 1;')
    expect(String(await shadowBody())).toContain('counter := 2;')
    expect((await overlay.textChanges()).map((c) => c.path)).toEqual([MAIN])
  })

  it('refuses a write that does not parse and reverts the file', async () => {
    const result = await shell.run(`sed -i 's/END_PROGRAM//' ${MAIN}; cat ${MAIN}`)
    expect(result.stderr).toContain(`openplc: /project/${MAIN}: write refused`)
    expect(result.exitCode).toBe(1)
    expect(overlay.hasPending()).toBe(false)
    expect((await shell.run(`cat ${MAIN}`)).stdout).toContain('END_PROGRAM')
  })

  it('refuses renaming a POU through its text', async () => {
    const result = await shell.run(`sed -i 's/PROGRAM main/PROGRAM other/' ${MAIN}`)
    expect(result.stderr).toContain('openplc pou rename')
    expect(overlay.hasPending()).toBe(false)
  })

  it.each([
    ['echo x > pous/programs/extra.st', 'creating files in the project is refused'],
    ['touch pous/programs/extra.st', 'creating files in the project is refused'],
    [`rm ${MAIN}`, 'deleting is refused'],
    [`mv ${MAIN} pous/programs/renamed.st`, 'renaming is refused'],
    ['mkdir pous/extra', 'creating folders in the project is refused'],
    ['echo {} > project.json', 'configuration changes only through openplc commands'],
    [`cp ${MAIN} pous/programs/copy.st`, 'creating files in the project is refused'],
    ['echo x > /tmp/../project/pous/programs/extra.st', 'creating files in the project is refused'],
    ['cd /tmp && echo x > ../project/pous/programs/extra.st', 'creating files in the project is refused'],
    [`rm /tmp/../project/${MAIN}`, 'deleting is refused'],
    ['echo x > /skills/extra.md', 'read-only'],
    ['echo x > /packages/extra.txt', 'read-only'],
    ['mkdir /skills/extra', 'read-only'],
    ['echo x > /tmp/n && mv /tmp/n /skills/n', 'read-only'],
    ['echo x > /tmp/n && mv /tmp/n /packages/n', 'read-only'],
    ['echo x > /tmp/n && cp /tmp/n /packages/n', 'read-only'],
    [`ln -s /tmp/x pous/programs/link.st`, 'links are not supported'],
    [`ln ${MAIN} pous/programs/hard.st`, 'links are not supported'],
    ['ln -s /tmp/x /tmp/link', 'links are not supported'],
    [`chmod 777 ${MAIN}`, 'permissions of project files are fixed'],
    ['chmod 777 /skills', 'read-only'],
    ['mktemp -p /project/pous/programs', 'creating files in the project is refused'],
    ['mktemp -p /skills', 'read-only'],
  ])('refuses %s', async (command, reason) => {
    const result = await shell.run(command)
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain(reason)
    expect(overlay.hasPending()).toBe(false)
    expect((await shell.run('ls pous/programs')).stdout.trim()).toBe('main.st')
  })

  it('lets the agent use scratch space outside the project', async () => {
    const result = await shell.run('echo note > /tmp/a.txt && cat /tmp/a.txt')
    expect(result.stdout).toBe('note\n')
    expect(overlay.hasPending()).toBe(false)
  })

  it('refuses a write to a file the user changed since the agent read it', async () => {
    await shell.run(`cat ${MAIN}`)
    store.getState().projectActions.updatePou({ name: 'main', content: { language: 'st', value: 'counter := 5;' } })
    const stale = 'PROGRAM main\nVAR\n  counter : INT;\nEND_VAR\n\ncounter := 6;\n\nEND_PROGRAM\n'
    const result = await shell.run(`printf '${stale}' > ${MAIN}`)
    expect(result.stderr).toContain('changed by the user since you last read it')
    expect(liveBody()).toBe('counter := 5;')
  })

  it('shows user edits to files the agent has not changed', async () => {
    store.getState().projectActions.updatePou({ name: 'main', content: { language: 'st', value: 'counter := 7;' } })
    expect((await shell.run(`cat ${MAIN}`)).stdout).toContain('counter := 7;')
  })

  it('runs commands one at a time, in order', async () => {
    const order: string[] = []
    await Promise.all([
      shell.run('echo one > /tmp/o').then(() => order.push('one')),
      shell.run('cat /tmp/o').then((r) => order.push(`two:${r.stdout.trim()}`)),
    ])
    expect(order).toEqual(['one', 'two:one'])
  })

  it('keeps the working directory between commands', async () => {
    await shell.run('cd pous/programs')
    expect((await shell.run('pwd')).stdout.trim()).toBe('/project/pous/programs')
  })

  it('keeps the working directory and exit code of a command that fails after changing it', async () => {
    const result = await shell.run('cd /tmp && false')
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect((await shell.run('pwd')).stdout).toBe('/tmp\n')
  })

  it.each([
    ['with no end line', 'cat > note.txt <<EOF\nfirst\nsecond'],
    ['whose end line has a trailing space', 'cat > note.txt <<EOF\nfirst\nsecond\nEOF '],
    ['quoted, with no end line', "cat > note.txt <<'EOF'\nfirst\nsecond"],
  ])('runs a here-document %s exactly as written', async (_name, heredoc) => {
    const result = await shell.run(`cd /tmp && ${heredoc}`)
    expect(result.stdout).toBe('')
    const written = (await shell.run('cat /tmp/note.txt')).stdout
    expect(written.startsWith('first\nsecond\n')).toBe(true)
    expect(written).not.toMatch(/__rc|OPENPLC|exit/)
    expect((await shell.run('pwd')).stdout).toBe('/tmp\n')
  })

  it('has no network, Python or JavaScript', async () => {
    for (const command of ['curl https://example.com', 'python3 -c 1', 'node -e 1']) {
      expect((await shell.run(command)).exitCode).not.toBe(0)
    }
  })

  it('cuts long output', async () => {
    const small = new AgentShell(overlay, { maxOutput: 10 })
    const result = await small.run('seq 1 100')
    expect(result.stdout).toContain('[output cut:')
  })
})

describe('AgentOverlay review', () => {
  it('accepts a change into the live project', async () => {
    await shell.run(`sed -i 's/counter := 1;/counter := 2;/' ${MAIN}`)
    const [change] = await overlay.textChanges()
    expect(await overlay.acceptText(MAIN, change.shadow)).toEqual({ ok: true })
    expect(String(liveBody())).toContain('counter := 2;')
    expect(overlay.hasPending()).toBe(false)
  })

  it('refuses accepting a change to a file the user edited afterwards', async () => {
    await shell.run(`sed -i 's/counter := 1;/counter := 2;/' ${MAIN}`)
    store.getState().projectActions.updatePou({ name: 'main', content: { language: 'st', value: 'counter := 9;' } })
    const [change] = await overlay.textChanges()
    expect(change.conflict).toBeDefined()
    expect((await overlay.acceptText(MAIN, change.shadow)).ok).toBe(false)
    expect(liveBody()).toBe('counter := 9;')
  })

  it('reject all drops every pending change', async () => {
    await shell.run(`sed -i 's/counter := 1;/counter := 2;/' ${MAIN}`)
    await overlay.rejectAll()
    expect(overlay.hasPending()).toBe(false)
    expect((await shell.run(`cat ${MAIN}`)).stdout).toContain('counter := 1;')
  })
})

describe('a command that is stopped', () => {
  const soon = (task: () => void): void => void setTimeout(task, 50)

  it('ends a sleeping command when it is cancelled, and takes the next command', async () => {
    const started = Date.now()
    soon(() => shell.cancel())
    const result = await shell.run('echo before; sleep 3000; echo after')
    expect(Date.now() - started).toBeLessThan(5000)
    expect(result.exitCode).toBe(STOPPED_EXIT_CODE)
    expect(result.stderr).toContain('the command was cancelled')
    expect(result.stdout).not.toContain('after')
    expect(await shell.run('echo next')).toEqual({ stdout: 'next\n', stderr: '', exitCode: 0 })
  })

  it('ends the commands waiting behind a cancelled one, and runs one asked for afterwards', async () => {
    const first = shell.run('sleep 3000')
    const second = shell.run('echo second > /tmp/second.txt')
    soon(() => shell.cancel())
    expect((await first).exitCode).toBe(STOPPED_EXIT_CODE)
    expect(await second).toMatchObject({ stdout: '', exitCode: STOPPED_EXIT_CODE })
    expect((await shell.run('ls /tmp')).stdout).not.toContain('second.txt')
  })

  it('still runs a task queued behind a cancelled command', async () => {
    const first = shell.run('sleep 3000')
    const task = shell.enqueue(() => Promise.resolve('ran'))
    soon(() => shell.cancel())
    expect((await first).exitCode).toBe(STOPPED_EXIT_CODE)
    expect(await task).toBe('ran')
  })

  it('keeps what a cancelled command had written, as a pending change', async () => {
    soon(() => shell.cancel())
    const result = await shell.run(`sed -i 's/counter := 1;/counter := 2;/' ${MAIN}; sleep 3000`)
    expect(result.exitCode).toBe(STOPPED_EXIT_CODE)
    expect(liveBody()).toBe('counter := 1;')
    expect((await overlay.textChanges()).map((change) => change.path)).toEqual([MAIN])
    expect((await shell.run(`cat ${MAIN}`)).stdout).toContain('counter := 2;')
  })

  it('stops a command that runs longer than the time limit', async () => {
    const limited = new AgentShell(new AgentOverlay(store), { timeLimitMs: 300 })
    const started = Date.now()
    const result = await limited.run('sleep 3000')
    expect(Date.now() - started).toBeLessThan(5000)
    expect(result.exitCode).toBe(STOPPED_EXIT_CODE)
    expect(result.stderr).toContain('ran longer than 300 ms and was stopped')
    expect((await limited.run('echo next')).stdout).toBe('next\n')
  })

  it('stops a loop that never ends', async () => {
    const limited = new AgentShell(new AgentOverlay(store), { timeLimitMs: 300 })
    const result = await limited.run('while true; do sleep 0.01; done')
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).not.toBe('')
    expect((await limited.run('echo next')).stdout).toBe('next\n')
  })

  it('stops waiting for an openplc command that is cancelled', async () => {
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => (release = resolve))
    const hang = defineCommand('hang', async () => {
      await held
      return { stdout: 'late\n', stderr: '', exitCode: 0 }
    })
    const custom = new AgentShell(new AgentOverlay(store), { customCommands: [hang] })
    soon(() => custom.cancel())
    const result = await custom.run('hang')
    expect(result.exitCode).toBe(STOPPED_EXIT_CODE)
    expect(result.stdout).toBe('')
    release()
    expect((await custom.run('echo next')).stdout).toBe('next\n')
  })

  it('hands the cancel to an openplc command, which records no change once it resumes', async () => {
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => (release = resolve))
    const cancellable = new AgentOverlay(store)
    const tree = { reconcile: () => held, sync: () => Promise.resolve() }
    const custom = new AgentShell(cancellable, { customCommands: [createOpenplcCommand(cancellable, tree)] })
    soon(() => custom.cancel())
    const result = await custom.run('openplc pou create Extra --type function-block --language st')
    expect(result.exitCode).toBe(STOPPED_EXIT_CODE)
    expect(result.stderr).toContain('the command was cancelled')
    release()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(cancellable.hasPending()).toBe(false)
    expect((await cancellable.shadowStore()).getState().project.data.pous.map((pou) => pou.name)).toEqual(['main'])
  })

  it('records the change of an openplc command that is not cancelled', async () => {
    const plain = new AgentOverlay(store)
    const tree = { reconcile: () => Promise.resolve(), sync: () => Promise.resolve() }
    const custom = new AgentShell(plain, { customCommands: [createOpenplcCommand(plain, tree)] })
    const result = await custom.run('openplc pou create Extra --type function-block --language st')
    expect(result.exitCode).toBe(0)
    expect(plain.hasPending()).toBe(true)
  })
})
