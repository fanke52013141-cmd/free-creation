import { createServer } from 'node:net'
import { isAbsolute, join } from 'node:path'

function deniedUnixListen(error: unknown, expectedPath?: string): boolean {
  const e = error as (NodeJS.ErrnoException & { address?: unknown; port?: unknown }) | null
  return (
    e?.code === 'EPERM' &&
    e.syscall === 'listen' &&
    e.port === -1 &&
    typeof e.address === 'string' &&
    isAbsolute(e.address) &&
    e.address.endsWith('.sock') &&
    (expectedPath === undefined || e.address === expectedPath)
  )
}

// The control contains no application data or protocol. Its path is inside the
// test's private temporary directory; close() removes a successfully bound socket.
function listenControl(path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy())
    server.once('error', reject)
    server.listen(path, () => server.close((error) => (error ? reject(error) : resolve())))
  })
}

// Never turn a failed native test into a skip or a pass. Only diagnose a Linux
// AF_UNIX denial reproduced independently; all other errors retain their identity.
export async function rethrowNativeListenFailure(
  error: unknown,
  directory: string,
  probe = listenControl,
  platform: NodeJS.Platform = process.platform
): Promise<never> {
  if (platform !== 'linux' || !deniedUnixListen(error)) throw error
  const path = join(directory, 'control.sock')
  // Do not risk truncating a pathname beyond Linux sockaddr_un.sun_path.
  if (!isAbsolute(path) || Buffer.byteLength(path) > 107) throw error
  try {
    await probe(path)
  } catch (control) {
    if (deniedUnixListen(control, path)) {
      throw new Error(
        '[NATIVE_IPC_ENV_BLOCKED] AF_UNIX listen EPERM reproduced by an independent Node listener. ' +
          'Native IPC is unverified. Rerun test/local-agent-access.test.ts with local sockets permitted.',
        { cause: error }
      )
    }
  }
  throw error
}
