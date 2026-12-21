import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { assertPortAvailable } from '../helpers/common.mjs'

const execFileAsync = promisify(execFile)
const packageRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const helperRoot = resolve(fileURLToPath(new URL('../helpers/plugin-manager-bundle', import.meta.url)))
const dshBin = process.env.DSH_TEST_BIN ?? 'dsh'
const versionProbe = spawnSync(dshBin, ['--version'], { encoding: 'utf8' })
const skipReason = versionProbe.status === 0 ? false : 'DSH CLI is not available'
const TARGET_BUNDLE = 'dsh-cooperation'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitUntil(predicate, { timeoutMs = 30_000, intervalMs = 100, label = 'condition' } = {}) {
  const started = Date.now()
  let lastError
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await predicate()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await delay(intervalMs)
  }
  throw new Error(`${label} timed out${lastError === undefined ? '' : `: ${lastError.message}`}`)
}

async function stopChild(child, exitPromise) {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([exitPromise, delay(5000)])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await Promise.race([exitPromise, delay(2000)])
  }
}

async function isPortBindable(port) {
  try {
    await assertPortAvailable('127.0.0.1', port)
    return true
  } catch {
    return false
  }
}

test('isolated plugin_manager tool disables, re-enables without auto-dial, and removes the collaboration bundle', {
  skip: skipReason,
  timeout: 120_000,
}, async (t) => {
  const tempHome = await mkdtemp(join(tmpdir(), 'dsh-review-collab-pm-'))
  const workDir = join(tempHome, 'work')
  const pluginStateDir = join(tempHome, 'plugin-state')
  const locatorDir = join(tempHome, 'test-locator')
  const runId = randomBytes(6).toString('hex')
  const sessionId = `pm-acceptance-${runId}`
  await mkdir(workDir, { recursive: true })
  const profile = 'pm-lifecycle-test'
  const statusPath = join(tempHome, 'pm-status.json')
  const configPath = join(tempHome, 'pm-config.json')
  const gates = { disabled: join(tempHome, 'gate-disabled'), enabled: join(tempHome, 'gate-enabled') }
  await writeFile(configPath, JSON.stringify({
    sessionId,
    statusPath,
    targetBundle: TARGET_BUNDLE,
    gates,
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
  delete env.REVIEW_PM_ACCEPTANCE_CONFIG
  const cliOptions = { env, cwd: packageRoot, maxBuffer: 16 * 1024 * 1024 }
  await execFileAsync(dshBin, ['--profile', profile, '--from-default-profile', 'web', '--dump-config'], cliOptions)
  await execFileAsync(dshBin, ['plugin', '--profile', profile, 'add', packageRoot, '--ignore-scripts'], cliOptions)
  await execFileAsync(dshBin, ['plugin', '--profile', profile, 'add', helperRoot, '--ignore-scripts'], cliOptions)
  await writeFile(join(tempHome, 'profiles', profile, 'cordis.patch.yml'), [
    '- id: dsh-cooperation',
    '  config:',
    `    stateDir: ${JSON.stringify(pluginStateDir)}`,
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
        REVIEW_PM_ACCEPTANCE_CONFIG: configPath,
      },
      cwd: workDir,
      // The Web startup line includes a temporary authentication token; never echo it.
      stdio: 'ignore',
    },
  )
  exitPromise = new Promise(resolveExit => child.once('exit', resolveExit))

  const readStatus = async () => {
    let status
    try {
      status = JSON.parse(await readFile(statusPath, 'utf8'))
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
    if (status.error !== null) throw new Error(`plugin-manager driver error: ${status.error}`)
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`isolated host exited before completing plugin-manager lifecycle (code=${String(child.exitCode)}, signal=${String(child.signalCode)})`)
    }
    return status
  }

  const disabledStatus = await waitUntil(async () => {
    const status = await readStatus()
    return status?.checkpoint === 'disabled' ? status : null
  }, { timeoutMs: 45_000, label: 'plugin_manager disable checkpoint' })
  assert.equal(disabledStatus.disableResult?.application, 'applied')
  assert.equal(disabledStatus.disabledToolsAbsent, true)
  assert.equal(disabledStatus.disabledSkillAbsent, true)
  assert.equal(disabledStatus.disabledNativeMessageAbsent, true)
  const readManaged = async () => JSON.parse(await readFile(join(pluginStateDir, 'managed.json'), 'utf8'))
  const managed = await readManaged()
  assert.equal(managed.version, 2)
  assert.deepEqual(managed.links, [])
  assert.deepEqual(managed.peers, {})
  const listenerPort = managed.listenerPort
  await waitUntil(() => isPortBindable(listenerPort), { timeoutMs: 12_000, label: 'collaboration listener release after plugin_manager disable' })
  await writeFile(gates.disabled, 'continue\n')

  const enabledStatus = await waitUntil(async () => {
    const status = await readStatus()
    return status?.checkpoint === 'enabled' ? status : null
  }, { timeoutMs: 45_000, label: 'plugin_manager enable checkpoint' })
  assert.equal(enabledStatus.enableResult?.application, 'applied')
  assert.equal(enabledStatus.enabledToolsVisible, true)
  assert.equal(enabledStatus.enabledSkillVisible, true)
  assert.equal(enabledStatus.enabledNativeMessageVisible, true)
  const enabledManaged = await readManaged()
  assert.deepEqual(enabledManaged.peers, {}, 're-enabled generic communication plugin must not auto-dial a peer')
  assert.equal(enabledManaged.listenerPort, listenerPort)
  assert.equal(await isPortBindable(listenerPort), false, 're-enabled plugin must bind its persisted managed listener')
  await writeFile(gates.enabled, 'continue\n')

  const removedStatus = await waitUntil(async () => {
    const status = await readStatus()
    return status?.done === true ? status : null
  }, { timeoutMs: 60_000, label: 'plugin_manager remove completion' })
  assert.equal(removedStatus.removeResult?.application, 'applied')
  assert.equal(removedStatus.removedToolsAbsent, true)
  assert.equal(removedStatus.removedSkillAbsent, true)
  assert.equal(removedStatus.removedNativeMessageAbsent, true)
  await waitUntil(() => isPortBindable(listenerPort), { timeoutMs: 12_000, label: 'collaboration listener release after plugin_manager remove' })

  await stopChild(child, exitPromise)
  assert.ok(child.exitCode !== null || child.signalCode !== null, 'isolated plugin-manager host must stop')
  await rm(tempHome, { recursive: true, force: true })
  assert.equal(existsSync(tempHome), false, 'plugin-manager acceptance temp directory must be removed')
})
