// Real-host vault key-file probe (v0.5.0 hardening).
// Creates a real key file with createFileVaultKeyProvider(), lets it generate and restrict the
// key with the OS facilities, then independently inspects the resulting ACL with icacls.
// Usage: node scripts/probe-real-host-vault.mjs
// Output is a JSON report that never contains the key material.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createFileVaultKeyProvider } from '../lib/security-hardening-vault.js'

const workspace = mkdtempSync(join(tmpdir(), 'agentteams-vault-key-probe-'))
const keyFile = join(workspace, 'operator', 'vault.key')
const account = `${process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\` : ''}${process.env.USERNAME ?? userInfo().username}`
const report = {
  probe: 'real-host-vault-key-file',
  platform: process.platform,
  expectedAccount: account,
  keyCreated: false, keyBytes: 0, keyFileIsHex64: false, keyFileMode: null, keyFileMatchesReturnedKey: false,
  icaclsExitCode: null, aceLines: [], onlyExpectedAccount: false, inheritedAcesPresent: false,
  verdict: 'unverified',
  honestyNotes: [
    'The key is generated and restricted through the real createFileVaultKeyProvider using the OS icacls binary; no mock or stub is involved.',
    'The ACL is verified by reading icacls output. This probe does not attempt a read as a different Windows principal, so it does not claim an access-denial measurement.',
    'The temporary key directory is removed at the end; the key value is never printed.'
  ]
}
try {
  if (process.platform !== 'win32') { report.verdict = 'not_windows'; throw new Error('this probe targets Windows icacls evidence only') }
  const provider = createFileVaultKeyProvider({ keyFile, aclTimeoutMs: 15000 })
  const key = provider.getKey()
  report.keyCreated = existsSync(keyFile)
  report.keyBytes = key.length
  const text = readFileSync(keyFile, 'utf8')
  report.keyFileIsHex64 = /^[0-9a-f]{64}\n?$/i.test(text)
  report.keyFileMatchesReturnedKey = Buffer.from(text.trim(), 'hex').equals(key)
  report.keyFileMode = (statSync(keyFile).mode & 0o777).toString(8)
  const inspected = spawnSync('icacls', [keyFile], { encoding: 'utf8', timeout: 15000, windowsHide: true })
  report.icaclsExitCode = inspected.status
  if (inspected.error) report.icaclsError = String(inspected.error.message).slice(0, 200)
  const lines = String(inspected.stdout ?? '').split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
  const aces = lines.filter(line => /:[^:]*\([^)]*\)\s*$/.test(line) && !/^Successfully processed/i.test(line))
  report.aceLines = aces
  const lower = account.toLowerCase()
  // icacls prints the file path and the first ACE on the same line: `<path> DOMAIN\user:(F)`.
  // Strip the echoed path, then require every parsed ACE to name only the expected account.
  const prefix = keyFile.toLowerCase()
  const parsedAces = aces.map(ace => {
    let rest = ace
    if (rest.toLowerCase().startsWith(prefix)) rest = rest.slice(keyFile.length).trim()
    const match = /^(.+?):((?:\([^)]*\))+)$/.exec(rest)
    return match ? { principal: match[1].trim(), flags: match[2] } : null
  })
  report.onlyExpectedAccount = parsedAces.length > 0 && parsedAces.every(ace => ace !== null && ace.principal.toLowerCase() === lower)
  report.inheritedAcesPresent = parsedAces.some(ace => ace !== null && /\(I\)/i.test(ace.flags))
  report.providerKeyId = provider.keyId
  report.keyFileSource = provider.source.replace(keyFile, '<temp>/operator/vault.key')
  report.verdict = inspected.status === 0 && report.keyBytes === 32 && report.keyFileIsHex64 && report.keyFileMatchesReturnedKey && report.onlyExpectedAccount && !report.inheritedAcesPresent ? 'verified_acl_restricted_to_current_user' : 'failed'
} catch (error) {
  report.error = String(error?.message ?? error).slice(0, 300)
} finally {
  try { rmSync(workspace, { recursive: true, force: true }) } catch {}
}
console.log(JSON.stringify(report, null, 2))
if (report.verdict !== 'verified_acl_restricted_to_current_user') process.exitCode = 1
