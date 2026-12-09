/**
 * Thrown when a project breaks a rule that refuses the whole project, before anything reaches the store; its message
 * is the description of the open's fail toast.
 */
export class ProjectRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProjectRefusedError'
  }
}
