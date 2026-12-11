import { useDevice } from '@root/middleware/shared/providers/platform-context'
import type { BoardPictures } from '@root/middleware/shared/utils/board-hardware/board-pictures'
import { useCallback, useEffect, useState } from 'react'

import { useOpenPLCStore } from '../store'
import { targetPictureName } from '../utils/target-picture'

export interface TargetPicture {
  /** URL of the picture to show; empty until the first one resolves. */
  src: string
  /** For the `<img>` `onError`: a dark picture that fails to load is replaced by the light one. */
  onError: () => void
}

/** Resolves a target's picture for the current theme, falling back to the light one when the dark one fails. */
export function useTargetPicture(pictures: BoardPictures, packagePath?: string): TargetPicture {
  const device = useDevice()
  const isDarkTheme = useOpenPLCStore((state) => state.workspace.systemConfigs.shouldUseDarkMode)
  const [src, setSrc] = useState('')
  const [darkFailedFor, setDarkFailedFor] = useState<string | null>(null)

  const pictureKey = `${packagePath ?? ''}:${pictures.preview}`
  const showsDarkPicture = isDarkTheme && darkFailedFor !== pictureKey
  const pictureName = targetPictureName(pictures, showsDarkPicture)

  const onError = useCallback(() => {
    if (showsDarkPicture) setDarkFailedFor(pictureKey)
  }, [showsDarkPicture, pictureKey])

  useEffect(() => {
    let stale = false
    const load = async (): Promise<void> => {
      try {
        const imagePath = await device.getPreviewImage(pictureName, packagePath)
        if (!stale) setSrc(imagePath)
      } catch {
        if (!stale) onError()
      }
    }
    void load()
    return () => {
      stale = true
    }
  }, [device, pictureName, packagePath, onError])

  return { src, onError }
}
