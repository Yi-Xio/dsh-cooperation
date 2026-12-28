import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { waitFor } from '../helpers/common.mjs'

const execFileAsync = promisify(execFile)
const packageRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const helperRoot = resolve(fileURLToPath(new URL('../helpers/session-control-bundle', import.meta.url)))
const fakeSshSource = resolve(fileURLToPath(new URL('../helpers/fake-ssh-managed.mjs', import.meta.url)))
const dshBin = process.env.DSH_TEST_BIN ?? 'dsh'
const legacyTargetCommit = '9084424bd37fa48fd74f37a52d55a21231cb3eef'
const versionProbe = spawnSync(dshBin, ['--version'], { encoding: 'utf8' })
const skipReason = versionProbe.status === 0 ? false : 'DSH CLI or git is not available'

const delay = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms))

async function stopChild(child, exitPromise) {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([exitPromise, delay(6000)])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await Promise.race([exitPromise, delay(2000)])
  }
}

test('a new source reports an old target plugin as unsupported for remote inspect, rename, and create without creating or changing a Session', {
  skip: skipReason,
  timeout: 120_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-control-unsupported-'))
  const oldPackage = join(root, 'old-package')
  const archive = join(root, 'old.tar')
  await mkdir(oldPackage, { recursive: true })
  await execFileAsync('git', ['archive', '--format=tar', '-o', archive, legacyTargetCommit], { cwd: packageRoot })
  await execFileAsync('tar', ['-xf', archive, '-C', oldPackage])
  const legacyManifestPath = join(oldPackage, 'package.json')
  const legacyManifest = JSON.parse(await readFile(legacyManifestPath, 'utf8'))
  const currentManifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
  // The archived bundle predates the current tested version range; its protocol fixture must load on every runtime under test.
  legacyManifest.engines = { ...legacyManifest.engines, dsh: currentManifest.engines.dsh }
  await writeFile(legacyManifestPath, JSON.stringify(legacyManifest, null, 2) + '\n')
  await symlink(join(packageRoot, 'node_modules'), join(oldPackage, 'node_modules'), 'dir')
  const sourceHome = join(root, 'source-home')
  const targetHome = join(root, 'target-home')
  const sourceLocator = join(root, 'source-locator')
  const targetLocator = join(root, 'target-locator')
  const binDir = join(root, 'bin')
  const sourceWork = join(root, 'source-work')
  const targetWork = join(root, 'target-work')
  for (const dir of [sourceHome, targetHome, binDir, sourceWork, targetWork]) await mkdir(dir, { recursive: true })
  const hostAlias = `session-control-old-${randomBytes(4).toString('hex')}`
  await writeFile(join(binDir, 'ssh'), (await readFile(fakeSshSource, 'utf8'))
    .replace('__EXPECTED_HOST__', hostAlias)
    .replace('__REMOTE_HOME__', targetHome))
  await chmod(join(binDir, 'ssh'), 0o755)
  const runId = randomBytes(5).toString('hex')
  const sourceStatusPath = join(root, 'source-status.json')
  const sourceConfigPath = join(root, 'source.json')
  await writeFile(sourceConfigPath, JSON.stringify({
    scenario: 'unsupported-source',
    statusPath: sourceStatusPath,
    host: hostAlias,
    callerSessionId: `sc-old-source-${runId}`,
    remoteIdleSessionId: `sc-old-target-${runId}`,
  }))

  let targetChild
  let targetExit
  let targetStderr = ''
  let sourceChild
  let sourceExit
  t.after(async () => {
    await stopChild(sourceChild, sourceExit)
    await stopChild(targetChild, targetExit)
    await rm(root, { recursive: true, force: true })
  })
  const PATH = `${binDir}:${process.env.PATH ?? ''}`
  const cleanEnv = (home) => {
    const env = { ...process.env, DSH_HOME: home, PATH }
    delete env.DSH_PROFILE
    delete env.DSH_PROFILE_DIR
    delete env.DSH_WEB_URL
    delete env.DSH_REVIEW_COLLAB_TEST_SSH_COMMAND
    delete env.DSH_REVIEW_COLLAB_TEST_REMOTE_STATE_DIR
    delete env.DSH_REVIEW_COLLAB_TEST_REMOTE_LOCATOR_DIR
    delete env.DSH_SESSION_CONTROL_TEST_CONFIG
    return env
  }
  for (const [home, work, source] of [[targetHome, targetWork, oldPackage], [sourceHome, sourceWork, packageRoot]]) {
    const options = { env: cleanEnv(home), cwd: work, maxBuffer: 16 * 1024 * 1024 }
    await execFileAsync(dshBin, ['--profile', 'session-control-version-test', '--from-default-profile', 'web', '--dump-config'], options)
    await execFileAsync(dshBin, ['plugin', '--profile', 'session-control-version-test', 'add', source, '--ignore-scripts'], options)
    if (source === packageRoot) {
      await execFileAsync(dshBin, ['plugin', '--profile', 'session-control-version-test', 'add', helperRoot, '--ignore-scripts'], options)
    }
  }
  targetChild = spawn(dshBin, ['--profile', 'session-control-version-test', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    env: { ...cleanEnv(targetHome), DSH_REVIEW_COLLAB_TEST_LOCATOR_DIR: targetLocator }, cwd: targetWork, stdio: ['ignore', 'ignore', 'pipe'],
  })
  targetChild.stderr.on('data', (chunk) => {
    if (targetStderr.length < 4000) targetStderr += chunk.toString('utf8').slice(0, 4000 - targetStderr.length)
  })
  targetExit = new Promise(resolveExit => targetChild.once('exit', resolveExit))
  let targetReady = false
  try {
    await waitFor(async () => {
      if (targetChild.exitCode !== null) return true
      try {
        const managed = JSON.parse(await readFile(join(targetHome, 'data', 'dsh-cooperation', 'managed.json'), 'utf8'))
        targetReady = typeof managed.controlPort === 'number' && managed.controlPort > 0
        return targetReady
      } catch {
        return false
      }
    }, { timeoutMs: 30_000, intervalMs: 100 })
  } catch {
    // Reported below with bounded stderr.
  }
  assert.equal(targetReady, true, `old target plugin did not become ready (exit ${String(targetChild.exitCode)}): ${targetStderr.slice(-1200)}`)
  sourceChild = spawn(dshBin, ['--profile', 'session-control-version-test', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    env: {
      ...cleanEnv(sourceHome),
      DSH_REVIEW_COLLAB_TEST_LOCATOR_DIR: sourceLocator,
      DSH_REVIEW_COLLAB_TEST_REMOTE_LOCATOR_DIR: targetLocator,
      DSH_SESSION_CONTROL_TEST_CONFIG: sourceConfigPath,
    },
    cwd: sourceWork,
    stdio: 'ignore',
  })
  sourceExit = new Promise(resolveExit => sourceChild.once('exit', resolveExit))
  let status = null
  try {
    await waitFor(async () => {
      if (sourceChild.exitCode !== null) return true
      try {
        status = JSON.parse(await readFile(sourceStatusPath, 'utf8'))
        return status.done === true || status.error !== null
      } catch {
        return false
      }
    }, { timeoutMs: 60_000, intervalMs: 120 })
  } catch {
    // Reported below.
  }
  status ??= await readFile(sourceStatusPath, 'utf8').then(JSON.parse).catch(() => null)
  assert.ok(status !== null, `unsupported-version driver produced no status (exit ${String(sourceChild.exitCode)})`)
  assert.equal(status.error, null)
  assert.equal(status.done, true)
  assert.equal(status.observations.inspect.ok, false)
  assert.equal(status.observations.inspect.code, 'REMOTE_UNSUPPORTED')
  assert.match(status.observations.inspect.message, /does not support Session control|update the plugin/i)
  assert.equal(status.observations.rename.ok, false)
  assert.equal(status.observations.rename.code, 'REMOTE_UNSUPPORTED')
  const created = status.observations.create
  assert.equal(created.ok, true)
  assert.equal(created.value.stages.create.status, 'not_run')
  assert.equal(created.value.stages.create.code, 'REMOTE_UNSUPPORTED')
  assert.equal(created.value.stages.title.status, 'not_run')
  assert.equal(created.value.stages.link.status, 'not_run')
  assert.equal(created.value.stages.prompt.status, 'not_run')
  assert.equal(created.value.target, undefined)
  await stopChild(sourceChild, sourceExit)
  await stopChild(targetChild, targetExit)
})
