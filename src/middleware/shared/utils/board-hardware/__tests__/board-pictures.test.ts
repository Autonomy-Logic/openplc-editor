import { boardPictures } from '../board-pictures'

describe('boardPictures', () => {
  it('carries both pictures when the source declares them', () => {
    expect(boardPictures({ preview: 'runtime-v4.png', previewDark: 'runtime-v4-dark.png' })).toEqual({
      preview: 'runtime-v4.png',
      previewDark: 'runtime-v4-dark.png',
    })
  })

  it('leaves previewDark out when the source declares none', () => {
    expect(boardPictures({ preview: 'uno.png' })).toEqual({ preview: 'uno.png' })
  })

  it('ignores a malformed previewDark', () => {
    expect(boardPictures({ preview: 'board.png', previewDark: 42 })).toEqual({ preview: 'board.png' })
    expect(boardPictures({ preview: 'board.png', previewDark: '' })).toEqual({ preview: 'board.png' })
  })

  it('falls back to generic.png when preview is missing', () => {
    expect(boardPictures({})).toEqual({ preview: 'generic.png' })
  })
})
