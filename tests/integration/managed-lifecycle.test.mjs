import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveConfig } from '../../lib/config.js'
import { ManagedCollaboration } from '../../lib/managed/service.js'
import { run as runRemoteHelper } from '../../lib/managed/remote-helper.js'
import { assertPortAvailable, memoryLogger, waitFor, withTempDir } from '../helpers/common.mjs'

const fakeSshSource = resolve(fileURLToPath(new URL('../helpers/fake-ssh-managed.mjs', import.meta.url)))
const logger = memoryLogger().logger

function credentialsDouble() {
  const records = new Map()
  return {
    records,
    service: {
      async modifyRecord(key, update) { records.set(key, await update(records.get(key))) },
      async readRecord(key) { return records.get(key) },
      async deleteRecord(key) { records.delete(key) },
    },
  }
}

function nodeDouble(sessionId) {
  const delivered = []
  return {
    delivered,
    ctx: {
      credentials: undefined,
      agent: {
        session: { header: { id: sessionId, origin: 'ordinary' } },
        steer(message) { delivered.push(message) },
      },
      sessionQuery: {
        async listSessions() { return [{ header: { id: sessionId, origin: 'ordinary' } }] },
        async readTitleSnapshots(ids) {
          return ids.map(id => ({ status: 'fulfilled', value: { session: { id }, title: { title: 'Implementation' } } }))
        },
      },
      workspaceRegistry: { archivedSessionIds: [] },
      agents: { get(id) { return id === sessionId ? this.agent : undefined } },
    },
  }
}

async function fixture(root, options = {}) {
  const host = 'managed-lifecycle-peer'
  const aDir = join(root, 'a-state')
  const bDir = join(root, 'b-state')
  const aLocator = join(root, 'a-locator')
  const bLocator = join(root, 'b-locator')
  await mkdir(root, { recursive: true })
  const makeSsh = async (name, remoteStateDir, transform = source => source) => {
    const path = join(root, name)
    const source = transform(await readFile(fakeSshSource, 'utf8'))
      .replace('__EXPECTED_HOST__', host)
      .replace('__REMOTE_HOME__', remoteStateDir)
    await writeFile(path, source, 'utf8')
    await chmod(path, 0o755)
    return path
  }
  const sshToB = await makeSsh('ssh-to-b', bDir, options.aSshTransform)
  const sshToA = await makeSsh('ssh-to-a', aDir, options.bSshTransform)
  const aSessionId = 'managed-lifecycle-a-session'
  const bSessionId = 'managed-lifecycle-b-session'
  const aCreds = credentialsDouble()
  const bCreds = credentialsDouble()
  const aNode = nodeDouble(aSessionId)
  const bNode = nodeDouble(bSessionId)
  aNode.ctx.agents.agent = aNode.ctx.agent
  bNode.ctx.agents.agent = bNode.ctx.agent
  aNode.ctx.credentials = aCreds.service
  bNode.ctx.credentials = bCreds.service
  const a = new ManagedCollaboration({
    ctx: aNode.ctx,
    stateDir: aDir,
    baseConfig: resolveConfig({ stateDir: aDir }),
    logger,
    sshCommand: sshToB,
    remoteLocatorDir: bLocator,
    locatorDir: aLocator,
  })
  const b = new ManagedCollaboration({
    ctx: bNode.ctx,
    stateDir: bDir,
    baseConfig: resolveConfig({ stateDir: bDir }),
    logger,
    sshCommand: sshToA,
    remoteLocatorDir: aLocator,
    locatorDir: bLocator,
  })
  return {
    host, a, b, aNode, bNode, aCreds, bCreds, aSessionId, bSessionId, aDir, bDir, sshToB,
  }
}

async function establish(value, allowResume = true) {
  return await value.a.connect({
    senderSessionId: value.aSessionId,
    host: value.host,
    targetSession: value.bSessionId,
    allowResume,
    signal: new AbortController().signal,
  })
}

async function readManaged(root, side) {
  return JSON.parse(await readFile(join(root, `${side}-state`, 'managed.json'), 'utf8'))
}

function tokenOf(creds) {
  return [...creds.records.values()][0].payload.token
}

test('default locator is published under DSH_HOME state and withdrawn on stop while durable data remains', async () => {
  await withTempDir('dsh-review-managed-locator-lifecycle-', async (root) => {
    const home = join(root, 'home')
    const stateDir = join(root, 'private-state')
    const locatorDir = join(home, 'state', 'dsh-cooperation')
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = home
    let service
    try {
      const node = nodeDouble('locator-lifecycle-session')
      node.ctx.credentials = credentialsDouble().service
      service = new ManagedCollaboration({
        ctx: node.ctx,
        stateDir,
        baseConfig: resolveConfig({ stateDir }),
        logger,
      })
      await service.start()
      assert.deepEqual(
        JSON.parse(await readFile(join(locatorDir, 'locator.json'), 'utf8')),
        { version: 1, stateDir },
      )
      await assert.rejects(readFile(join(home, 'dsh-cooperation', 'locator.json')), /ENOENT/)
      const nodeId = service.nodeId
      await service.stop()
      await assert.rejects(readFile(join(locatorDir, 'locator.json')), /ENOENT/)
      const durable = JSON.parse(await readFile(join(stateDir, 'managed.json'), 'utf8'))
      assert.equal(durable.nodeId, nodeId)
    } finally {
      await service?.stop().catch(() => {})
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })
})

test('generic managed link reuses its id and rotates shared credentials, carries text both ways, and revokes both sides', async (t) => {
  await withTempDir('dsh-review-managed-lifecycle-', async (root) => {
    const value = await fixture(root)
    t.after(async () => {
      await value.b.stop().catch(() => {})
      await value.a.stop().catch(() => {})
    })
    await value.b.start()
    await value.a.start()
    const first = await establish(value)
    assert.deepEqual(Object.keys(first).sort(), [
      'allow_resume', 'link_id', 'local_node_id', 'local_session_id',
      'ready', 'remote_node_id', 'remote_session_id',
    ])
    assert.equal(first.ready, true)
    assert.equal(first.allow_resume, true)
    assert.equal(value.aCreds.records.size, 1)
    assert.equal(value.bCreds.records.size, 1)
    const firstToken = tokenOf(value.aCreds)
    assert.equal(firstToken, tokenOf(value.bCreds))

    // Sending text that talks about the opposite role or a new task never
    // changes the link: the transport has no direction role at all.
    const refreshed = await establish(value, false)
    assert.equal(refreshed.link_id, first.link_id)
    assert.equal(refreshed.allow_resume, false)
    const rotated = tokenOf(value.aCreds)
    assert.notEqual(rotated, firstToken)
    assert.equal(rotated, tokenOf(value.bCreds))
    const aLinks = value.a.statusFor(value.aSessionId).links
    const bLinks = value.b.statusFor(value.bSessionId).links
    assert.equal(aLinks.length, 1)
    assert.equal(bLinks.length, 1)
    assert.equal(aLinks[0].id, first.link_id)
    assert.equal(bLinks[0].id, first.link_id)
    assert.equal(aLinks[0].allowResume, false)
    assert.equal(bLinks[0].allowResume, false)
    assert.equal('localRole' in aLinks[0], false)
    assert.equal('remoteRole' in bLinks[0], false)
    assert.deepEqual(aLinks[0].localSessionId, value.aSessionId)
    assert.deepEqual(aLinks[0].remoteSessionId, value.bSessionId)
    assert.deepEqual(bLinks[0].localSessionId, value.bSessionId)
    assert.deepEqual(bLinks[0].remoteSessionId, value.aSessionId)

    const forwarded = 'Now acting as the other side; please review this revision. Any plain text is allowed.'
    const sent = await value.a.send({
      linkId: first.link_id,
      senderSessionId: value.aSessionId,
      message: forwarded,
      signal: new AbortController().signal,
    })
    assert.equal(sent.status, 'accepted')
    assert.equal(sent.linkId, first.link_id)
    assert.equal('type' in sent, false)
    assert.equal(value.bNode.delivered.length, 1)
    assert.match(value.bNode.delivered[0].content[0].text, /\[remote-session-message\]/)
    assert.match(value.bNode.delivered[0].content[0].text, new RegExp(`link: ${first.link_id}`))
    assert.equal(value.bNode.delivered[0].content[1].text, forwarded)
    const replyText = 'Plain response in the opposite direction over the very same link.'
    const replied = await value.b.send({
      linkId: first.link_id,
      senderSessionId: value.bSessionId,
      message: replyText,
      signal: new AbortController().signal,
    })
    assert.equal(replied.status, 'accepted')
    assert.equal(replied.linkId, first.link_id)
    assert.equal(value.aNode.delivered.length, 1)
    assert.equal(value.aNode.delivered[0].content[1].text, replyText)

    const refreshedAgain = await establish(value, false)
    assert.equal(refreshedAgain.link_id, first.link_id)
    const refreshedToken = tokenOf(value.aCreds)
    assert.notEqual(refreshedToken, rotated)
    assert.equal(refreshedToken, tokenOf(value.bCreds))
    assert.equal(value.a.statusFor(value.aSessionId).links.length, 1)

    const aManagedBefore = await readManaged(root, 'a')
    const bManagedBefore = await readManaged(root, 'b')
    const aDialPort = aManagedBefore.peers[bManagedBefore.nodeId].connectPort
    const bDialPort = bManagedBefore.peers[aManagedBefore.nodeId].connectPort
    const removed = await value.a.remove({
      senderSessionId: value.aSessionId,
      signal: new AbortController().signal,
    })
    assert.equal(removed.link_id, first.link_id)
    assert.equal(removed.local_removed, true)
    assert.equal(removed.local_credential_revoked, true)
    assert.equal(removed.peer_notified, true)
    assert.equal(removed.peer_credential_revoked, true)
    assert.equal(value.aCreds.records.size, 0)
    assert.equal(value.bCreds.records.size, 0)
    assert.throws(() => value.a.statusFor(value.aSessionId), /not the local endpoint of any configured link/)
    assert.throws(() => value.b.statusFor(value.bSessionId), /not the local endpoint of any configured link/)
    await waitFor(async () => {
      const aState = await readManaged(root, 'a')
      const bState = await readManaged(root, 'b')
      assert.equal(aState.links.length, 0)
      assert.equal(bState.links.length, 0)
      assert.deepEqual(aState.peers, {})
      assert.deepEqual(bState.peers, {})
      await assertPortAvailable('127.0.0.1', aDialPort)
      await assertPortAvailable('127.0.0.1', bDialPort)
      return true
    }, { timeoutMs: 5000, intervalMs: 50 })
  })
})

test('two simultaneous generic connect attempts fail promptly without partial links, then retry cleanly', async (t) => {
  await withTempDir('dsh-review-managed-simultaneous-', async (root) => {
    const value = await fixture(root)
    t.after(async () => {
      await value.b.stop().catch(() => {})
      await value.a.stop().catch(() => {})
    })
    await value.b.start()
    await value.a.start()
    const started = Date.now()
    const [a, b] = await Promise.allSettled([
      establish(value),
      value.b.connect({
        senderSessionId: value.bSessionId,
        host: value.host,
        targetSession: value.aSessionId,
        allowResume: true,
        signal: new AbortController().signal,
      }),
    ])
    assert.equal(a.status === 'fulfilled' && b.status === 'fulfilled', false, 'both conflicting attempts must never succeed')
    for (const settled of [a, b]) {
      if (settled.status === 'rejected') assert.match(String(settled.reason), /another pairing request is in progress/)
    }
    assert.ok(Date.now() - started < 5000, 'busy rejection must not wait for the SSH timeout')
    const aState = await readManaged(root, 'a')
    const bState = await readManaged(root, 'b')
    assert.equal(aState.links.length, bState.links.length)
    assert.ok(aState.links.length <= 1)
    if (aState.links.length === 1) {
      assert.equal(aState.links[0].id, bState.links[0].id)
      assert.deepEqual(aState.links[0].local, { nodeId: aState.nodeId, sessionId: value.aSessionId })
      assert.deepEqual(aState.links[0].remote, { nodeId: bState.nodeId, sessionId: value.bSessionId })
      assert.deepEqual(bState.links[0].local, { nodeId: bState.nodeId, sessionId: value.bSessionId })
      assert.deepEqual(bState.links[0].remote, { nodeId: aState.nodeId, sessionId: value.aSessionId })
      assert.equal(value.aCreds.records.size, 1)
      assert.equal(value.bCreds.records.size, 1)
    } else {
      assert.deepEqual(aState.peers, {})
      assert.deepEqual(bState.peers, {})
      assert.equal(value.aCreds.records.size, 0)
      assert.equal(value.bCreds.records.size, 0)
    }
    const retried = await establish(value)
    assert.equal(typeof retried.link_id, 'string')
    assert.equal(value.a.statusFor(value.aSessionId).links.length, 1)
    assert.equal(value.b.statusFor(value.bSessionId).links.length, 1)
  })
})

test('a tunnel startup failure keeps the same generic link registered on both sides and shared token for retry', async (t) => {
  await withTempDir('dsh-review-managed-tunnel-retry-', async (root) => {
    const failMarker = join(root, 'fail-tunnel')
    await writeFile(failMarker, 'fail next tunnel child', 'utf8')
    const value = await fixture(root, {
      aSshTransform: source => source.replace('__FAIL_TUNNEL_MARKER__', failMarker),
    })
    t.after(async () => {
      await value.b.stop().catch(() => {})
      await value.a.stop().catch(() => {})
    })
    await value.b.start()
    await value.a.start()
    await assert.rejects(
      () => establish(value),
      error => error.code === 'TUNNEL_FAILED' && /registered on both sides/.test(error.message),
    )
    const aState = await readManaged(root, 'a')
    const bState = await readManaged(root, 'b')
    assert.equal(aState.links.length, 1)
    assert.equal(bState.links.length, 1)
    assert.equal(aState.links[0].id, bState.links[0].id)
    assert.deepEqual(aState.links[0].local, { nodeId: aState.nodeId, sessionId: value.aSessionId })
    assert.deepEqual(aState.links[0].remote, { nodeId: bState.nodeId, sessionId: value.bSessionId })
    const linkId = aState.links[0].id
    const firstToken = tokenOf(value.aCreds)
    assert.equal(firstToken, tokenOf(value.bCreds))
    assert.equal(value.a.statusFor(value.aSessionId).links[0].id, linkId)
    assert.equal(value.b.statusFor(value.bSessionId).links[0].id, linkId)

    await rm(failMarker)
    const retried = await establish(value)
    assert.equal(retried.link_id, linkId)
    const rotatedToken = tokenOf(value.aCreds)
    assert.notEqual(rotatedToken, firstToken)
    assert.equal(rotatedToken, tokenOf(value.bCreds))
    const text = 'This text may later describe any business step; transport only carries it.'
    const sent = await value.a.send({
      linkId,
      senderSessionId: value.aSessionId,
      message: text,
      signal: new AbortController().signal,
    })
    assert.equal(sent.status, 'accepted')
    assert.equal(value.bNode.delivered.length, 1)
    assert.equal(value.bNode.delivered[0].content[1].text, text)
  })
})

test('stopping the plugin cancels a pending remote-removal relay without reporting peer confirmation', async (t) => {
  await withTempDir('dsh-review-managed-remove-stop-', async (root) => {
    const hangMarker = join(root, 'hang-relay')
    const relayPidFile = join(root, 'relay.pid')
    const value = await fixture(root, {
      aSshTransform: source => source
        .replace('__HANG_REMOVE_MARKER__', hangMarker)
        .replace('__HANG_REMOVE_PID_FILE__', relayPidFile),
    })
    t.after(async () => {
      await value.b.stop().catch(() => {})
      await value.a.stop().catch(() => {})
    })
    await value.b.start()
    await value.a.start()
    const paired = await establish(value)
    await writeFile(hangMarker, 'hang the next relay invocation', 'utf8')
    const removal = value.a.remove({
      senderSessionId: value.aSessionId,
      signal: new AbortController().signal,
    })
    let relayPid
    try {
      await waitFor(async () => {
        relayPid = Number(await readFile(relayPidFile, 'utf8'))
        return Number.isInteger(relayPid) && relayPid > 0
      }, { timeoutMs: 5000, intervalMs: 25 })
      const started = Date.now()
      await value.a.stop()
      const outcome = await removal
      assert.equal(outcome.link_id, paired.link_id)
      assert.equal(outcome.local_removed, true)
      assert.equal(outcome.peer_notified, false)
      assert.match(outcome.peer_removal_error, /CONNECT_CANCELLED/)
      assert.ok(Date.now() - started < 3000)
      const aState = await readManaged(root, 'a')
      const bState = await readManaged(root, 'b')
      assert.equal(aState.links.length, 0)
      assert.equal(bState.links.length, 1)
      await waitFor(() => {
        try {
          process.kill(relayPid, 0)
          return false
        } catch (error) {
          return error instanceof Error && 'code' in error && error.code === 'ESRCH'
        }
      }, { timeoutMs: 3000, intervalMs: 25 })
    } finally {
      if (Number.isInteger(relayPid) && relayPid > 0) {
        try { process.kill(relayPid, 'SIGKILL') } catch { /* already gone */ }
      }
    }
  })
})

test('accepting peer restores persisted state and credential when runtime activation fails', async (t) => {
  await withTempDir('dsh-review-managed-accept-rollback-', async (root) => {
    const value = await fixture(root)
    t.after(async () => {
      await value.b.stop().catch(() => {})
      await value.a.stop().catch(() => {})
    })
    await value.b.start()
    await value.a.start()
    value.b.runtime.updateConfig = () => { throw new Error('forced peer runtime failure') }
    await assert.rejects(establish(value), error => error.code === 'REMOTE_UPDATE_FAILED')
    const persisted = await readManaged(root, 'b')
    assert.equal(persisted.links.length, 0)
    assert.deepEqual(persisted.peers, {})
    assert.equal(value.bCreds.records.size, 0)
    assert.equal(value.aCreds.records.size, 0)
  })
})

test('initiator restores persisted state and credential on runtime failure, then converges on retry', async (t) => {
  await withTempDir('dsh-review-managed-connect-rollback-', async (root) => {
    const value = await fixture(root)
    t.after(async () => {
      await value.b.stop().catch(() => {})
      await value.a.stop().catch(() => {})
    })
    await value.b.start()
    await value.a.start()
    const originalUpdate = value.a.runtime.updateConfig
    value.a.runtime.updateConfig = () => { throw new Error('forced initiator runtime failure') }
    await assert.rejects(establish(value), error => error.code === 'RUNTIME_UPDATE_FAILED')
    const aPersisted = await readManaged(root, 'a')
    const bPersisted = await readManaged(root, 'b')
    assert.equal(aPersisted.links.length, 0)
    assert.deepEqual(aPersisted.peers, {})
    assert.equal(value.aCreds.records.size, 0)
    assert.equal(bPersisted.links.length, 1)
    assert.equal(value.bCreds.records.size, 1)
    assert.throws(() => value.a.statusFor(value.aSessionId), /not the local endpoint of any configured link/)

    value.a.runtime.updateConfig = originalUpdate
    const recovered = await establish(value)
    assert.equal(recovered.ready, true)
    assert.equal(recovered.link_id, bPersisted.links[0].id)
    const aRecovered = await readManaged(root, 'a')
    assert.equal(aRecovered.links.length, 1)
    assert.equal(aRecovered.links[0].id, recovered.link_id)
  assert.equal(tokenOf(value.aCreds), tokenOf(value.bCreds))
  })
})

test('refresh runtime failure keeps the rotated shared token authoritative for the existing link', async (t) => {
  await withTempDir('dsh-review-managed-refresh-runtime-', async (root) => {
    const value = await fixture(root)
    t.after(async () => {
      await value.b.stop().catch(() => {})
      await value.a.stop().catch(() => {})
    })
    await value.b.start()
    await value.a.start()
    const first = await establish(value)
    const firstToken = tokenOf(value.aCreds)
    const originalUpdate = value.a.runtime.updateConfig
    value.a.runtime.updateConfig = () => { throw new Error('forced refresh runtime failure') }
    await assert.rejects(() => establish(value), error => error.code === 'RUNTIME_UPDATE_FAILED')
    const rotatedToken = tokenOf(value.aCreds)
    assert.notEqual(rotatedToken, firstToken)
    assert.equal(rotatedToken, tokenOf(value.bCreds))
    assert.equal(value.aCreds.records.size, 1)
    const aPersisted = await readManaged(root, 'a')
    const bPersisted = await readManaged(root, 'b')
    assert.equal(aPersisted.links.length, 1)
    assert.equal(bPersisted.links.length, 1)
    assert.equal(aPersisted.links[0].id, first.link_id)
    assert.equal(bPersisted.links[0].id, first.link_id)

    const sent = await value.a.send({
      linkId: first.link_id,
      senderSessionId: value.aSessionId,
      message: 'Plain text after a failed refresh must still use the rotated shared token.',
      signal: new AbortController().signal,
    })
    assert.equal(sent.status, 'accepted')
    assert.equal(value.bNode.delivered.length, 1)

    value.a.runtime.updateConfig = originalUpdate
    const recovered = await establish(value)
    assert.equal(recovered.ready, true)
    assert.equal(recovered.link_id, first.link_id)
    const finalToken = tokenOf(value.aCreds)
    assert.notEqual(finalToken, rotatedToken)
    assert.equal(finalToken, tokenOf(value.bCreds))
    const afterRetry = await value.a.send({
      linkId: first.link_id,
      senderSessionId: value.aSessionId,
      message: 'Plain text after the refresh retry converged.',
      signal: new AbortController().signal,
    })
    assert.equal(afterRetry.status, 'accepted')
    assert.equal(value.bNode.delivered.length, 2)
  })
})

test('refresh local state write failure keeps the rotated token instead of restoring the superseded token', async (t) => {
  await withTempDir('dsh-review-managed-refresh-store-', async (root) => {
    const value = await fixture(root)
    t.after(async () => {
      await value.b.stop().catch(() => {})
      await value.a.stop().catch(() => {})
    })
    await value.b.start()
    await value.a.start()
    const first = await establish(value)
    const firstToken = tokenOf(value.aCreds)
    const originalSave = value.a.store.save.bind(value.a.store)
    let failOnce = true
    value.a.store.save = async (state) => {
      if (failOnce) {
        failOnce = false
        throw new Error('forced local managed state write failure')
      }
      return originalSave(state)
    }
    await assert.rejects(() => establish(value), /forced local managed state write failure/)
    const rotatedToken = tokenOf(value.aCreds)
    assert.notEqual(rotatedToken, firstToken)
    assert.equal(rotatedToken, tokenOf(value.bCreds))
    assert.equal(value.aCreds.records.size, 1)
    const aPersisted = await readManaged(root, 'a')
    const bPersisted = await readManaged(root, 'b')
    assert.equal(aPersisted.links.length, 1)
    assert.equal(bPersisted.links.length, 1)
    assert.equal(aPersisted.links[0].id, first.link_id)
    assert.equal(bPersisted.links[0].id, first.link_id)

    const sent = await value.a.send({
      linkId: first.link_id,
      senderSessionId: value.aSessionId,
      message: 'Plain text after a failed local state write still uses the rotated shared token.',
      signal: new AbortController().signal,
    })
    assert.equal(sent.status, 'accepted')
    assert.equal(value.bNode.delivered.length, 1)

    value.a.store.save = originalSave
    const recovered = await establish(value)
    assert.equal(recovered.ready, true)
    assert.equal(recovered.link_id, first.link_id)
    assert.equal(tokenOf(value.aCreds), tokenOf(value.bCreds))
    assert.notEqual(tokenOf(value.aCreds), rotatedToken)
  })
})

test('control endpoint secret is retired on clean stop and rotated for every activation', async (t) => {
  await withTempDir('dsh-review-managed-control-secret-', async (root) => {
    const value = await fixture(root)
    let restartedService
    t.after(async () => {
      await restartedService?.stop().catch(() => {})
      await value.b.stop().catch(() => {})
      await value.a.stop().catch(() => {})
    })
    await value.b.start()
    await value.a.start()
    const first = await readManaged(root, 'a')
    const oldPort = first.controlPort
    const oldSecret = first.controlSecret
    assert.ok(Number.isInteger(oldPort) && oldPort > 0)
    assert.equal(typeof oldSecret, 'string')

    await value.a.stop()
    const offline = await readManaged(root, 'a')
    assert.equal(offline.controlPort, undefined)
    assert.notEqual(offline.controlSecret, oldSecret)

    // An unrelated process now owns the old control port. A remote helper
    // consulting the stopped state must not send the retired secret there.
    const intruderReceived = []
    const intruderSockets = new Set()
    const intruder = createServer((socket) => {
      intruderSockets.add(socket)
      socket.on('data', chunk => { intruderReceived.push(chunk.toString('utf8')) })
      socket.on('close', () => intruderSockets.delete(socket))
    })
    await new Promise((resolveListen, rejectListen) => {
      intruder.once('error', rejectListen)
      intruder.listen({ host: '127.0.0.1', port: oldPort }, resolveListen)
    })
    try {
      const helperResult = await runRemoteHelper({
        action: 'invite',
        stateDir: value.aDir,
        invite: {
          action: 'invite',
          linkId: 'lnk-after-stop',
          requesterNodeId: 'rc-2222222222222222',
          requesterSessionId: 'requester-session',
          targetSession: value.aSessionId,
          allowResume: true,
        },
      })
      assert.equal(helperResult.ok, false)
      assert.equal(helperResult.error.code, 'REMOTE_PLUGIN_NOT_READY')
      await new Promise(resolveImmediate => setImmediate(resolveImmediate))
      assert.deepEqual(intruderReceived, [])
    } finally {
      for (const socket of intruderSockets) socket.destroy()
      await new Promise(resolveClose => intruder.close(resolveClose))
    }

    restartedService = new ManagedCollaboration({
      ctx: value.aNode.ctx,
      stateDir: value.aDir,
      baseConfig: resolveConfig({ stateDir: value.aDir }),
      logger,
      sshCommand: value.sshToB,
      locatorDir: join(root, 'a-locator'),
      remoteLocatorDir: join(root, 'b-locator'),
    })
    await restartedService.start()
    const restarted = await readManaged(root, 'a')
    assert.ok(Number.isInteger(restarted.controlPort) && restarted.controlPort > 0)
    assert.notEqual(restarted.controlPort, oldPort)
    assert.notEqual(restarted.controlSecret, oldSecret)

    const controlRequest = payload => new Promise((resolveResponse, rejectResponse) => {
      const socket = connect({ host: '127.0.0.1', port: restarted.controlPort })
      let text = ''
      socket.once('error', rejectResponse)
      socket.once('connect', () => {
        socket.write(`${JSON.stringify(payload)}\n`)
      })
      socket.on('data', (chunk) => {
        text += chunk.toString('utf8')
        const newline = text.indexOf('\n')
        if (newline < 0) return
        socket.destroy()
        resolveResponse(JSON.parse(text.slice(0, newline)))
      })
    })
    const request = secret => ({
      action: 'remove',
      secret,
      requesterNodeId: 'rc-2222222222222222',
      linkId: 'lnk-not-present',
    })
    const stale = await controlRequest(request(oldSecret))
    assert.equal(stale.ok, false)
    assert.equal(stale.error.code, 'CONTROL_AUTHENTICATION_FAILED')
    const current = await controlRequest(request(restarted.controlSecret))
    assert.equal(current.ok, true)
    assert.equal(current.result.removed, false)
  })
})

test('a stopping instance retires its control endpoint under the lock before a successor starts', async (t) => {
  await withTempDir('dsh-review-managed-control-lock-', async (root) => {
    const value = await fixture(root)
    let successor
    t.after(async () => {
      await successor?.stop().catch(() => {})
      await value.b.stop().catch(() => {})
      await value.a.stop().catch(() => {})
    })
    await value.b.start()
    await value.a.start()
    const originalSave = value.a.store.save.bind(value.a.store)
    let offlineSaveStarted
    let releaseOfflineSave
    const enteredOfflineSave = new Promise(resolve => { offlineSaveStarted = resolve })
    const holdOfflineSave = new Promise(resolve => { releaseOfflineSave = resolve })
    let holdNextOfflineSave = true
    value.a.store.save = async (state, createDirectory = true) => {
      if (holdNextOfflineSave && state.controlPort === undefined) {
        holdNextOfflineSave = false
        offlineSaveStarted()
        await holdOfflineSave
      }
      return originalSave(state, createDirectory)
    }
    const makeSuccessor = () => new ManagedCollaboration({
      ctx: value.aNode.ctx,
      stateDir: value.aDir,
      baseConfig: resolveConfig({ stateDir: value.aDir }),
      logger,
      sshCommand: value.sshToB,
      locatorDir: join(root, 'a-locator'),
      remoteLocatorDir: join(root, 'b-locator'),
    })

    const stopping = value.a.stop()
    await enteredOfflineSave
    // The old instance still owns the instance lock while retiring its
    // endpoint state, so a successor cannot load or overwrite managed.json.
    const blockedSuccessor = makeSuccessor()
    await assert.rejects(() => blockedSuccessor.start(), /already in use by process/)
    await blockedSuccessor.stop().catch(() => {})
    releaseOfflineSave()
    await stopping

    successor = makeSuccessor()
    await successor.start()
    const active = await readManaged(root, 'a')
    assert.ok(Number.isInteger(active.controlPort) && active.controlPort > 0)
    assert.equal(active.controlSecret, successor.state.controlSecret)
    const current = await new Promise((resolveResponse, rejectResponse) => {
      const socket = connect({ host: '127.0.0.1', port: active.controlPort })
      let text = ''
      socket.once('error', rejectResponse)
      socket.once('connect', () => {
        socket.write(`${JSON.stringify({
          action: 'remove',
          secret: active.controlSecret,
          requesterNodeId: 'rc-2222222222222222',
          linkId: 'lnk-not-present',
        })}\n`)
      })
      socket.on('data', (chunk) => {
        text += chunk.toString('utf8')
        const newline = text.indexOf('\n')
        if (newline < 0) return
        socket.destroy()
        resolveResponse(JSON.parse(text.slice(0, newline)))
      })
    })
    assert.equal(current.ok, true)
  })
})

test('stopping during startup lets activation unwind and closes the listener and control endpoint', async (t) => {
  await withTempDir('dsh-review-managed-start-stop-', async (root) => {
    const value = await fixture(root)
    t.after(async () => {
      await value.b.stop().catch(() => {})
      await value.a.stop().catch(() => {})
    })
    const originalStartControl = value.a.startControlServer.bind(value.a)
    let controlPort
    let entered
    let releaseStartup
    const enteredControl = new Promise((resolve) => { entered = resolve })
    const holdStartup = new Promise((resolve) => { releaseStartup = resolve })
    value.a.startControlServer = async (secret) => {
      entered()
      await holdStartup
      controlPort = await originalStartControl(secret)
      return controlPort
    }

    const starting = value.a.start()
    await enteredControl
    const stopping = value.a.stop()
    try {
      releaseStartup()
      await assert.rejects(starting, error => error.code === 'NOT_RUNNING')
      await stopping
      assert.equal(value.a.runtime, undefined)
      assert.equal(value.a.control, undefined)
      assert.equal(value.a.lock, undefined)
      const persisted = await readManaged(root, 'a')
      assert.ok(Number.isInteger(controlPort) && controlPort > 0)
      await assertPortAvailable('127.0.0.1', persisted.listenerPort)
      await assertPortAvailable('127.0.0.1', controlPort)
    } finally {
      releaseStartup()
      await Promise.allSettled([starting, stopping])
    }
  })
})

test('reconnecting the same remote node through another SSH alias adopts the new route with a matching token', async (t) => {
  await withTempDir('dsh-review-managed-alias-', async (root) => {
    const alias = 'managed-lifecycle-alias'
    const value = await fixture(root, {
      aSshTransform: source => source.replace(
        'if (host !== EXPECTED_HOST) process.exit(3)',
        `if (host !== EXPECTED_HOST && host !== '${alias}') process.exit(3)`,
      ),
    })
    t.after(async () => {
      await value.b.stop().catch(() => {})
      await value.a.stop().catch(() => {})
    })
    await value.b.start()
    await value.a.start()
    const first = await establish(value)
    const firstToken = tokenOf(value.aCreds)
    assert.equal(firstToken, tokenOf(value.bCreds))

    const migrated = await value.a.connect({
      senderSessionId: value.aSessionId,
      host: alias,
      targetSession: value.bSessionId,
      allowResume: true,
      signal: new AbortController().signal,
    })
    assert.equal(migrated.ready, true)
    assert.equal(migrated.link_id, first.link_id)
    const rotatedToken = tokenOf(value.aCreds)
    assert.notEqual(rotatedToken, firstToken)
    assert.equal(rotatedToken, tokenOf(value.bCreds))
    assert.equal(value.aCreds.records.size, 1)
    assert.equal(value.bCreds.records.size, 1)
    const aManaged = await readManaged(root, 'a')
    const bManaged = await readManaged(root, 'b')
    assert.equal(aManaged.links.length, 1)
    assert.equal(aManaged.links[0].id, first.link_id)
    assert.equal(aManaged.peers[bManaged.nodeId].tunnel.host, alias)

    const sent = await value.a.send({
      linkId: first.link_id,
      senderSessionId: value.aSessionId,
      message: 'Plain text after adopting the replacement SSH alias.',
      signal: new AbortController().signal,
    })
    assert.equal(sent.status, 'accepted')
    assert.equal(value.bNode.delivered.length, 1)
    assert.equal(value.bNode.delivered[0].content[1].text, 'Plain text after adopting the replacement SSH alias.')

    const removed = await value.a.remove({
      senderSessionId: value.aSessionId,
      signal: new AbortController().signal,
    })
    assert.equal(removed.local_removed, true)
    assert.equal(removed.local_credential_revoked, true)
    assert.equal(removed.peer_notified, true)
    assert.equal(removed.peer_credential_revoked, true)
    assert.equal(value.aCreds.records.size, 0)
    assert.equal(value.bCreds.records.size, 0)
  })
})

test('concurrent connect calls from the same side serialize and leave one link with the final shared token', async (t) => {
  await withTempDir('dsh-review-managed-concurrent-same-side-', async (root) => {
    const value = await fixture(root)
    t.after(async () => {
      await value.b.stop().catch(() => {})
      await value.a.stop().catch(() => {})
    })
    await value.b.start()
    await value.a.start()
    const [first, second] = await Promise.all([establish(value), establish(value)])
    assert.equal(first.ready, true)
    assert.equal(second.ready, true)
    assert.equal(first.link_id, second.link_id)
    assert.equal(value.a.statusFor(value.aSessionId).links.length, 1)
    assert.equal(value.b.statusFor(value.bSessionId).links.length, 1)
    assert.equal(value.aCreds.records.size, 1)
    assert.equal(value.bCreds.records.size, 1)
    assert.equal(tokenOf(value.aCreds), tokenOf(value.bCreds))
    const sent = await value.a.send({
      linkId: first.link_id,
      senderSessionId: value.aSessionId,
      message: 'The serialized registration leaves a usable shared credential.',
      signal: new AbortController().signal,
    })
    assert.equal(sent.status, 'accepted')
  assert.equal(value.bNode.delivered.length, 1)
  })
})

test('reverse connect and local-only revocation converge on the existing single tunnel owner and route', async (t) => {
  await withTempDir('dsh-review-managed-reverse-', async (root) => {
    const value = await fixture(root)
    t.after(async () => {
      await value.b.stop().catch(() => {})
      await value.a.stop().catch(() => {})
    })
    await value.b.start()
    await value.a.start()
    const first = await establish(value)
    const aInitial = await readManaged(root, 'a')
    const bInitial = await readManaged(root, 'b')
    const aNodeId = aInitial.nodeId
    const bNodeId = bInitial.nodeId
    assert.ok(aInitial.peers[bNodeId].tunnel !== undefined)
    assert.equal(bInitial.peers[aNodeId].tunnel, undefined)

    // The side without a tunnel initiates a reverse connect. The accepting
    // side already owns a working tunnel and must remain the sole owner.
    const reverse = await value.b.connect({
      senderSessionId: value.bSessionId,
      host: value.host,
      targetSession: value.aSessionId,
      allowResume: true,
      signal: new AbortController().signal,
    })
    assert.equal(reverse.ready, true)
    assert.equal(reverse.link_id, first.link_id)
    let aManaged = await readManaged(root, 'a')
    let bManaged = await readManaged(root, 'b')
    assert.ok(aManaged.peers[bNodeId].tunnel !== undefined)
    assert.equal(bManaged.peers[aNodeId].tunnel, undefined)
    assert.equal(bManaged.peers[aNodeId].connectPort, bInitial.peers[aNodeId].connectPort)
    assert.equal(value.b.tunnels.entries.size, 0, 'the reverse side must not start a competing tunnel')
    assert.equal(value.a.tunnels.entries.size, 1)

    const fromB = await value.b.send({
      linkId: first.link_id,
      senderSessionId: value.bSessionId,
      message: 'Plain text from the reverse-initiating side over the existing tunnel.',
      signal: new AbortController().signal,
    })
    assert.equal(fromB.status, 'accepted')
    assert.equal(value.aNode.delivered.length, 1)
    const fromA = await value.a.send({
      linkId: first.link_id,
      senderSessionId: value.aSessionId,
      message: 'Plain reply from the tunnel-owning side.',
      signal: new AbortController().signal,
    })
    assert.equal(fromA.status, 'accepted')
    assert.equal(value.bNode.delivered.length, 1)

    // The invited side may revoke only locally while the tunnel owner keeps
    // the link. Reconnecting from that side must adopt the still-bound
    // requester loopback port instead of starting a conflicting tunnel.
    const localOnly = await value.b.remove({
      senderSessionId: value.bSessionId,
      signal: new AbortController().signal,
    })
    assert.equal(localOnly.local_removed, true)
    assert.equal(localOnly.local_credential_revoked, true)
    assert.equal(localOnly.peer_notified, false)
    assert.equal(localOnly.peer_credential_revoked, false)
    assert.deepEqual((await readManaged(root, 'b')).peers, {})
    aManaged = await readManaged(root, 'a')
    assert.ok(aManaged.peers[bNodeId].tunnel !== undefined)

    const reconnected = await value.b.connect({
      senderSessionId: value.bSessionId,
      host: value.host,
      targetSession: value.aSessionId,
      allowResume: true,
      signal: new AbortController().signal,
    })
    assert.equal(reconnected.ready, true)
    assert.equal(reconnected.link_id, first.link_id)
    aManaged = await readManaged(root, 'a')
    bManaged = await readManaged(root, 'b')
    assert.ok(aManaged.peers[bNodeId].tunnel !== undefined)
    assert.equal(bManaged.peers[aNodeId].tunnel, undefined)
    assert.equal(bManaged.peers[aNodeId].connectPort, aManaged.peers[bNodeId].tunnel.remoteForwardPort)
    assert.equal(tokenOf(value.aCreds), tokenOf(value.bCreds))
    assert.equal(value.b.tunnels.entries.size, 0)
    assert.equal(value.a.tunnels.entries.size, 1)

    const afterReconnect = await value.b.send({
      linkId: first.link_id,
      senderSessionId: value.bSessionId,
      message: 'Plain text after local-only revocation and reverse reconnect.',
      signal: new AbortController().signal,
    })
    assert.equal(afterReconnect.status, 'accepted')
    assert.equal(value.aNode.delivered.length, 2)

    const removed = await value.a.remove({
      senderSessionId: value.aSessionId,
      signal: new AbortController().signal,
    })
    assert.equal(removed.local_removed, true)
    assert.equal(removed.local_credential_revoked, true)
    assert.equal(removed.peer_notified, true)
    assert.equal(removed.peer_credential_revoked, true)
    assert.equal(value.aCreds.records.size, 0)
    assert.equal(value.bCreds.records.size, 0)
    assert.equal(value.a.tunnels.entries.size, 0)
    assert.equal(value.b.tunnels.entries.size, 0)
  })
})

test('reverse connect restores a previously failed initiator tunnel before claiming ownership', async (t) => {
  await withTempDir('dsh-review-managed-reverse-restore-', async (root) => {
    const failMarker = join(root, 'fail-tunnel')
    await writeFile(failMarker, 'fail next tunnel child', 'utf8')
    const value = await fixture(root, {
      aSshTransform: source => source.replace('__FAIL_TUNNEL_MARKER__', failMarker),
    })
    t.after(async () => {
      await value.b.stop().catch(() => {})
      await value.a.stop().catch(() => {})
    })
    await value.b.start()
    await value.a.start()
    await assert.rejects(() => establish(value), error => error.code === 'TUNNEL_FAILED')
    const failedA = await readManaged(root, 'a')
    const failedB = await readManaged(root, 'b')
    const aNodeId = failedA.nodeId
    const bNodeId = failedB.nodeId
    assert.equal(failedA.links.length, 1)
    assert.ok(failedA.peers[bNodeId].tunnel !== undefined)
    assert.equal(value.a.tunnels.entries.size, 0, 'the failed tunnel has no supervised child')

    await rm(failMarker)
    const reverse = await value.b.connect({
      senderSessionId: value.bSessionId,
      host: value.host,
      targetSession: value.aSessionId,
      allowResume: true,
      signal: new AbortController().signal,
    })
    assert.equal(reverse.ready, true)
    assert.equal(reverse.link_id, failedA.links[0].id)
    const aManaged = await readManaged(root, 'a')
    const bManaged = await readManaged(root, 'b')
    assert.ok(aManaged.peers[bNodeId].tunnel !== undefined)
    assert.equal(bManaged.peers[aNodeId].tunnel, undefined)
    assert.equal(value.a.tunnels.entries.size, 1, 'the accepting side restores its recorded tunnel')
    assert.equal(value.b.tunnels.entries.size, 0)
    assert.equal(tokenOf(value.aCreds), tokenOf(value.bCreds))

    const fromB = await value.b.send({
      linkId: reverse.link_id,
      senderSessionId: value.bSessionId,
      message: 'Plain text through the restored accepting-side tunnel.',
      signal: new AbortController().signal,
    })
    assert.equal(fromB.status, 'accepted')
    assert.equal(value.aNode.delivered.length, 1)
    const fromA = await value.a.send({
      linkId: reverse.link_id,
      senderSessionId: value.aSessionId,
      message: 'Plain reply from the restored tunnel owner.',
      signal: new AbortController().signal,
    })
    assert.equal(fromA.status, 'accepted')
    assert.equal(value.bNode.delivered.length, 1)

    const removed = await value.a.remove({
      senderSessionId: value.aSessionId,
      signal: new AbortController().signal,
    })
    assert.equal(removed.peer_notified, true)
    assert.equal(removed.peer_credential_revoked, true)
    assert.equal(value.a.tunnels.entries.size, 0)
    assert.equal(value.aCreds.records.size, 0)
    assert.equal(value.bCreds.records.size, 0)
  })
})

test('reverse connect transfers tunnel ownership when the recorded initiator tunnel cannot be restored', async (t) => {
  await withTempDir('dsh-review-managed-reverse-transfer-', async (root) => {
    const failMarker = join(root, 'fail-tunnel')
    await writeFile(failMarker, 'fail next tunnel child', 'utf8')
    const value = await fixture(root, {
      aSshTransform: source => source.replace('__FAIL_TUNNEL_MARKER__', failMarker),
    })
    t.after(async () => {
      await value.b.stop().catch(() => {})
      await value.a.stop().catch(() => {})
    })
    await value.b.start()
    await value.a.start()
    await assert.rejects(() => establish(value), error => error.code === 'TUNNEL_FAILED')
    const failedA = await readManaged(root, 'a')
    const failedB = await readManaged(root, 'b')
    const aNodeId = failedA.nodeId
    const bNodeId = failedB.nodeId
    assert.equal(value.a.tunnels.entries.size, 0)

    // The recorded tunnel still cannot start on A. The reverse request must
    // then hand forwarding to B and persist A's peer without a tunnel, rather
    // than returning a ready link that both sides believe A is forwarding.
    const reverse = await value.b.connect({
      senderSessionId: value.bSessionId,
      host: value.host,
      targetSession: value.aSessionId,
      allowResume: true,
      signal: new AbortController().signal,
    })
    assert.equal(reverse.ready, true)
    assert.equal(reverse.link_id, failedA.links[0].id)
    const aManaged = await readManaged(root, 'a')
    const bManaged = await readManaged(root, 'b')
    assert.equal(aManaged.peers[bNodeId].tunnel, undefined)
    assert.ok(bManaged.peers[aNodeId].tunnel !== undefined)
    assert.equal(value.a.tunnels.entries.size, 0)
    assert.equal(value.b.tunnels.entries.size, 1)
    assert.equal(tokenOf(value.aCreds), tokenOf(value.bCreds))

    const fromB = await value.b.send({
      linkId: reverse.link_id,
      senderSessionId: value.bSessionId,
      message: 'Plain text through the transferred tunnel owner.',
      signal: new AbortController().signal,
    })
    assert.equal(fromB.status, 'accepted')
    assert.equal(value.aNode.delivered.length, 1)
    const fromA = await value.a.send({
      linkId: reverse.link_id,
      senderSessionId: value.aSessionId,
      message: 'Plain reply through the transferred forwarding route.',
      signal: new AbortController().signal,
    })
    assert.equal(fromA.status, 'accepted')
    assert.equal(value.bNode.delivered.length, 1)

    const removed = await value.b.remove({
      senderSessionId: value.bSessionId,
      signal: new AbortController().signal,
    })
    assert.equal(removed.local_credential_revoked, true)
    assert.equal(removed.peer_notified, true)
    assert.equal(removed.peer_credential_revoked, true)
    assert.equal(value.b.tunnels.entries.size, 0)
    assert.equal(value.aCreds.records.size, 0)
    assert.equal(value.bCreds.records.size, 0)
  })
})
