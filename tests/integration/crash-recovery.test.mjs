import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { randomBytes, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const packageRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const helperRoot = resolve(fileURLToPath(new URL('../helpers/crash-recovery-bundle', import.meta.url)))
const fakeSshSource = resolve(fileURLToPath(new URL('../helpers/fake-ssh-crash.mjs', import.meta.url)))
const dshBin = process.env.DSH_TEST_BIN ?? 'dsh'
const versionProbe = spawnSync(dshBin, ['--version'], { encoding: 'utf8' })
const skipReason = versionProbe.status === 0 ? false : 'DSH CLI is not available'
const PROFILE = 'crash-recovery-test'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitUntil(predicate, { timeoutMs = 20_000, intervalMs = 50, label = 'condition' } = {}) {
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
  throw new Error(`${label} timed out after ${timeoutMs}ms${lastError === undefined ? '' : `: ${lastError.message}`}`)
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

function processesMatching(needle) {
  const probe = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
  if (probe.status !== 0) return []
  return probe.stdout.split('\n').filter(line => line.includes(needle)).map((line) => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line)
    return match === null ? null : { pid: Number(match[1]), command: match[2] }
  }).filter(value => value !== null)
}

async function stopChild(child, exitPromise) {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([exitPromise, delay(7000)])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await Promise.race([exitPromise, delay(2000)])
  }
}

test('forced DSH host kill during an in-flight generic text send persists unknown and explicit retry deduplicates', {
  skip: skipReason,
  timeout: 90_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-review-collab-crash-'))
  const initiatorHome = join(root, 'initiator-home')
  const responderHome = join(root, 'responder-home')
  const binDir = join(root, 'bin')
  const workDir = join(root, 'work')
  for (const dir of [initiatorHome, responderHome, binDir, workDir]) await mkdir(dir, { recursive: true })
  const hostAlias = `crash-peer-${randomBytes(4).toString('hex')}`
  const dropStatsPath = join(root, 'drop-stats.json')
  const sshPath = join(binDir, 'ssh')
  await writeFile(sshPath, (await readFile(fakeSshSource, 'utf8'))
    .replace('__EXPECTED_HOST__', hostAlias)
    .replace('__REMOTE_HOME__', responderHome), 'utf8')
  await chmod(sshPath, 0o755)

  const initiatorLocator = join(root, 'initiator-locator')
  const responderLocator = join(root, 'responder-locator')
  const PATH = `${binDir}:${process.env.PATH ?? ''}`
  const cleanEnv = (home) => {
    const value = { ...process.env, DSH_HOME: home, PATH, REVIEW_CRASH_PROXY_STATS: dropStatsPath }
    delete value.DSH_PROFILE
    delete value.DSH_PROFILE_DIR
    delete value.DSH_WEB_URL
    delete value.DSH_REVIEW_COLLAB_TEST_LOCATOR_DIR
    delete value.DSH_REVIEW_COLLAB_TEST_REMOTE_LOCATOR_DIR
    delete value.DSH_REVIEW_COLLAB_TEST_SSH_COMMAND
    delete value.REVIEW_CRASH_RECOVERY_CONFIG
    return value
  }
  const initiatorEnv = {
    ...cleanEnv(initiatorHome),
    DSH_REVIEW_COLLAB_TEST_LOCATOR_DIR: initiatorLocator,
    DSH_REVIEW_COLLAB_TEST_REMOTE_LOCATOR_DIR: responderLocator,
  }
  const responderEnv = { ...cleanEnv(responderHome), DSH_REVIEW_COLLAB_TEST_LOCATOR_DIR: responderLocator }
  for (const home of [initiatorHome, responderHome]) {
    const options = { env: cleanEnv(home), cwd: packageRoot, maxBuffer: 16 * 1024 * 1024 }
    await execFileAsync(dshBin, ['--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], options)
    await execFileAsync(dshBin, ['plugin', '--profile', PROFILE, 'add', packageRoot, '--ignore-scripts'], options)
    await execFileAsync(dshBin, ['plugin', '--profile', PROFILE, 'add', helperRoot, '--ignore-scripts'], options)
  }

  const stateDirFor = home => join(home, 'data', 'dsh-cooperation')
  const initiatorStatePath = join(stateDirFor(initiatorHome), 'state.json')
  const responderStatePath = join(stateDirFor(responderHome), 'state.json')
  const runId = randomBytes(6).toString('hex')
  const initiatorSessionId = `crash-initiator-${randomUUID()}`
  const responderSessionId = `crash-responder-${randomUUID()}`
  const marker = `ANY_PLAIN_TEXT_${runId}`
  const messageText = `Arbitrary text ${marker}: the transport attaches no type, role, or completion meaning.`
  const initiatorSendStatusPath = join(root, 'initiator-send-status.json')
  const initiatorRetryStatusPath = join(root, 'initiator-retry-status.json')
  const responderStatusPath = join(root, 'responder-status.json')
  const initiatorSendConfigPath = join(root, 'initiator-send.json')
  const initiatorRetryConfigPath = join(root, 'initiator-retry.json')
  const responderConfigPath = join(root, 'responder.json')
  const triggerPath = join(root, 'retry-trigger')
  await writeFile(initiatorSendConfigPath, JSON.stringify({
    lane: 'initiator', phase: 'send', sessionId: initiatorSessionId,
    statusPath: initiatorSendStatusPath, marker, messageText,
    host: hostAlias, targetSession: responderSessionId,
  }, null, 2))
  await writeFile(responderConfigPath, JSON.stringify({
    lane: 'responder', phase: 'receive', sessionId: responderSessionId,
    statusPath: responderStatusPath, marker,
  }, null, 2))

  const children = []
  t.after(async () => {
    for (const child of [...children].reverse()) {
      try { await stopChild(child, child.exitPromise) } catch { /* cleanup continues */ }
    }
    for (const entry of processesMatching(binDir)) {
      try { process.kill(entry.pid, 'SIGKILL') } catch { /* already exited */ }
    }
    await rm(root, { recursive: true, force: true })
  })

  function spawnHost(env, configPath) {
    const child = spawn(
      dshBin,
      ['--profile', PROFILE, '--host', '127.0.0.1', '--port', '0', '--no-open'],
      {
        env: { ...env, REVIEW_CRASH_RECOVERY_CONFIG: configPath },
        cwd: workDir,
        // Web startup output can contain a one-time token; never capture or echo it.
        stdio: 'ignore',
      },
    )
    child.exitPromise = new Promise(resolveExit => child.once('exit', (code, signal) => resolveExit({ code, signal })))
    children.push(child)
    return child
  }

  async function statusOrThrow(child, path, label) {
    const status = await readJson(path)
    if (status?.error !== undefined && status.error !== null) {
      throw new Error(`${label} helper error: ${String(status.error).slice(0, 500)}`)
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`${label} host exited before completing its step (code=${String(child.exitCode)}, signal=${String(child.signalCode)})`)
    }
    return status
  }

  const responderChild = spawnHost(responderEnv, responderConfigPath)
  await waitUntil(async () => {
    const status = await statusOrThrow(responderChild, responderStatusPath, 'responder')
    return status?.agentCreated === true
  }, { timeoutMs: 25_000, label: 'responder host readiness' })

  const initiatorChild = spawnHost(initiatorEnv, initiatorSendConfigPath)
  let responderStatus
  await waitUntil(async () => {
    const sendStatus = await statusOrThrow(initiatorChild, initiatorSendStatusPath, 'initiator-send')
    responderStatus = await statusOrThrow(responderChild, responderStatusPath, 'responder')
    const stats = await readJson(dropStatsPath)
    return sendStatus?.sendIssued === true && responderStatus?.received?.length === 1 && (stats?.droppedReplyBytes ?? 0) > 0
  }, { timeoutMs: 30_000, label: 'generic in-flight send and dropped reply acknowledgement' })
  assert.match(responderStatus.received[0].text, new RegExp(marker))
  assert.match(responderStatus.received[0].text, /\[remote-session-message\]/)
  assert.equal(responderStatus.received[0].source?.kind, 'agent-message')

  // Force-kill the initiating DSH host while its generic send waits for acknowledgement.
  const oldTunnel = processesMatching(binDir).filter(entry => entry.command.includes('-N'))
  assert.equal(oldTunnel.length, 1, 'the initiator owns one supervised fake SSH tunnel before the crash')
  initiatorChild.kill('SIGKILL')
  const initiatorExit = await initiatorChild.exitPromise
  assert.equal(initiatorExit.signal, 'SIGKILL', 'initiating DSH host must be force-killed')
  const initiatorStateBeforeRestart = await readJson(initiatorStatePath)
  assert.ok(initiatorStateBeforeRestart !== null, 'initiator outbox must already be persisted')
  const beforeOutbox = Object.values(initiatorStateBeforeRestart.outbox)
  assert.equal(beforeOutbox.length, 1)
  const beforeRecord = beforeOutbox[0]
  assert.equal(beforeRecord.state, 'sending', 'forced kill must leave the durable outbox record in sending state')
  assert.equal(beforeRecord.envelope.v, 2)
  assert.equal('type' in beforeRecord.envelope, false)
  assert.equal('role' in beforeRecord.envelope.sender, false)
  assert.ok(beforeRecord.envelope.content.includes(marker))
  const originalMessageId = beforeRecord.envelope.messageId
  const linkId = beforeRecord.linkId
  const originalEnvelope = structuredClone(beforeRecord.envelope)
  assert.equal(linkId, beforeRecord.envelope.linkId)
  const initiatorManaged = await readJson(join(stateDirFor(initiatorHome), 'managed.json'))
  assert.equal(initiatorManaged.links[0].id, linkId)

  const responderStateAfterFirstDelivery = await readJson(responderStatePath)
  assert.ok(responderStateAfterFirstDelivery !== null)
  const afterFirstInbox = Object.values(responderStateAfterFirstDelivery.inbox)
  assert.equal(afterFirstInbox.length, 1)
  assert.equal(afterFirstInbox[0].state, 'delivered')
  assert.equal(afterFirstInbox[0].messageId, originalMessageId)
  assert.equal(afterFirstInbox[0].error, undefined)
  assert.equal('type' in afterFirstInbox[0], false)
  assert.equal('senderRole' in afterFirstInbox[0], false)
  assert.equal('content' in afterFirstInbox[0], false)
  assert.equal(afterFirstInbox[0].receipt.linkId, linkId)
  const deliveredMessageId = afterFirstInbox[0].receipt.deliveredMessageId
  assert.ok(typeof deliveredMessageId === 'string' && deliveredMessageId.length > 0)
  const firstStats = await readJson(dropStatsPath)
  assert.equal(firstStats.messageFrames, 1)
  assert.ok(firstStats.droppedReplyBytes > 0)

  await writeFile(initiatorRetryConfigPath, JSON.stringify({
    lane: 'initiator', phase: 'retry', resume: true, sessionId: initiatorSessionId,
    statusPath: initiatorRetryStatusPath, triggerPath, marker, linkId, originalMessageId,
  }, null, 2))

  // Restart keeps the managed identity/link and converts the interrupted in-flight record to unknown.
  const initiatorRetryChild = spawnHost(initiatorEnv, initiatorRetryConfigPath)
  await waitUntil(async () => {
    const retryStatus = await statusOrThrow(initiatorRetryChild, initiatorRetryStatusPath, 'initiator-retry')
    if (retryStatus?.agentCreated !== true) return false
    const state = await readJson(initiatorStatePath)
    if (state === null) return false
    const outbox = Object.values(state.outbox)
    return outbox.length === 1 && outbox[0].state === 'unknown'
  }, { timeoutMs: 25_000, label: 'restarted initiator opens interrupted sending as unknown' })

  const stateBeforeRetry = await readJson(initiatorStatePath)
  const unknownRecord = Object.values(stateBeforeRetry.outbox)[0]
  assert.equal(unknownRecord.messageId, originalMessageId)
  assert.equal(unknownRecord.linkId, linkId)
  assert.equal(unknownRecord.error?.code, 'INTERRUPTED')
  assert.deepEqual(unknownRecord.envelope, originalEnvelope)
  assert.equal((await readJson(dropStatsPath)).messageFrames, 1, 'restart must not automatically resend unknown text')
  await delay(300)
  assert.equal((await readJson(dropStatsPath)).messageFrames, 1, 'no background resend after restart')
  const responderWhileIdle = await statusOrThrow(responderChild, responderStatusPath, 'responder')
  assert.equal(responderWhileIdle.received.length, 1)
  assert.equal(responderWhileIdle.modelCalls, 1)

  // The killed host's guard must reap its old tunnel; wait until the restarted
  // plugin owns a fresh tunnel so the explicit retry does not race that teardown.
  await waitUntil(() => {
    const current = processesMatching(binDir).filter(entry => entry.command.includes('-N'))
    return current.length === 1 && current[0].pid !== oldTunnel[0].pid
  }, { timeoutMs: 15_000, intervalMs: 50, label: 'restarted initiator supervised tunnel after crash' })
  await delay(300)
  await writeFile(triggerPath, 'retry explicitly\n', 'utf8')
  let retryStatus
  await waitUntil(async () => {
    retryStatus = await statusOrThrow(initiatorRetryChild, initiatorRetryStatusPath, 'initiator-retry')
    return retryStatus?.done === true && retryStatus.toolResult !== null
  }, { timeoutMs: 25_000, label: 'explicit generic retry tool result' })
  assert.equal(retryStatus.triggerObserved, true)
  assert.equal(retryStatus.retryIssued, true)
  const result = retryStatus.toolResult
  assert.equal(result.status, 'accepted')
  assert.equal(result.duplicate, true)
  assert.equal(result.link_id, linkId)
  assert.equal(result.message_id, originalMessageId)
  assert.equal('type' in result, false)
  assert.equal(result.receipt.link_id, linkId)
  assert.equal(result.receipt.message_id, originalMessageId)
  assert.equal(result.receipt.target_session_id, responderSessionId)
  assert.equal(result.receipt.delivered_message_id, deliveredMessageId)
  assert.equal((await readJson(dropStatsPath)).messageFrames, 2, 'explicit retry transmits the original envelope once more')

  const initiatorStateAfterRetry = await readJson(initiatorStatePath)
  const accepted = Object.values(initiatorStateAfterRetry.outbox)
  assert.equal(accepted.length, 1)
  assert.equal(accepted[0].state, 'accepted')
  assert.equal(accepted[0].duplicate, true)
  assert.equal(accepted[0].error, undefined)
  assert.equal(accepted[0].envelope.messageId, originalMessageId)
  assert.deepEqual(accepted[0].envelope, originalEnvelope)
  assert.equal(accepted[0].receipt.deliveredMessageId, deliveredMessageId)
  const responderStateAfterRetry = await readJson(responderStatePath)
  const finalInbox = Object.values(responderStateAfterRetry.inbox)
  assert.equal(finalInbox.length, 1)
  assert.equal(finalInbox[0].state, 'delivered')
  assert.equal(finalInbox[0].messageId, originalMessageId)
  assert.equal(finalInbox[0].receipt.deliveredMessageId, deliveredMessageId)
  const responderFinalStatus = await statusOrThrow(responderChild, responderStatusPath, 'responder')
  assert.equal(responderFinalStatus.received.length, 1)
  assert.equal(responderFinalStatus.modelCalls, 1, 'duplicate retry must not deliver or wake target a second time')

  await stopChild(responderChild, responderChild.exitPromise)
  await stopChild(initiatorRetryChild, initiatorRetryChild.exitPromise)
  await waitUntil(() => processesMatching(binDir).length === 0, { timeoutMs: 8000, intervalMs: 100, label: 'managed crash-test resources exit' })
  await rm(root, { recursive: true, force: true })
  assert.equal(existsSync(root), false, 'crash-recovery temp root must be removed')
})
