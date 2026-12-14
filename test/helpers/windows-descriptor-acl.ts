import { spawnSync, type SpawnSyncReturns } from 'node:child_process'

// Read the published file, not the writer's in-memory ACL. Windows PowerShell's
// Get-Acl depends on the FileSystem provider and module discovery in the parent
// shell. Query the owner and DACL directly, without translating account names.
const probe = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
using System.Security.AccessControl;
using System.Security.Principal;

public static class DescriptorAclProbe {
    public static string Check(string path) {
        var acl = new FileSecurity(path, AccessControlSections.Owner | AccessControlSections.Access);
        using (var identity = WindowsIdentity.GetCurrent()) {
            var user = identity.User;
            if (user == null || !user.Equals(acl.GetOwner(typeof(SecurityIdentifier)))) return "OWNER";
            if (!acl.AreAccessRulesProtected) return "UNPROTECTED";
            var rules = acl.GetAccessRules(true, true, typeof(SecurityIdentifier));
            if (rules.Count != 1) return "RULE_COUNT";
            var rule = (FileSystemAccessRule)rules[0];
            if (rule.IsInherited) return "INHERITED";
            if (!user.Equals(rule.IdentityReference)) return "PRINCIPAL";
            if (rule.FileSystemRights != FileSystemRights.FullControl) return "RIGHTS";
            if (rule.AccessControlType != AccessControlType.Allow) return "NOT_ALLOW";
            return "VERIFIED";
        }
    }
}
'@
} catch { exit 2 }
try {
  $result = [DescriptorAclProbe]::Check($env:CANVAS_TEST_DESCRIPTOR)
} catch { exit 3 }
[Console]::Out.WriteLine($result)
if ($result -ne 'VERIFIED') { exit 1 }
exit 0
`

// A successful exit without our explicit attestation is not a pass. Never
// include the child error, command line, raw streams, path or SID in a failure.
export function checkAclProbe(
  result: Pick<SpawnSyncReturns<string>, 'status' | 'stdout' | 'error'>
): void {
  const fail = (code: string): never => {
    throw new Error('WINDOWS_ACL:' + code)
  }
  if (result.error)
    fail((result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT' ? 'TIMEOUT' : 'SPAWN')
  if (result.status === 2) fail('COMPILE')
  if (result.status === 3) fail('READ')
  const value = result.stdout?.trim()
  if (result.status === 0 && value === 'VERIFIED') return
  if (/^(OWNER|UNPROTECTED|RULE_COUNT|INHERITED|PRINCIPAL|RIGHTS|NOT_ALLOW)$/.test(value))
    fail(value)
  fail(result.status === 0 ? 'BAD_OUTPUT' : 'PROCESS')
}

export function checkWindowsDescriptor(path: string): void {
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(probe, 'utf16le').toString('base64')
    ],
    {
      env: { ...process.env, CANVAS_TEST_DESCRIPTOR: path },
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    }
  )
  checkAclProbe(result)
}
