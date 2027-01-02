import type { ElectronApplication } from '@playwright/test'

/** Gives the main window the size OPENPLC_E2E_WINDOW names (`1920x1080`), for screenshots of a known size. */
export async function sizeWindowFromEnv(app: ElectronApplication): Promise<void> {
  const size = /^(\d+)x(\d+)$/.exec(process.env.OPENPLC_E2E_WINDOW ?? '')
  if (!size) return
  await app.evaluate(
    ({ BrowserWindow }, [width, height]) => {
      const win = BrowserWindow.getAllWindows().find((b) => b.webContents.getURL().includes('index.html'))
      if (win?.isMaximized()) win.unmaximize()
      win?.setFullScreen(false)
      win?.setSize(width, height)
    },
    [Number(size[1]), Number(size[2])],
  )
}
