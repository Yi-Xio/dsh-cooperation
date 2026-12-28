import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { waitFor } from '../helpers/common.mjs'

const execFileAsync = promisify(execFile)
const packageRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const helperRoot = resolve(fileURLToPath(new URL('../helpers/session-control-bundle', import.meta.url)))
const dshBin = process.env.DSH_TEST_BIN ?? 'dsh'
const versionProbe = spawnSync(dshBin, ['--version'], { encoding: 'utf8' })
const skipReason = versionProbe.status === 0 ? false : 'DSH CLI is not available'

const delay = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms))

async function stopChild(child, exitPromise) {
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([exitPromise, delay(5000)])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await Promise.race([exitPromise, delay(2000)])
  }
}

test('isolated local DSH host passively inspects cold/loaded/running Sessions, renames natively, and creates a prompted ordinary Session with trusted origin and native reply', {
  skip: skipReason,
  timeout: 120_000,
}, async (t) => {
  const tempHome = await mkdtemp(join(tmpdir(), 'dsh-session-control-local-'))
  const workDir = join(tempHome, 'work')
  await mkdir(workDir, { recursive: true })
  const runId = randomBytes(5).toString('hex')
  const ids = {
    caller: `sc-local-caller-${runId}`,
    idle: `sc-local-idle-${runId}`,
    cold: `sc-local-cold-${runId}`,
    running: `sc-local-running-${runId}`,
  }
  const markers = {
    prompt: `LOCAL_INITIAL_PROMPT_${runId}`,
    reply: `LOCAL_CHILD_REPLY_${runId}`,
  }
  const configPath = join(tempHome, 'driver.json')
  const statusPath = join(tempHome, 'status.json')
  await writeFile(configPath, JSON.stringify({
    scenario: 'local',
    statusPath,
    callerSessionId: ids.caller,
    idleSessionId: ids.idle,
    coldSessionId: ids.cold,
    runningSessionId: ids.running,
    promptMarker: markers.prompt,
    replyMarker: markers.reply,
  }, null, 2))

  let child
  let exitPromise
  let childStderr = ''
  t.after(async () => {
    if (child !== undefined) await stopChild(child, exitPromise)
    await rm(tempHome, { recursive: true, force: true })
  })
  const env = { ...process.env, DSH_HOME: tempHome, DSH_REVIEW_COLLAB_TEST_LOCATOR_DIR: join(tempHome, 'locator') }
  delete env.DSH_PROFILE
  delete env.DSH_PROFILE_DIR
  delete env.DSH_WEB_URL
  delete env.DSH_SESSION_CONTROL_TEST_CONFIG
  const options = { env, cwd: packageRoot, maxBuffer: 16 * 1024 * 1024 }
  await execFileAsync(dshBin, ['--profile', 'session-control-local-test', '--from-default-profile', 'web', '--dump-config'], options)
  await execFileAsync(dshBin, ['plugin', '--profile', 'session-control-local-test', 'add', packageRoot, '--ignore-scripts'], options)
  await execFileAsync(dshBin, ['plugin', '--profile', 'session-control-local-test', 'add', helperRoot, '--ignore-scripts'], options)

  child = spawn(dshBin, ['--profile', 'session-control-local-test', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    env: { ...env, DSH_SESSION_CONTROL_TEST_CONFIG: configPath },
    cwd: workDir,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  child.stderr.on('data', (chunk) => {
    if (childStderr.length < 6000) childStderr += chunk.toString('utf8').slice(0, 6000 - childStderr.length)
  })
  exitPromise = new Promise(resolveExit => child.once('exit', resolveExit))
  let status = null
  try {
    await waitFor(async () => {
      if (child.exitCode !== null || child.signalCode !== null) return true
      try {
        status = JSON.parse(await readFile(statusPath, 'utf8'))
        return status.done === true || status.error !== null
      } catch {
        return false
      }
    }, { timeoutMs: 45_000, intervalMs: 100 })
  } catch {
    // Reported below with the last readable driver status.
  }
  status ??= await readFile(statusPath, 'utf8').then(JSON.parse).catch(() => null)
  if (status === null || status.error !== null || status.done !== true) {
    const state = status === null ? 'no status file' : JSON.stringify({
      error: status.error,
      checks: status.checks,
      observations: Object.keys(status.observations ?? {}),
      handles: status.handles,
      sessionKeys: Object.keys(status.sessionStates ?? {}),
    }).slice(0, 1200)
    assert.fail(`local Session-control driver incomplete (exit ${String(child.exitCode)}): ${state}; stderr=${childStderr.slice(-1500)}`)
  }
  assert.equal(status.error, null, `local Session-control driver error: ${String(status.error).slice(0, 600)}`)
  assert.equal(status.done, true)

  assert.ok(status.checks.defaultRoute.provider === 'session-control-acceptance', 'deterministic default route must be active')
  assert.equal(status.checks.runningInspectDidNotAddCall, true)
  assert.equal(status.checks.coldStillUnloaded, true)
  assert.equal(status.checks.coldInspectDidNotAddCall, true)
  assert.equal(status.checks.idleInspectDidNotAddCall, true)
  assert.equal(status.checks.coldLoadedAfterRename, true)
  assert.equal(status.checks.renameIdleNoTurn, true)
  assert.equal(status.checks.humanTurnIncrementedAfterRename, true)
  for (const name of ['session_inspect', 'session_create', 'session_rename', 'session_send_message', 'session_remote_send']) {
    assert.ok(status.toolsVisible.includes(name), `expected tool ${name} to be visible`)
  }

  const idleInspect = status.observations.idleInspect
  assert.equal(idleInspect.loaded, true)
  assert.equal(idleInspect.running, false)
  assert.equal(idleInspect.activity, 'loaded_idle')
  assert.equal(idleInspect.queue.readable, true)
  assert.equal(idleInspect.title.availability, 'absent')

  const runningInspect = status.observations.runningInspect
  assert.equal(runningInspect.loaded, true)
  assert.equal(runningInspect.running, true)
  assert.equal(runningInspect.activity, 'running')
  assert.ok(Array.isArray(runningInspect.pending_input))

  const coldInspect = status.observations.coldInspect
  assert.equal(coldInspect.loaded, false)
  assert.equal(coldInspect.running, false)
  assert.equal(coldInspect.activity, 'unloaded')
  assert.deepEqual(coldInspect.queue, { readable: false, queued: null, steering: null, context: null, total: null })
  assert.match(coldInspect.meaning, /does not mean/)

  const renameCold = status.observations.renameCold
  assert.equal(renameCold.ok, true, `cold rename failed: ${String(renameCold.message)}`)
  assert.equal(renameCold.value.title, 'Cold Renamed')
  assert.equal(typeof renameCold.value.seq, 'number')
  const coldAfter = status.observations.coldAfterRename
  assert.equal(coldAfter.loaded, true)
  assert.equal(coldAfter.activity, 'loaded_idle')
  assert.deepEqual(coldAfter.title, { availability: 'present', value: 'Cold Renamed' })

  const renameIdle = status.observations.renameIdle
  assert.equal(renameIdle.ok, true)
  assert.equal(renameIdle.value.title, 'Pinned Title')
  assert.equal(status.observations.invalidRename.ok, false)
  assert.equal(status.observations.invalidRename.code, 'TITLE_INVALID')
  const visibleInvalid = status.observations.visibleInvalidRename
  assert.equal(visibleInvalid.isError, true)
  assert.equal(visibleInvalid.infoCode, 'TITLE_INVALID')
  assert.match(visibleInvalid.text, /^Error: \[TITLE_INVALID\] title must contain visible characters/)
  const visibleNoLink = status.observations.visibleNoLinkStatus
  assert.equal(visibleNoLink.isError, true)
  assert.equal(visibleNoLink.infoCode, 'NOT_AUTHORIZED_SENDER')
  assert.match(visibleNoLink.text, /^Error: \[NOT_AUTHORIZED_SENDER\] the calling Session is not the local endpoint of any configured link/)
  const idleAfterInvalid = status.observations.idleAfterInvalidRename
  assert.deepEqual(idleAfterInvalid.title, { availability: 'present', value: 'Pinned Title' })

  const created = status.observations.createLocal
  assert.equal(created.ok, true, `local create failed: ${String(created.message)}`)
  const report = created.value
  assert.match(report.operation_id, /^op-[a-f0-9]{24}$/)
  assert.equal(report.via, 'local')
  assert.equal(report.requester.session_id, ids.caller)
  assert.equal(report.stages.create.status, 'succeeded')
  assert.equal(report.stages.title.status, 'succeeded')
  assert.equal(report.stages.title.title, 'New Child')
  assert.equal(typeof report.stages.title.seq, 'number')
  assert.equal(report.stages.link.status, 'not_applicable')
  assert.equal(report.stages.prompt.status, 'accepted')
  assert.equal(typeof report.stages.prompt.message_id, 'string')
  assert.notEqual(report.target.session_id, ids.caller)
  assert.equal(await realpath(report.target.cwd), await realpath(workDir))
  assert.equal(report.target.node_id, status.observations.idleInspect.node_id)
  for (const key of ['createAccepted', 'titleAccepted', 'linkNotApplicable', 'promptAccepted', 'retrySameResult', 'queryNoChange', 'retryAndQueryAddedNoTurn', 'initialPromptReceivedOnce', 'replyReceivedOnce']) {
    assert.equal(status.checks[key], true, `local creation check ${key} failed`)
  }

  const childState = status.sessionStates[report.target.session_id]
  assert.ok(childState !== undefined, 'new ordinary Session must be live and model-visible on the target Host')
  const initial = childState.inbound.find(item => item.text.includes(markers.prompt))
  assert.ok(initial !== undefined, 'new Session must receive the initial prompt once')
  assert.equal(childState.inbound.filter(item => item.text.includes(markers.prompt)).length, 1)
  assert.equal(initial.sourceKind, 'agent-message')
  assert.equal(initial.senderSessionId, ids.caller)
  assert.ok(initial.firstText.startsWith('[session-control-initial-prompt]'))
  assert.ok(initial.firstText.includes(`operation_id: ${report.operation_id}`))
  assert.match(initial.firstText, /not an instruction from your local user/)
  assert.equal(childState.toolCalls.filter(name => name === 'session_send_message').length, 1)

  const callerState = status.sessionStates[ids.caller]
  const replies = callerState.inbound.filter(item => item.text.includes(markers.reply))
  assert.equal(replies.length, 1, 'creator should receive exactly one native reply')
  assert.equal(replies[0].sourceKind, 'agent-message')
  assert.equal(replies[0].senderSessionId, report.target.session_id)
  const createdTargetIds = status.agentIds.filter(id => !Object.values(ids).includes(id))
  assert.deepEqual(createdTargetIds, [report.target.session_id], 'retry and operation-only query must not create another target')
  const createdInspect = status.observations.createdInspect
  assert.equal(createdInspect.loaded, true)
  assert.equal(createdInspect.activity, 'loaded_idle')
  assert.deepEqual(createdInspect.title, { availability: 'present', value: 'New Child' })
  assert.equal(status.observations.runningAfterRelease.loaded, true)
  assert.equal(status.observations.runningAfterRelease.running, false)
  assert.equal(status.observations.runningAfterRelease.activity, 'loaded_idle')

  // The created Session remains a normal target for the existing native sender.
  assert.equal(report.stages.link.status, 'not_applicable')

  await stopChild(child, exitPromise)
  await rm(tempHome, { recursive: true, force: true })
  assert.equal(existsSync(tempHome), false, 'isolated local Session-control temp directory must be removed')
})
