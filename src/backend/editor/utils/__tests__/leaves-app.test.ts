import { describe, expect, it } from '@jest/globals'

import { leavesApp } from '../leaves-app'

describe('leavesApp', () => {
  const dev = 'http://localhost:1212/index.html'
  const packaged = 'file:///Applications/OpenPLC%20Editor.app/Contents/Resources/app.asar/dist/renderer/index.html'

  it('lets the development page reload and move within its own origin', () => {
    expect(leavesApp(dev, 'http://localhost:1212/index.html')).toBe(false)
    expect(leavesApp(dev, 'http://localhost:1212/index.html?reload=1#top')).toBe(false)
  })

  it('lets the packaged page reload, with a query or a fragment', () => {
    expect(leavesApp(packaged, packaged)).toBe(false)
    expect(leavesApp(packaged, `${packaged}?x=1#y`)).toBe(false)
  })

  it('refuses a link to a web page from either', () => {
    expect(leavesApp(dev, 'https://example.com/?d=secret')).toBe(true)
    expect(leavesApp(dev, 'http://localhost:9999/')).toBe(true)
    expect(leavesApp(dev, 'http://example.com:1212/index.html')).toBe(true)
    expect(leavesApp(packaged, 'https://example.com/')).toBe(true)
  })

  it('refuses another file and another scheme', () => {
    expect(leavesApp(packaged, 'file:///etc/passwd')).toBe(true)
    expect(leavesApp(dev, 'file:///etc/passwd')).toBe(true)
    expect(leavesApp(dev, 'javascript:alert(1)')).toBe(true)
    expect(leavesApp(packaged, 'data:text/html,<p>x</p>')).toBe(true)
  })

  it('refuses what is not a URL', () => {
    expect(leavesApp(dev, 'not a url')).toBe(true)
    expect(leavesApp('', dev)).toBe(true)
  })
})
