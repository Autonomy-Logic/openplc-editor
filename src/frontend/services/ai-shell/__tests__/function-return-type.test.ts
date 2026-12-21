// @vitest-environment node
import { createTestStore } from '@root/frontend/store/testing'

import { AgentShell } from '../agent-shell'
import { AgentOverlay } from '../overlay'

describe('the return type of a function written as text', () => {
  it.each(['st', 'il'])('is taken from the header of a .%s file', async (language) => {
    const shell = new AgentShell(new AgentOverlay(createTestStore()))
    const path = `/project/pous/functions/Half.${language}`
    const body = language === 'st' ? 'Half := X / 2.0;' : 'LD X\nDIV 2.0\nST Half'
    await shell.run(`openplc pou create Half --type function --language ${language}`)
    const write = await shell.run(
      `cat > ${path} <<'EOF'\nFUNCTION Half : REAL\n  VAR_INPUT\n    X : REAL;\n  END_VAR\n\n${body}\n\nEND_FUNCTION\nEOF`,
    )
    expect(write.stderr).toBe('')
    expect((await shell.run(`head -1 ${path}`)).stdout.trim()).toBe('FUNCTION Half : REAL')
  })
})
