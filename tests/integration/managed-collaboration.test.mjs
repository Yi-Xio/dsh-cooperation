import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { assertPortAvailable, waitFor } from '../helpers/common.mjs'

const execFileAsync = promisify(execFile)
const packageRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const helperRoot = resolve(fileURLToPath(new URL('../helpers/managed-collaboration-bundle', import.meta.url)))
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

function processesMatching(needle) {
  const probe = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
  if (probe.status !== 0) return []
  return probe.stdout.split('\n').filter(line => line.includes(needle)).map((line) => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line)
    return match === null ? null : { pid: Number(match[1]), command: match[2] }
  }).filter(value => value !== null)
}

function killOrphansFor(binDir) {
  for (const entry of processesMatching(binDir)) {
    try { process.kill(entry.pid, 'SIGKILL') } catch { /* already exited */ }
  }
}

function inboundText(state, marker) {
  const inbound = state.inbound[marker]
  assert.ok(inbound !== undefined, `missing inbound message ${marker}`)
  return inbound
}

function assertInboundOrigin(inbound, marker, senderSessionId, remoteNodeId, linkId) {
  assert.equal(inbound.sourceKind, 'agent-message')
  assert.equal(inbound.senderSessionIdOk, true)
  assert.ok(inbound.text.includes(marker))
  assert.ok(inbound.text.includes('[remote-session-message]'))
  assert.ok(inbound.text.includes(`link: ${linkId}`))
  assert.ok(inbound.text.includes(`from_node: ${remoteNodeId}`))
  assert.ok(inbound.text.includes(`from_session: ${senderSessionId}`))
  assert.doesNotMatch(inbound.text, /relationship:|local_role:|reviewer managed instruction/)
}

test('automatic generic Session messaging connects real isolated DSH hosts, exchanges arbitrary text both ways, and restores the same link after restart', {
  skip: skipReason,
  timeout: 120_000,
}, async (t) => {
  let root
  let binDir
  let initiatorChild
  let responderChild
  let initiatorExit
  let responderExit
  t.after(async () => {
    await stopChild(initiatorChild, initiatorExit)
    await stopChild(responderChild, responderExit)
    if (binDir !== undefined) await killOrphansFor(binDir)
    if (root !== undefined) await rm(root, { recursive: true, force: true })
  })
  root = await mkdtemp(join(tmpdir(), 'dsh-review-managed-'))
  const initiatorHome = join(root, 'initiator-home')
  const responderHome = join(root, 'responder-home')
  binDir = join(root, 'bin')
  const initiatorWork = join(root, 'initiator-work')
  const responderWork = join(root, 'responder-work')
  for (const dir of [initiatorHome, responderHome, binDir, initiatorWork, responderWork]) {
    await mkdir(dir, { recursive: true })
  }
  const hostAlias = `managed-peer-${randomBytes(4).toString('hex')}`
  const fakeSshPath = join(binDir, 'ssh')
  await writeFile(fakeSshPath, (await readFile(fakeSshSource, 'utf8'))
    .replace('__EXPECTED_HOST__', hostAlias)
    .replace('__REMOTE_HOME__', responderHome))
  await chmod(fakeSshPath, 0o755)

  const runId = randomBytes(5).toString('hex')
  const initiatorSessionId = `rc-managed-initiator-${runId}`
  const responderSessionId = `rc-managed-responder-${runId}`
  const markers = {
    instruction: `ARBITRARY_TEXT_A_${runId}`,
    reply: `ARBITRARY_TEXT_B_${runId}`,
    closing: `ARBITRARY_TEXT_C_${runId}`,
  }
  const texts = {
    instruction: `Plain text one ${markers.instruction}: any content may cross the transport.`,
    reply: `Plain text two ${markers.reply}: the opposite direction uses the same link.`,
    closing: `Plain text three ${markers.closing}: no protocol-level type or role exists.`,
  }
  const initiatorStatusPath = join(root, 'initiator-status.json')
  const responderStatusPath = join(root, 'responder-status.json')
  const initiatorConfig = join(root, 'initiator-config.json')
  const responderConfig = join(root, 'responder-config.json')
  await writeFile(initiatorConfig, JSON.stringify({
    lane: 'initiator', sessionId: initiatorSessionId, peerSessionId: responderSessionId,
    statusPath: initiatorStatusPath, markers, texts, host: hostAlias, targetSession: responderSessionId,
    repeatConnect: true,
  }))
  await writeFile(responderConfig, JSON.stringify({
    lane: 'responder', sessionId: responderSessionId, peerSessionId: initiatorSessionId,
    statusPath: responderStatusPath, markers, texts,
  }))

  const PATH = `${binDir}:${process.env.PATH ?? ''}`
  const cleanEnv = (home) => {
    const env = { ...process.env, DSH_HOME: home, PATH }
    delete env.DSH_PROFILE
    delete env.DSH_PROFILE_DIR
    delete env.DSH_WEB_URL
    delete env.DSH_REVIEW_COLLAB_TEST_SSH_COMMAND
    delete env.DSH_REVIEW_COLLAB_TEST_REMOTE_STATE_DIR
    delete env.DSH_REVIEW_COLLAB_TEST_LOCATOR_DIR
    delete env.DSH_REVIEW_COLLAB_TEST_REMOTE_LOCATOR_DIR
    return env
  }
  const initiatorEnv = cleanEnv(initiatorHome)
  const responderEnv = cleanEnv(responderHome)
  for (const home of [initiatorHome, responderHome]) {
    const options = { env: cleanEnv(home), cwd: packageRoot, maxBuffer: 16 * 1024 * 1024 }
    await execFileAsync(dshBin, ['--profile', 'managed-test', '--from-default-profile', 'web', '--dump-config'], options)
    await execFileAsync(dshBin, ['plugin', '--profile', 'managed-test', 'add', packageRoot, '--ignore-scripts'], options)
    await execFileAsync(dshBin, ['plugin', '--profile', 'managed-test', 'add', helperRoot, '--ignore-scripts'], options)
  }

  const stateDirFor = home => join(home, 'data', 'dsh-cooperation')
  const readJson = async path => JSON.parse(await readFile(path, 'utf8'))
  const readManaged = home => readJson(join(stateDirFor(home), 'managed.json'))
  const readStatus = path => readJson(path)

  responderChild = spawn(
    dshBin,
    ['--profile', 'managed-test', '--host', '127.0.0.1', '--port', '0', '--no-open'],
    { env: { ...responderEnv, REVIEW_MANAGED_ACCEPTANCE_CONFIG: responderConfig }, cwd: responderWork, stdio: 'ignore' },
  )
  responderExit = new Promise(resolveExit => responderChild.once('exit', resolveExit))
  await waitFor(async () => {
    if (responderChild.exitCode !== null) return false
    try {
      const managed = await readManaged(responderHome)
      const status = await readStatus(responderStatusPath)
      return managed.controlPort > 0 && status.toolsVisible === true && status.skillVisible === true
    } catch {
      return false
    }
  }, { timeoutMs: 30_000, intervalMs: 100 })

  initiatorChild = spawn(
    dshBin,
    ['--profile', 'managed-test', '--host', '127.0.0.1', '--port', '0', '--no-open'],
    { env: { ...initiatorEnv, REVIEW_MANAGED_ACCEPTANCE_CONFIG: initiatorConfig }, cwd: initiatorWork, stdio: 'ignore' },
  )
  initiatorExit = new Promise(resolveExit => initiatorChild.once('exit', resolveExit))
  let initiatorStatus
  let responderStatus
  await waitFor(async () => {
    if (initiatorChild.exitCode !== null || responderChild.exitCode !== null) return true
    try {
      initiatorStatus = await readStatus(initiatorStatusPath)
      responderStatus = await readStatus(responderStatusPath)
      return (initiatorStatus.done === true && responderStatus.done === true)
        || initiatorStatus.error !== null || responderStatus.error !== null
    } catch {
      return false
    }
  }, { timeoutMs: 70_000, intervalMs: 150 })

  initiatorStatus ??= await readStatus(initiatorStatusPath).catch(() => null)
  responderStatus ??= await readStatus(responderStatusPath).catch(() => null)
  assert.ok(initiatorStatus !== null, `initiator produced no status (exit ${String(initiatorChild.exitCode)})`)
  assert.ok(responderStatus !== null, `responder produced no status (exit ${String(responderChild.exitCode)})`)
  // Keep output bounded: generated error text only; the temporary Web token is never captured.
  assert.equal(initiatorStatus.error, null, `initiator error: ${String(initiatorStatus.error).slice(0, 300)}`)
  assert.equal(responderStatus.error, null, `responder error: ${String(responderStatus.error).slice(0, 300)}`)
  assert.equal(initiatorStatus.done, true)
  assert.equal(responderStatus.done, true)
  assert.equal(initiatorStatus.toolsVisible, true)
  assert.equal(responderStatus.toolsVisible, true)
  assert.equal(initiatorStatus.skillVisible, true)
  assert.equal(responderStatus.skillVisible, true)
  for (const home of [initiatorHome, responderHome]) {
    assert.deepEqual(
      await readJson(join(home, 'state', 'dsh-cooperation', 'locator.json')),
      { version: 1, stateDir: stateDirFor(home) },
    )
    await assert.rejects(readFile(join(home, 'dsh-cooperation', 'locator.json')), { code: 'ENOENT' })
  }

  const first = initiatorStatus.state
  const second = responderStatus.state
  assert.deepEqual(first.toolCalls, ['connect', 'connect-again', 'send-instruction', 'send-closing'])
  assert.deepEqual(second.toolCalls, ['send-reply'])
  assert.equal(first.completed, true)
  assert.equal(second.completed, true)
  assert.equal(first.firstLinkId, first.linkId)
  assert.match(first.linkId, /^lnk-[0-9a-f]{24}$/)
  assert.equal(second.linkId, first.linkId)
  for (const receipt of [first.instructionReceipt, first.acceptanceReceipt, second.handoffReceipt]) {
    assert.equal(typeof receipt, 'string')
    assert.ok(receipt.length > 0)
  }
  assert.notEqual(first.instructionReceipt, first.acceptanceReceipt)

  const initiatorManagedRaw = await readFile(join(stateDirFor(initiatorHome), 'managed.json'), 'utf8')
  const responderManagedRaw = await readFile(join(stateDirFor(responderHome), 'managed.json'), 'utf8')
  const initiatorManaged = JSON.parse(initiatorManagedRaw)
  const responderManaged = JSON.parse(responderManagedRaw)
  assert.equal(initiatorManaged.version, 2)
  assert.equal(responderManaged.version, 2)
  assert.notEqual(initiatorManaged.nodeId, responderManaged.nodeId)
  assert.match(initiatorManaged.nodeId, /^rc-[0-9a-f]{16}$/)
  assert.match(responderManaged.nodeId, /^rc-[0-9a-f]{16}$/)
  assert.equal(initiatorManaged.links.length, 1)
  assert.equal(responderManaged.links.length, 1)
  const initiatorLink = initiatorManaged.links[0]
  const responderLink = responderManaged.links[0]
  assert.equal(initiatorLink.id, first.linkId)
  assert.deepEqual(initiatorLink, {
    id: first.linkId,
    local: { nodeId: initiatorManaged.nodeId, sessionId: initiatorSessionId },
    remote: { nodeId: responderManaged.nodeId, sessionId: responderSessionId },
    allowResume: true,
  })
  assert.deepEqual(responderLink, {
    id: first.linkId,
    local: { nodeId: responderManaged.nodeId, sessionId: responderSessionId },
    remote: { nodeId: initiatorManaged.nodeId, sessionId: initiatorSessionId },
    allowResume: true,
  })
  assert.equal('relationships' in initiatorManaged, false)
  assert.equal('relationships' in responderManaged, false)
  const initiatorPeer = initiatorManaged.peers[responderManaged.nodeId]
  const responderPeer = responderManaged.peers[initiatorManaged.nodeId]
  assert.ok(initiatorPeer !== undefined && responderPeer !== undefined)
  assert.equal(initiatorPeer.tunnel.host, hostAlias)
  assert.equal(initiatorPeer.tunnel.remoteListenerPort, responderManaged.listenerPort)
  assert.equal(initiatorPeer.tunnel.remoteForwardPort, responderPeer.connectPort)
  assert.equal(responderPeer.tunnel, undefined)
  assert.notEqual(initiatorManaged.listenerPort, responderManaged.listenerPort)
  for (const raw of [initiatorManagedRaw, responderManagedRaw]) {
    assert.equal(raw.includes('"token"'), false)
    assert.equal(raw.includes('"controlSecret"'), true)
  }
  assert.equal(JSON.stringify(initiatorStatus).includes(initiatorManaged.controlSecret), false)
  assert.equal(JSON.stringify(responderStatus).includes(initiatorManaged.controlSecret), false)
  assert.equal(JSON.stringify(responderStatus).includes(responderManaged.controlSecret), false)

  const remoteNode = responderManaged.nodeId
  const localNode = initiatorManaged.nodeId
  for (const item of [
    [second, markers.instruction, initiatorSessionId, localNode],
    [second, markers.closing, initiatorSessionId, localNode],
    [first, markers.reply, responderSessionId, remoteNode],
  ]) assertInboundOrigin(inboundText(item[0], item[1]), item[1], item[2], item[3], first.linkId)
  assert.equal(Object.keys(first.inbound).length, 1)
  assert.equal(Object.keys(second.inbound).length, 2)

  const initiatorState = await readJson(join(stateDirFor(initiatorHome), 'state.json'))
  const responderState = await readJson(join(stateDirFor(responderHome), 'state.json'))
  const initiatorOutbox = Object.values(initiatorState.outbox)
  const responderOutbox = Object.values(responderState.outbox)
  const initiatorInbox = Object.values(initiatorState.inbox)
  const responderInbox = Object.values(responderState.inbox)
  assert.equal(initiatorOutbox.length, 2)
  assert.ok(initiatorOutbox.every(record => record.state === 'accepted' && record.receipt !== undefined))
  assert.equal(responderOutbox.length, 1)
  assert.equal(responderOutbox[0].state, 'accepted')
  const initiatorClosingRecord = initiatorOutbox.find(record => record.messageId === first.acceptanceReceipt)
  const initiatorInstructionRecord = initiatorOutbox.find(record => record.messageId === first.instructionReceipt)
  assert.ok(initiatorInstructionRecord !== undefined && initiatorClosingRecord !== undefined)
  assert.ok(initiatorInstructionRecord.envelope.content.includes(markers.instruction))
  assert.ok(initiatorClosingRecord.envelope.content.includes(markers.closing))
  assert.deepEqual(responderOutbox[0].envelope.sender, { nodeId: remoteNode, sessionId: responderSessionId })
  assert.deepEqual(responderOutbox[0].envelope.target, { nodeId: localNode, sessionId: initiatorSessionId })
  assert.equal(responderOutbox[0].messageId, second.handoffReceipt)
  for (const record of [...initiatorOutbox, ...responderOutbox]) {
    assert.equal(record.linkId, first.linkId)
    assert.equal('type' in record.envelope, false)
    assert.equal('metadata' in record.envelope, false)
    assert.equal('role' in record.envelope.sender, false)
  }
  assert.equal(initiatorInbox.length, 1)
  assert.equal(initiatorInbox[0].state, 'delivered')
  assert.equal(initiatorInbox[0].receipt.messageId, second.handoffReceipt)
  assert.equal(responderInbox.length, 2)
  assert.ok(responderInbox.every(record => record.state === 'delivered'))
  for (const record of [...initiatorInbox, ...responderInbox]) {
    assert.equal('content' in record, false)
    assert.equal('envelope' in record, false)
    assert.equal('type' in record, false)
    assert.equal('senderRole' in record, false)
  }
  for (const marker of Object.values(markers)) {
    assert.equal(JSON.stringify(initiatorState.inbox).includes(marker), false)
    assert.equal(JSON.stringify(responderState.inbox).includes(marker), false)
  }

  const tunnelsBeforeStop = processesMatching(binDir).filter(entry => entry.command.includes('-N'))
  assert.equal(tunnelsBeforeStop.length, 1, 'the initiating plugin owns exactly one managed SSH child')
  assert.equal(tunnelsBeforeStop[0].command.includes('token'), false)
  await stopChild(initiatorChild, initiatorExit)
  await stopChild(responderChild, responderExit)
  assert.ok(initiatorChild.exitCode !== null || initiatorChild.signalCode !== null)
  assert.ok(responderChild.exitCode !== null || responderChild.signalCode !== null)
  const ports = [
    initiatorManaged.listenerPort,
    initiatorPeer.connectPort,
    responderManaged.listenerPort,
    responderPeer.connectPort,
  ]
  const allPortsAvailable = async () => {
    for (const port of ports) {
      try { await assertPortAvailable('127.0.0.1', port) } catch { return false }
    }
    return true
  }
  await waitFor(allPortsAvailable, { timeoutMs: 8000, intervalMs: 100 })

  // Restart both real hosts with the same private homes. The generic link is
  // restored and the same lanes send new plain text without a connect call.
  const markers2 = {
    instruction: `ARBITRARY_TEXT_D_${runId}`,
    reply: `ARBITRARY_TEXT_E_${runId}`,
    closing: `ARBITRARY_TEXT_F_${runId}`,
  }
  const texts2 = {
    instruction: `Fresh text after restart ${markers2.instruction}: no role changed.`,
    reply: `Fresh opposite text after restart ${markers2.reply}.`,
    closing: `Fresh closing text after restart ${markers2.closing}.`,
  }
  const initiatorRestartStatusPath = join(root, 'initiator-restart-status.json')
  const responderRestartStatusPath = join(root, 'responder-restart-status.json')
  await writeFile(responderConfig, JSON.stringify({
    lane: 'responder', sessionId: responderSessionId, peerSessionId: initiatorSessionId,
    statusPath: responderRestartStatusPath, markers: markers2, texts: texts2,
    linkId: first.linkId, resume: true,
  }))
  await writeFile(initiatorConfig, JSON.stringify({
    lane: 'initiator', sessionId: initiatorSessionId, peerSessionId: responderSessionId,
    statusPath: initiatorRestartStatusPath, markers: markers2, texts: texts2,
    linkId: first.linkId, resume: true, host: hostAlias, targetSession: responderSessionId,
  }))
  responderChild = spawn(
    dshBin,
    ['--profile', 'managed-test', '--host', '127.0.0.1', '--port', '0', '--no-open'],
    { env: { ...responderEnv, REVIEW_MANAGED_ACCEPTANCE_CONFIG: responderConfig }, cwd: responderWork, stdio: 'ignore' },
  )
  responderExit = new Promise(resolveExit => responderChild.once('exit', resolveExit))
  await waitFor(async () => {
    if (responderChild.exitCode !== null) return false
    try {
      const status = await readStatus(responderRestartStatusPath)
      return status.toolsVisible === true && status.skillVisible === true
    } catch {
      return false
    }
  }, { timeoutMs: 30_000, intervalMs: 100 })
  initiatorChild = spawn(
    dshBin,
    ['--profile', 'managed-test', '--host', '127.0.0.1', '--port', '0', '--no-open'],
    { env: { ...initiatorEnv, REVIEW_MANAGED_ACCEPTANCE_CONFIG: initiatorConfig }, cwd: initiatorWork, stdio: 'ignore' },
  )
  initiatorExit = new Promise(resolveExit => initiatorChild.once('exit', resolveExit))
  let initiatorRestartStatus
  let responderRestartStatus
  await waitFor(async () => {
    if (initiatorChild.exitCode !== null || responderChild.exitCode !== null) return true
    try {
      initiatorRestartStatus = await readStatus(initiatorRestartStatusPath)
      responderRestartStatus = await readStatus(responderRestartStatusPath)
      return (initiatorRestartStatus.done === true && responderRestartStatus.done === true)
        || initiatorRestartStatus.error !== null || responderRestartStatus.error !== null
    } catch {
      return false
    }
  }, { timeoutMs: 20_000, intervalMs: 150 }).catch(() => {})
  assert.equal(initiatorRestartStatus?.error, null, `initiator restart error: ${String(initiatorRestartStatus?.error).slice(0, 300)}`)
  assert.equal(responderRestartStatus?.error, null, `responder restart error: ${String(responderRestartStatus?.error).slice(0, 300)}`)
  assert.equal(initiatorRestartStatus?.done, true)
  assert.equal(responderRestartStatus?.done, true)
  const initiatorAfter = initiatorRestartStatus.state
  const responderAfter = responderRestartStatus.state
  assert.deepEqual(initiatorAfter.toolCalls, ['send-instruction', 'send-closing'])
  assert.deepEqual(responderAfter.toolCalls, ['send-reply'])
  assert.equal(initiatorAfter.linkId, first.linkId)
  assert.equal(responderAfter.linkId, first.linkId)
  assert.ok(initiatorAfter.inbound[markers2.reply] !== undefined)
  assert.ok(responderAfter.inbound[markers2.instruction] !== undefined)
  assert.ok(responderAfter.inbound[markers2.closing] !== undefined)
  for (const receipt of [
    initiatorAfter.instructionReceipt, initiatorAfter.acceptanceReceipt, responderAfter.handoffReceipt,
  ]) {
    assert.equal(typeof receipt, 'string')
    assert.ok(receipt.length > 0)
  }
  assert.notEqual(initiatorAfter.instructionReceipt, first.instructionReceipt)
  assert.notEqual(initiatorAfter.acceptanceReceipt, first.acceptanceReceipt)
  assert.notEqual(responderAfter.handoffReceipt, second.handoffReceipt)

  const initiatorManagedAfter = await readManaged(initiatorHome)
  const responderManagedAfter = await readManaged(responderHome)
  assert.equal(initiatorManagedAfter.nodeId, initiatorManaged.nodeId)
  assert.equal(responderManagedAfter.nodeId, responderManaged.nodeId)
  assert.equal(initiatorManagedAfter.listenerPort, initiatorManaged.listenerPort)
  assert.equal(responderManagedAfter.listenerPort, responderManaged.listenerPort)
  assert.deepEqual(initiatorManagedAfter.links, initiatorManaged.links)
  assert.deepEqual(responderManagedAfter.links, responderManaged.links)
  const initiatorStateAfter = await readJson(join(stateDirFor(initiatorHome), 'state.json'))
  const responderStateAfter = await readJson(join(stateDirFor(responderHome), 'state.json'))
  const initiatorOutboxAfter = Object.values(initiatorStateAfter.outbox)
  const responderOutboxAfter = Object.values(responderStateAfter.outbox)
  assert.equal(initiatorOutboxAfter.length, 4)
  assert.ok(initiatorOutboxAfter.every(record => record.state === 'accepted'))
  assert.equal(responderOutboxAfter.length, 2)
  assert.ok(responderOutboxAfter.every(record => record.state === 'accepted'))
  assert.ok(initiatorOutboxAfter.some(record => record.envelope.content.includes(markers.instruction)))
  assert.ok(initiatorOutboxAfter.some(record => record.envelope.content.includes(markers2.closing)))
  assert.ok(responderOutboxAfter.some(record => record.envelope.content.includes(markers.reply)))
  assert.ok(responderOutboxAfter.some(record => record.envelope.content.includes(markers2.reply)))
  assert.equal(Object.keys(initiatorStateAfter.inbox).length, 2)
  assert.equal(Object.keys(responderStateAfter.inbox).length, 4)
  const restartedTunnels = processesMatching(binDir).filter(entry => entry.command.includes('-N'))
  assert.equal(restartedTunnels.length, 1, 'restart must restore exactly one managed SSH child')
  assert.notEqual(restartedTunnels[0].pid, tunnelsBeforeStop[0].pid, 'restored tunnel must be a fresh child process')

  await stopChild(initiatorChild, initiatorExit)
  await stopChild(responderChild, responderExit)
  await waitFor(allPortsAvailable, { timeoutMs: 8000, intervalMs: 100 })
  await waitFor(() => processesMatching(binDir).length === 0, { timeoutMs: 5000, intervalMs: 100 })
  await rm(root, { recursive: true, force: true })
  assert.equal(existsSync(root), false, 'managed acceptance temp root must be removed')
})
