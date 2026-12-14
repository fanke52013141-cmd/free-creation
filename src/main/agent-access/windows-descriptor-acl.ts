import { spawnSync } from 'node:child_process'
import { closeSync, openSync, rmSync, writeFileSync } from 'node:fs'

const ACL_APPLY_FAILURE = 17
const script = `
$ErrorActionPreference = 'Stop'
$identity = $null
try {
  $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
  $sid = $identity.User
  $acl = [System.Security.AccessControl.FileSecurity]::new()
  $acl.SetOwner($sid)
  $acl.SetAccessRuleProtection($true, $false)
  $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
    $sid,
    [System.Security.AccessControl.FileSystemRights]::FullControl,
    [System.Security.AccessControl.AccessControlType]::Allow
  )
  $acl.AddAccessRule($rule)
  [System.IO.File]::SetAccessControl($env:CANVAS_AGENT_DESCRIPTOR_PATH, $acl)
} catch {
  exit ${ACL_APPLY_FAILURE}
} finally {
  if ($null -ne $identity) { $identity.Dispose() }
}
exit 0
`

type AclFailureCode =
  | 'WINDOWS_DESCRIPTOR_ACL_TIMEOUT'
  | 'WINDOWS_DESCRIPTOR_ACL_SPAWN'
  | 'WINDOWS_DESCRIPTOR_ACL_APPLY'
  | 'WINDOWS_DESCRIPTOR_ACL_PROCESS'

export class WindowsDescriptorAclError extends Error {
  constructor(readonly code: AclFailureCode) {
    // Keep the established startup error while retaining only an enumerated diagnostic cause.
    super('WINDOWS_DESCRIPTOR_ACL_FAILED', { cause: code })
  }
}

/**
 * The file is initially empty. Keep the original handle so credentials are
 * written only after the OS applied the owner-only ACL to the new file.
 */
export function writeWindowsDescriptor(filePath: string, contents: string): void {
  const fd = openSync(filePath, 'wx', 0o600)
  try {
    try {
      // Windows PowerShell 5.1 can use the installed .NET types directly. No
      // per-launch C# compilation or provider/module discovery is required.
      const result = spawnSync(
        'powershell.exe',
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          Buffer.from(script, 'utf16le').toString('base64')
        ],
        {
          env: { ...process.env, CANVAS_AGENT_DESCRIPTOR_PATH: filePath },
          timeout: 10_000,
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'ignore']
        }
      )
      if (result.error) {
        const error = result.error as NodeJS.ErrnoException
        throw new WindowsDescriptorAclError(
          error.code === 'ETIMEDOUT'
            ? 'WINDOWS_DESCRIPTOR_ACL_TIMEOUT'
            : 'WINDOWS_DESCRIPTOR_ACL_SPAWN'
        )
      }
      if (result.status !== 0) {
        throw new WindowsDescriptorAclError(
          result.status === ACL_APPLY_FAILURE
            ? 'WINDOWS_DESCRIPTOR_ACL_APPLY'
            : 'WINDOWS_DESCRIPTOR_ACL_PROCESS'
        )
      }
      writeFileSync(fd, contents)
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    try {
      rmSync(filePath, { force: true })
    } catch {
      // Cleanup failure never permits publication or changes the ACL failure reason.
    }
    throw error
  }
}
