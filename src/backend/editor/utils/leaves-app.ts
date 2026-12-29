/**
 * True when navigating the main window from `appUrl` to `toUrl` would leave the app: another origin, or, for the
 * packaged app's `file:` page, any other file. A URL that cannot be read leaves.
 */
export function leavesApp(appUrl: string, toUrl: string): boolean {
  try {
    const app = new URL(appUrl)
    const to = new URL(toUrl)
    if (to.protocol !== app.protocol) return true
    return app.protocol === 'file:' ? to.pathname !== app.pathname : to.host !== app.host
  } catch {
    return true
  }
}
