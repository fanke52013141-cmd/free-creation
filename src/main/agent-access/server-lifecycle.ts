import type { LocalAccessServer } from './server'
import { WindowsDescriptorAclError } from './windows-descriptor-acl'

type AccessStartFailure =
  | { phase: 'descriptor-acl'; code: WindowsDescriptorAclError['code'] }
  | { phase: 'listen'; code: 'ACCESS_LISTEN_DENIED' }

/**
 * Authorization may change while the local server is binding. An invalidated
 * start must release its own listener before a newly authorized one can bind.
 * This only manages lifetime; startLocalAccessServer owns all license checks.
 */
export class LocalAccessLifecycle {
  private active: LocalAccessServer | null = null
  private starting: { generation: number; promise: Promise<void> } | null = null
  private generation = 0

  constructor(
    private readonly start: () => Promise<LocalAccessServer>,
    private readonly report: (ready: boolean, failure?: AccessStartFailure) => void
  ) {}

  enable(): Promise<void> {
    const generation = this.generation
    if (this.active) return Promise.resolve()
    if (this.starting?.generation === generation) return this.starting.promise
    const previous = this.starting?.promise
    const bind = async (): Promise<void> => {
      if (previous) await previous
      if (this.generation !== generation) return
      const server = await this.start()
      if (this.generation !== generation) {
        server.close()
        return
      }
      this.active = server
      this.report(true)
    }
    const promise = bind()
      .catch((error: unknown) => {
        if (this.generation !== generation) return
        if (error instanceof WindowsDescriptorAclError) {
          this.report(false, { phase: 'descriptor-acl', code: error.code })
        } else if (
          error &&
          typeof error === 'object' &&
          'syscall' in error &&
          error.syscall === 'listen' &&
          'code' in error &&
          (error.code === 'EPERM' || error.code === 'EACCES')
        ) {
          // Never forward the error message, endpoint, profile or OS path.
          this.report(false, { phase: 'listen', code: 'ACCESS_LISTEN_DENIED' })
        } else this.report(false)
      })
      .finally(() => {
        if (this.starting?.generation === generation) this.starting = null
      })
    this.starting = { generation, promise }
    return promise
  }

  disable(): void {
    this.generation++
    const server = this.active
    this.active = null
    server?.close()
  }
}
