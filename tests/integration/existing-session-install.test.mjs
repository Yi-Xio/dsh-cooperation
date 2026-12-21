import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const packageRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const helperRoot = resolve(fileURLToPath(new URL('../helpers/existing-session-install-bundle', import.meta.url)))
const dshBin = process.env.DSH_TEST_BIN ?? 'dsh'
const versionProbe = spawnSync(dshBin, ['--version'], { encoding: 'utf8' })
const skipReason = versionProbe.status === 0 ? false : 'DSH CLI is not available'

const delay = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms))

async function stopChild(child, exitPromise) {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([exitPromise, delay(5000)])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await Promise.race([exitPromise, delay(2000)])
  }
}

test('installing the bundle through plugin_manager makes native messaging visible to existing Sessions without restart', {
  skip: skipReason,
  timeout: 90_000,
}, async (t) => {
  const tempHome = await mkdtemp(join(tmpdir(), 'dsh-existing-session-install-'))
  const workDir = join(tempHome, 'work')
  const locatorDir = join(tempHome, 'test-locator')
  const profile = 'existing-session-install-test'
  const statusPath = join(tempHome, 'status.json')
  const configPath = join(tempHome, 'config.json')
  const marker = 'EXISTING_SESSION_NATIVE_MESSAGE_4f2c'
  await mkdir(workDir, { recursive: true })
  await mkdir(locatorDir, { recursive: true })
  await writeFile(configPath, JSON.stringify({
    sessionA: 'existing-session-a-before-install',
    sessionB: 'existing-session-b-before-install',
    installTarget: packageRoot,
    statusPath,
    marker,
  }, null, 2))

  let child
  let exitPromise
  t.after(async () => {
    if (child !== undefined) await stopChild(child, exitPromise)
    await rm(tempHome, { recursive: true, force: true })
  })

  const env = { ...process.env, DSH_HOME: tempHome }
  delete env.DSH_PROFILE
  delete env.DSH_PROFILE_DIR
  delete env.DSH_WEB_URL
  delete env.REVIEW_EXISTING_INSTALL_CONFIG
  const commandOptions = { env, cwd: packageRoot, maxBuffer: 16 * 1024 * 1024 }
  await execFileAsync(dshBin, ['--profile', profile, '--from-default-profile', 'web', '--dump-config'], commandOptions)
  await execFileAsync(dshBin, ['plugin', '--profile', profile, 'add', helperRoot, '--ignore-scripts'], commandOptions)
  await writeFile(join(tempHome, 'profiles', profile, 'cordis.patch.yml'), [
    '- id: tool-plugin-manager',
    '  disabled: false',
    '',
  ].join('\n'), { mode: 0o600 })

  child = spawn(
    dshBin,
    ['--profile', profile, '--host', '127.0.0.1', '--port', '0', '--no-open'],
    {
      env: {
        ...env,
        DSH_PERMISSION_MODE: 'danger-full-access',
        DSH_REVIEW_COLLAB_TEST_LOCATOR_DIR: locatorDir,
        REVIEW_EXISTING_INSTALL_CONFIG: configPath,
      },
      cwd: workDir,
      // Startup may contain a temporary authentication token; never echo host output.
      stdio: 'ignore',
    },
  )
  exitPromise = new Promise(resolveExit => child.once('exit', (code, signal) => resolveExit({ code, signal })))
  let exitInfo = null
  exitPromise.then(value => { exitInfo = value })

  let status = null
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    try {
      status = JSON.parse(await readFile(statusPath, 'utf8'))
      if (status.done === true || status.error !== null) break
    } catch { /* status not written yet */ }
    if (exitInfo !== null) break
    await delay(100)
  }
  assert.ok(status !== null, `isolated host produced no status (exit ${JSON.stringify(exitInfo)})`)
  assert.equal(status.error, null, `existing-session install probe failed: ${String(status.error)}`)
  assert.equal(status.done, true, `existing-session install probe did not complete: ${JSON.stringify(status)}`)

  assert.deepEqual(status.baseline, {
    globalNativeMessage: false,
    existingANativeMessage: false,
    existingBNativeMessage: false,
    existingARemoteSend: false,
  })
  assert.equal(status.installResult?.application, 'applied')
  assert.equal(status.installResult?.changed, true)
  assert.equal(status.installResult?.bundle, 'dsh-cooperation')
  assert.equal(status.installResult?.restartReason, null)
  assert.equal(status.afterInstall?.existingANativeMessage, true, 'existing A must immediately see session_send_message')
  assert.equal(status.afterInstall?.existingBNativeMessage, true, 'existing B must immediately see session_send_message')
  assert.equal(status.afterInstall?.includesNativeMessageInRequest, true, 'existing A next model request must include the newly enabled tool')
  assert.equal(status.afterInstall?.existingARemoteSend, true, 'existing A must also see the collaboration remote tools')
  assert.equal(status.aSendAttempted, true)
  assert.equal(status.aSendSucceeded, true, 'existing A must be able to invoke the newly enabled native tool')
  assert.equal(typeof status.aSendMessageId, 'string')
  assert.equal(status.bReceived, true, 'existing B must be woken by the native message from existing A')
  assert.equal(status.bModelRequests.some(request => request.receivedMarker && request.includesNativeMessage), true)
  assert.equal(status.finalVisibility?.existingANativeMessage, true)
  assert.equal(status.finalVisibility?.existingBNativeMessage, true)

  await stopChild(child, exitPromise)
  assert.ok(child.exitCode !== null || child.signalCode !== null, 'isolated host must stop')
  await rm(tempHome, { recursive: true, force: true })
  assert.equal(existsSync(tempHome), false, 'isolated existing-session test directory must be removed')
})
