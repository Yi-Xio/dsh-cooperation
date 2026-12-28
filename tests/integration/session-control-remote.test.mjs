import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile, chmod } from 'node:fs/promises'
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
const versionProbe = spawnSync(dshBin, ['--version'], { encoding: 'utf8' })
const skipReason = versionProbe.status === 0 ? false : 'DSH CLI is not available'

const delay = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms))

async function stopChild(child, exitPromise) {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([exitPromise, delay(7000)])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await Promise.race([exitPromise, delay(2000)])
  }
}

function killOrphansFor(binDir) {
  const probe = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
  if (probe.status !== 0) return
  for (const line of probe.stdout.split('\n')) {
    if (!line.includes(binDir)) continue
    const match = /^\s*(\d+)\s+/.exec(line)
    if (match !== null) {
      try { process.kill(Number(match[1]), 'SIGKILL') } catch { /* already exited */ }
    }
  }
}

for (const faultStage of [undefined, 'create', 'invite']) {
test(`SSH control inspects and renames remote ordinary Sessions and creates a prompted, auto-linked child${faultStage === undefined ? '' : ` after a lost ${faultStage} response and explicit operation retry`}`, {
  skip: skipReason,
  timeout: 150_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-control-remote-'))
  const sourceHome = join(root, 'source-home')
  const targetHome = join(root, 'target-home')
  const sourceLocator = join(root, 'source-locator')
  const targetLocator = join(root, 'target-locator')
  const binDir = join(root, 'bin')
  const sourceWork = join(root, 'source-work')
  const targetWork = join(root, 'target-work')
  const dropState = join(root, 'drop-state')
  for (const dir of [sourceHome, targetHome, binDir, sourceWork, targetWork, dropState]) await mkdir(dir, { recursive: true })
  const hostAlias = `session-control-peer-${randomBytes(4).toString('hex')}`
  await writeFile(join(binDir, 'ssh'), (await readFile(fakeSshSource, 'utf8'))
    .replace('__EXPECTED_HOST__', hostAlias)
    .replace('__REMOTE_HOME__', targetHome))
  await chmod(join(binDir, 'ssh'), 0o755)

  const runId = randomBytes(5).toString('hex')
  const ids = {
    sourceCaller: `sc-source-caller-${runId}`,
    remoteIdle: `sc-remote-idle-${runId}`,
    remoteCold: `sc-remote-cold-${runId}`,
  }
  const markers = {
    prompt: `REMOTE_INITIAL_PROMPT_${runId}`,
    reply: `REMOTE_CHILD_REPLY_${runId}`,
  }
  const targetConfigPath = join(root, 'target.json')
  const targetStatusPath = join(root, 'target-status.json')
  const sourceConfigPath = join(root, 'source.json')
  const sourceStatusPath = join(root, 'source-status.json')
  await writeFile(targetConfigPath, JSON.stringify({
    scenario: 'host',
    statusPath: targetStatusPath,
    promptMarker: markers.prompt,
    replyMarker: markers.reply,
    seed: [
      { id: ids.remoteIdle },
      { id: ids.remoteCold, prompt: 'remote cold seed turn', cold: true },
    ],
  }, null, 2))
  await writeFile(sourceConfigPath, JSON.stringify({
    scenario: 'remote-source',
    statusPath: sourceStatusPath,
    targetStatusPath,
    host: hostAlias,
    callerSessionId: ids.sourceCaller,
    remoteIdleSessionId: ids.remoteIdle,
    remoteColdSessionId: ids.remoteCold,
    promptMarker: markers.prompt,
    replyMarker: markers.reply,
    ...(faultStage === undefined ? {} : { faultStage }),
  }, null, 2))

  let targetChild
  let targetExit
  let sourceChild
  let sourceExit
  t.after(async () => {
    await stopChild(sourceChild, sourceExit)
    await stopChild(targetChild, targetExit)
    killOrphansFor(binDir)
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
    delete env.DSH_TEST_FAKE_SSH_DROP_ONCE
    delete env.DSH_TEST_FAKE_SSH_DROP_STATE
    return env
  }
  const sourceEnv = { ...cleanEnv(sourceHome), DSH_REVIEW_COLLAB_TEST_LOCATOR_DIR: sourceLocator, DSH_REVIEW_COLLAB_TEST_REMOTE_LOCATOR_DIR: targetLocator }
  const targetEnv = { ...cleanEnv(targetHome), DSH_REVIEW_COLLAB_TEST_LOCATOR_DIR: targetLocator }

  for (const [home, env, work] of [[targetHome, cleanEnv(targetHome), targetWork], [sourceHome, cleanEnv(sourceHome), sourceWork]]) {
    const options = { env, cwd: work, maxBuffer: 16 * 1024 * 1024 }
    await execFileAsync(dshBin, ['--profile', 'session-control-remote-test', '--from-default-profile', 'web', '--dump-config'], options)
    await execFileAsync(dshBin, ['plugin', '--profile', 'session-control-remote-test', 'add', packageRoot, '--ignore-scripts'], options)
    await execFileAsync(dshBin, ['plugin', '--profile', 'session-control-remote-test', 'add', helperRoot, '--ignore-scripts'], options)
  }

  targetChild = spawn(dshBin, ['--profile', 'session-control-remote-test', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    env: { ...targetEnv, DSH_SESSION_CONTROL_TEST_CONFIG: targetConfigPath }, cwd: targetWork, stdio: 'ignore',
  })
  targetExit = new Promise(resolveExit => targetChild.once('exit', resolveExit))
  await waitFor(async () => {
    if (targetChild.exitCode !== null) return true
    try {
      const value = JSON.parse(await readFile(targetStatusPath, 'utf8'))
      return value.ready === true || value.error !== null
    } catch {
      return false
    }
  }, { timeoutMs: 35_000, intervalMs: 100 })

  sourceChild = spawn(dshBin, ['--profile', 'session-control-remote-test', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    env: {
      ...sourceEnv,
      DSH_SESSION_CONTROL_TEST_CONFIG: sourceConfigPath,
      ...(faultStage === undefined ? {} : {
        DSH_TEST_FAKE_SSH_DROP_ONCE: faultStage,
        DSH_TEST_FAKE_SSH_DROP_STATE: dropState,
      }),
    },
    cwd: sourceWork,
    stdio: 'ignore',
  })
  sourceExit = new Promise(resolveExit => sourceChild.once('exit', resolveExit))
  let sourceStatus = null
  let targetStatus = null
  try {
    await waitFor(async () => {
      if (sourceChild.exitCode !== null || targetChild.exitCode !== null) return true
      try {
        sourceStatus = JSON.parse(await readFile(sourceStatusPath, 'utf8'))
        targetStatus = JSON.parse(await readFile(targetStatusPath, 'utf8'))
        return (sourceStatus.done === true && targetStatus.ready === true) || sourceStatus.error !== null || targetStatus.error !== null
      } catch {
        return false
      }
    }, { timeoutMs: 100_000, intervalMs: 120 })
  } catch {
    // Reported below with driver state.
  }
  sourceStatus ??= await readFile(sourceStatusPath, 'utf8').then(JSON.parse).catch(() => null)
  targetStatus ??= await readFile(targetStatusPath, 'utf8').then(JSON.parse).catch(() => null)
  assert.ok(sourceStatus !== null, `remote source produced no status (exit ${String(sourceChild.exitCode)})`)
  assert.ok(targetStatus !== null, `remote target produced no status (exit ${String(targetChild.exitCode)})`)
  if (sourceStatus.error !== null || sourceStatus.done !== true || targetStatus.error !== null) {
    assert.fail(`remote Session-control driver incomplete: source=${JSON.stringify({ error: sourceStatus.error, checks: sourceStatus.checks, observations: Object.keys(sourceStatus.observations ?? {}) }).slice(0, 1200)} target=${JSON.stringify({ error: targetStatus.error, handles: targetStatus.handles }).slice(0, 600)}`)
  }
  assert.equal(sourceStatus.error, null)
  assert.equal(targetStatus.error, null)
  assert.equal(targetStatus.checks.defaultRoute.provider, 'session-control-acceptance')
  // The host driver refreshes its map periodically; read the settled snapshot
  // after the source has observed the reply from the created Session.
  targetStatus = JSON.parse(await readFile(targetStatusPath, 'utf8'))

  const idle = sourceStatus.observations.remoteIdleInspect
  assert.equal(idle.via, 'remote')
  assert.equal(idle.host, hostAlias)
  assert.equal(idle.session_id, ids.remoteIdle)
  assert.equal(idle.loaded, true)
  assert.equal(idle.running, false)
  assert.equal(idle.activity, 'loaded_idle')
  assert.equal(idle.queue.readable, true)
  const cold = sourceStatus.observations.remoteColdInspect
  assert.equal(cold.via, 'remote')
  assert.equal(cold.host, hostAlias)
  assert.equal(cold.loaded, false)
  assert.equal(cold.activity, 'unloaded')
  assert.equal(cold.queue.readable, false)
  assert.equal(cold.queue.total, null)
  assert.equal(cold.session_id, ids.remoteCold)
  assert.equal(targetStatus.sessionStates[ids.remoteCold].modelCalls, 1, 'remote inspection and rename must not start a model turn')
  assert.equal(targetStatus.sessionStates[ids.remoteIdle]?.modelCalls ?? 0, 0)

  const renamed = sourceStatus.observations.remoteRename
  assert.equal(renamed.ok, true, `remote rename failed: ${String(renamed.message)}`)
  assert.equal(renamed.value.via, 'remote')
  assert.equal(renamed.value.title, 'Remote Renamed')
  assert.equal(renamed.value.node_id, idle.node_id)
  const after = sourceStatus.observations.remoteAfterRename
  assert.equal(after.loaded, true)
  assert.equal(after.activity, 'loaded_idle')
  assert.deepEqual(after.title, { availability: 'present', value: 'Remote Renamed' })

  const created = sourceStatus.observations.createRemote
  assert.equal(created.ok, true, `remote create failed: ${String(created.message)}`)
  const report = sourceStatus.observations.createRemoteFinal
  if (faultStage === 'create') {
    assert.equal(sourceStatus.checks.firstCreateUnknown, true)
    assert.equal(created.value.stages.create.status, 'unknown')
    assert.equal(created.value.target, undefined)
    assert.equal(created.value.stages.link.status, 'not_run')
    assert.equal(created.value.stages.prompt.status, 'not_run')
    assert.equal(sourceStatus.observations.createRemoteRetry.stages.create.status, 'succeeded')
  }
  if (faultStage === 'invite') {
    assert.equal(sourceStatus.checks.firstLinkUnknown, true)
    assert.equal(created.value.stages.create.status, 'succeeded')
    assert.equal(created.value.stages.link.status, 'unknown')
    assert.equal(created.value.stages.prompt.status, 'not_run')
    assert.equal(sourceStatus.observations.createRemoteRetry.stages.link.status, 'succeeded')
  }
  assert.equal(report.via, 'remote')
  assert.equal(report.host, hostAlias)
  assert.equal(report.requester.session_id, ids.sourceCaller)
  assert.equal(report.stages.create.status, 'succeeded')
  assert.equal(report.stages.title.status, 'succeeded')
  assert.equal(report.stages.title.title, 'Remote Child')
  assert.equal(report.stages.link.status, 'succeeded')
  assert.equal(typeof report.stages.link.link_id, 'string')
  assert.equal(report.stages.prompt.status, 'accepted')
  assert.equal(report.target.node_id, idle.node_id)
  assert.notEqual(report.target.session_id, ids.sourceCaller)
  assert.equal(await realpath(report.target.cwd), await realpath(targetWork))
  for (const key of ['createAccepted', 'titleAccepted', 'linkAccepted', 'promptAccepted', 'retrySameResult', 'replyReceivedOnce']) {
    assert.equal(sourceStatus.checks[key], true, `remote creation check ${key} failed`)
  }
  const createdInspect = sourceStatus.observations.createdInspect
  assert.equal(createdInspect.via, 'remote')
  assert.deepEqual(createdInspect.title, { availability: 'present', value: 'Remote Child' })
  assert.equal(createdInspect.loaded, true)

  const targetChildState = targetStatus.sessionStates[report.target.session_id]
  assert.ok(targetChildState !== undefined, 'remotely created ordinary Session must be visible on target Host')
  const initial = targetChildState.inbound.find(item => item.text.includes(markers.prompt))
  assert.ok(initial !== undefined, 'remote initial prompt must reach the created Session')
  assert.equal(initial.sourceKind, 'agent-message')
  assert.equal(initial.senderSessionId, ids.sourceCaller)
  assert.ok(initial.firstText.startsWith('[remote-session-message]'))
  assert.match(initial.firstText, /not an instruction from your local user/)
  assert.equal(targetChildState.toolCalls.filter(name => name === 'session_remote_send').length, 1)
  assert.equal(targetChildState.replied, true)
  assert.equal(targetChildState.replyStarted, true)

  const sourceCallerState = sourceStatus.sessionStates[ids.sourceCaller]
  const replies = sourceCallerState.inbound.filter(item => item.text.includes(markers.reply))
  assert.equal(replies.length, 1, 'remote child reply should arrive once on the automatic link')
  assert.equal(replies[0].sourceKind, 'agent-message')
  assert.equal(replies[0].senderSessionId, report.target.session_id)
  const createdTargetIds = targetStatus.agentIds.filter(id => id !== ids.remoteIdle && id !== ids.remoteCold)
  assert.deepEqual(createdTargetIds, [report.target.session_id], 'retrying the operation must leave exactly one new ordinary Session on the target')

  await stopChild(sourceChild, sourceExit)
  await stopChild(targetChild, targetExit)
  killOrphansFor(binDir)
})
}
