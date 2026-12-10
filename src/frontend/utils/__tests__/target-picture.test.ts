import { PLAIN_VPLC_PICTURES, targetPictureName } from '../target-picture'

describe('targetPictureName', () => {
  it('returns the dark picture in the dark theme when one is declared', () => {
    expect(targetPictureName({ preview: 'simulator.png', previewDark: 'simulator-dark.png' }, true)).toBe(
      'simulator-dark.png',
    )
  })

  it('returns the single picture in the light theme', () => {
    expect(targetPictureName({ preview: 'simulator.png', previewDark: 'simulator-dark.png' }, false)).toBe(
      'simulator.png',
    )
  })

  it('returns the single picture in the dark theme when no dark picture is declared', () => {
    expect(targetPictureName({ preview: 'uno.png' }, true)).toBe('uno.png')
  })

  it('names the plain vPLC pictures', () => {
    expect(targetPictureName(PLAIN_VPLC_PICTURES, false)).toBe('vplc.png')
    expect(targetPictureName(PLAIN_VPLC_PICTURES, true)).toBe('vplc-dark.png')
  })
})
