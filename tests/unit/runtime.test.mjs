import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { resolveRuntimeConfig } from '../../lib/config.js'
import { acceptedAck } from '../../lib/protocol/validate.js'
import { CollaborationRuntime } from '../../lib/runtime/collaboration.js'
import { MemoryStateStore, StateRepository } from '../../lib/state/store.js'
import { messageKey } from '../../lib/state/types.js'
import { memoryLogger, waitFor } from '../helpers/common.mjs'

const NOW = new Date('2026-12-19T00:00:00.000Z')
const STATE_DIR = join(tmpdir(), 'dsh-review-remote-session-test')
const LINK_ID = 'lnk-1'
const LOCAL_SESSION = 'local-session'
const REMOTE_SESSION = 'remote-session'

class FakeTransport {
  constructor(config, handlers) {
    this.handlers = handlers
    this.peerIds = Object.keys(config.transport.peers)
    this.connections = new Set(this.peerIds)
    this.sent = []
    this.ensureCalls = []
    this.ensureHandler = undefined
    this.listening = config.transport.listen ? { host: '127.0.0.1', port: 47800 } : undefined
  }

  async start() {}
  async stop() { this.connections.clear() }
  updateConfig(config) {
    this.peerIds = Object.keys(config.peers)
  }

  async ensureConnection(peerNodeId, signal) {
    this.ensureCalls.push({ peerNodeId, signal })
    if (this.ensureHandler !== undefined) return this.ensureHandler(peerNodeId, signal)
    if (!this.connections.has(peerNodeId)) throw new Error('no authenticated connection')
  }

  async sendEnvelope(peerNodeId, envelope) {
    if (!this.connections.has(peerNodeId)) throw new Error('no connection')
    this.sent.push({ peerNodeId, envelope: structuredClone(envelope) })
  }

  hasConnection(peerNodeId) { return this.connections.has(peerNodeId) }

  status() {
    return {
      ...(this.listening === undefined ? {} : { listening: this.listening }),
      peers: this.peerIds.map(peerId => ({
        peerId,
        state: this.connections.has(peerId) ? 'connected' : 'waiting',
        connected: this.connections.has(peerId),
      })),
    }
  }

  receiveEnvelope(peerNodeId, envelope) { return this.handlers.handleEnvelope(peerNodeId, envelope) }
  receiveAck(peerNodeId, ack) { this.handlers.handleAck(peerNodeId, ack) }
  disconnect(peerNodeId) {
    this.connections.delete(peerNodeId)
    this.handlers.handlePeerDisconnected(peerNodeId)
  }
}

class FakeGateway {
  constructor() {
    this.deliveries = []
    this.handler = async (_request, sequence) => ({ status: 'delivered', deliveredMessageId: `dsh-${sequence}` })
  }
  async deliver(request) {
    this.deliveries.push({ envelope: structuredClone(request.envelope), allowResume: request.allowResume })
    return this.handler(request, this.deliveries.length)
  }
}

function senderRaw(overrides = {}) {
  return {
    nodeId: 'mac',
    stateDir: STATE_DIR,
    transport: {
      listen: { host: '127.0.0.1', port: 0 },
      peers: { win: { tokenRef: 'WIN_TOKEN' } },
      maxMessagesPerMinute: 1000,
      ...(overrides.transport ?? {}),
    },
    links: [{
      id: LINK_ID,
      local: { nodeId: 'mac', sessionId: LOCAL_SESSION },
      remote: { nodeId: 'win', sessionId: REMOTE_SESSION },
      allowResume: false,
    }],
    ...(overrides.config ?? {}),
  }
}

function receiverRaw(overrides = {}) {
  return {
    nodeId: 'win',
    stateDir: STATE_DIR,
    transport: {
      peers: {
        mac: { tokenRef: 'MAC_TOKEN', connect: { host: '127.0.0.1', port: 47800 } },
      },
      maxMessagesPerMinute: 1000,
      ...(overrides.transport ?? {}),
    },
    links: [{
      id: LINK_ID,
      local: { nodeId: 'win', sessionId: REMOTE_SESSION },
      remote: { nodeId: 'mac', sessionId: LOCAL_SESSION },
      allowResume: true,
    }],
    ...(overrides.config ?? {}),
  }
}

function makeSenderConfig(options = {}) { return resolveRuntimeConfig(senderRaw(options)) }
function makeReceiverConfig(options = {}) { return resolveRuntimeConfig(receiverRaw(options)) }

function senderSend(controller = new AbortController()) {
  return {
    linkId: LINK_ID,
    senderSessionId: LOCAL_SESSION,
    message: 'Plain text without any protocol-level type or role.',
    signal: controller.signal,
  }
}

function makeInboundEnvelope(overrides = {}) {
  return {
    v: 2,
    linkId: LINK_ID,
    messageId: 'inbound-1',
    sender: { nodeId: 'mac', sessionId: LOCAL_SESSION },
    target: { nodeId: 'win', sessionId: REMOTE_SESSION },
    content: 'Any text can cross the link; the plugin never interprets it.',
    sentAt: '2026-12-18T00:00:00.000Z',
    ...overrides,
  }
}

function receiptFor(envelope, deliveredMessageId = 'dsh-inbound-1') {
  return {
    linkId: envelope.linkId,
    messageId: envelope.messageId,
    targetSessionId: envelope.target.sessionId,
    deliveredMessageId,
  }
}

async function createFixture(config, options = {}) {
  const store = options.store ?? new MemoryStateStore()
  const now = options.now ?? (() => NOW)
  const repository = await StateRepository.open(store, { now, retentionDays: 30 })
  const gateway = options.gateway ?? new FakeGateway()
  const logs = memoryLogger()
  let nextId = options.nextId ?? 1
  const runtime = new CollaborationRuntime({
    config,
    repository,
    gateway,
    transportFactory: handlers => new FakeTransport(config, handlers),
    logger: logs.logger,
    now,
    newMessageId: options.newMessageId ?? (() => `msg-${nextId++}`),
  })
  await runtime.start()
  return { runtime, repository, gateway, transport: runtime.transport, logs }
}

async function sendAcceptedFixture(t, configOptions = {}) {
  const fixture = await createFixture(makeSenderConfig(configOptions))
  t.after(() => fixture.runtime.stop())
  return fixture
}

test('send derives generic sender and target, persists accepted receipt, and does not log the body', async (t) => {
  const { runtime, transport, repository, logs } = await sendAcceptedFixture(t)
  const pending = runtime.send(senderSend())
  await waitFor(() => transport.sent.length === 1)
  const { envelope } = transport.sent[0]
  assert.equal(transport.sent[0].peerNodeId, 'win')
  assert.deepEqual(envelope.sender, { nodeId: 'mac', sessionId: LOCAL_SESSION })
  assert.deepEqual(envelope.target, { nodeId: 'win', sessionId: REMOTE_SESSION })
  assert.equal('type' in envelope, false)
  assert.equal('metadata' in envelope, false)
  assert.equal('role' in envelope.sender, false)
  transport.receiveAck('win', {
    messageId: envelope.messageId,
    linkId: LINK_ID,
    status: 'accepted',
    receipt: receiptFor(envelope, 'dsh-out-1'),
  })
  const result = await pending
  assert.equal(result.status, 'accepted')
  assert.equal(result.linkId, LINK_ID)
  assert.equal(result.receipt?.deliveredMessageId, 'dsh-out-1')
  assert.equal(result.duplicate, undefined)
  assert.equal('type' in result, false)
  const record = repository.snapshot().outbox[messageKey(LINK_ID, envelope.messageId)]
  assert.equal(record.state, 'accepted')
  assert.equal(record.receipt?.deliveredMessageId, 'dsh-out-1')
  assert.equal(logs.messages.some(message => message.includes('Plain text without')), false)
})

test('send rejects unauthorized callers, missing links, and missing connections', async (t) => {
  const { runtime, transport, repository } = await sendAcceptedFixture(t)
  await assert.rejects(runtime.send({ ...senderSend(), linkId: 'missing' }), error => error.code === 'LINK_NOT_FOUND')
  await assert.rejects(runtime.send({ ...senderSend(), senderSessionId: 'other-session' }), error => error.code === 'NOT_AUTHORIZED_SENDER')
  transport.connections.clear()
  await assert.rejects(runtime.send(senderSend()), error => error.code === 'CONNECTION_FAILED')
  assert.deepEqual(repository.snapshot().outbox, {})
  assert.equal(transport.sent.length, 0)
  assert.equal(transport.ensureCalls.length, 1)
})

test('send waits for an on-demand connection before persisting or transmitting', async (t) => {
  const { runtime, transport, repository } = await createFixture(makeSenderConfig())
  t.after(() => runtime.stop())
  transport.connections.clear()
  transport.ensureHandler = async (peerNodeId) => {
    assert.deepEqual(repository.snapshot().outbox, {})
    transport.connections.add(peerNodeId)
  }
  const pending = runtime.send(senderSend())
  await waitFor(() => transport.sent.length === 1)
  assert.equal(transport.ensureCalls.length, 1)
  assert.equal(transport.ensureCalls[0].peerNodeId, 'win')
  assert.equal(transport.ensureCalls[0].signal.aborted, false)
  const { envelope } = transport.sent[0]
  transport.receiveAck('win', {
    messageId: envelope.messageId,
    linkId: LINK_ID,
    status: 'accepted',
    receipt: receiptFor(envelope, 'dsh-on-demand-1'),
  })
  assert.equal((await pending).status, 'accepted')
  assert.equal(repository.snapshot().outbox[messageKey(LINK_ID, envelope.messageId)].attempts, 1)
})

test('connection failure or cancellation before persistence leaves no outbox record', async (t) => {
  const failed = await createFixture(makeSenderConfig())
  t.after(() => failed.runtime.stop())
  failed.transport.connections.clear()
  failed.transport.ensureHandler = async () => { throw new Error('connection refused') }
  await assert.rejects(failed.runtime.send(senderSend()), error => error.code === 'CONNECTION_FAILED' && error.message.includes('connection refused'))
  assert.deepEqual(failed.repository.snapshot().outbox, {})
  assert.equal(failed.transport.sent.length, 0)

  const cancelled = await createFixture(makeSenderConfig())
  t.after(() => cancelled.runtime.stop())
  cancelled.transport.connections.clear()
  cancelled.transport.ensureHandler = (_peerNodeId, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('wait cancelled')), { once: true })
  })
  const controller = new AbortController()
  const pending = cancelled.runtime.send(senderSend(controller))
  await waitFor(() => cancelled.transport.ensureCalls.length === 1)
  controller.abort()
  await assert.rejects(pending, error => error.code === 'SEND_ABORTED')
  assert.deepEqual(cancelled.repository.snapshot().outbox, {})
  assert.equal(cancelled.transport.sent.length, 0)
})

test('send and retry re-check the configured link after a waiting connection attempt', async (t) => {
  const sender = await createFixture(makeSenderConfig())
  t.after(() => sender.runtime.stop())
  sender.transport.connections.clear()
  let releaseEnsure
  const ensureStarted = new Promise((resolveStarted) => {
    sender.transport.ensureHandler = async (peerNodeId) => {
      resolveStarted()
      await new Promise((resolveRelease) => { releaseEnsure = resolveRelease })
      sender.transport.connections.add(peerNodeId)
    }
  })
  const pendingSend = sender.runtime.send(senderSend())
  await ensureStarted
  // The peer remains configured for other links, but this link is revoked
  // before the pending on-demand connection finishes.
  sender.runtime.updateConfig(makeSenderConfig({ config: { links: [] } }))
  releaseEnsure()
  await assert.rejects(pendingSend, error => error.code === 'LINK_NOT_FOUND')
  assert.deepEqual(sender.repository.snapshot().outbox, {})
  assert.equal(sender.transport.sent.length, 0)

  const retrying = await sendAcceptedFixture(t, { transport: { ackTimeoutMs: 20 } })
  const first = retrying.runtime.send(senderSend())
  await waitFor(() => retrying.transport.sent.length === 1)
  const original = retrying.transport.sent[0].envelope
  assert.equal((await first).status, 'unknown')
  const key = messageKey(LINK_ID, original.messageId)
  retrying.transport.connections.clear()
  let releaseRetryEnsure
  const retryEnsureStarted = new Promise((resolveStarted) => {
    retrying.transport.ensureHandler = async (peerNodeId) => {
      resolveStarted()
      await new Promise((resolveRelease) => { releaseRetryEnsure = resolveRelease })
      retrying.transport.connections.add(peerNodeId)
    }
  })
  const pendingRetry = retrying.runtime.retry({
    linkId: LINK_ID,
    messageId: original.messageId,
    senderSessionId: LOCAL_SESSION,
    signal: new AbortController().signal,
  })
  await retryEnsureStarted
  retrying.runtime.updateConfig(makeSenderConfig({ config: { links: [] } }))
  releaseRetryEnsure()
  await assert.rejects(pendingRetry, error => error.code === 'LINK_NOT_FOUND')
  assert.equal(retrying.repository.snapshot().outbox[key].state, 'unknown')
  assert.equal(retrying.repository.snapshot().outbox[key].attempts, 1)
  assert.equal(retrying.transport.sent.length, 1)
})

test('peer rejection is rejected and not retryable with the same message id', async (t) => {
  const { runtime, transport, repository } = await sendAcceptedFixture(t)
  const pending = runtime.send(senderSend())
  await waitFor(() => transport.sent.length === 1)
  const { envelope } = transport.sent[0]
  transport.receiveAck('win', { messageId: envelope.messageId, linkId: LINK_ID, status: 'rejected', code: 'TARGET_ARCHIVED', message: 'target is archived' })
  const result = await pending
  assert.equal(result.status, 'rejected')
  assert.equal(result.error?.code, 'TARGET_ARCHIVED')
  assert.equal(repository.snapshot().outbox[messageKey(LINK_ID, envelope.messageId)].state, 'rejected')
  await assert.rejects(runtime.retry({ linkId: LINK_ID, messageId: envelope.messageId, senderSessionId: LOCAL_SESSION, signal: new AbortController().signal }), error => error.code === 'NOT_RETRYABLE')
})

test('timeout and late acknowledgement distinguish unknown from accepted', async (t) => {
  const { runtime, transport, repository } = await sendAcceptedFixture(t, { transport: { ackTimeoutMs: 20 } })
  const pending = runtime.send(senderSend())
  await waitFor(() => transport.sent.length === 1)
  const { envelope } = transport.sent[0]
  const result = await pending
  assert.equal(result.status, 'unknown')
  assert.equal(result.error?.code, 'ACK_TIMEOUT')
  const key = messageKey(LINK_ID, envelope.messageId)
  assert.equal(repository.snapshot().outbox[key].state, 'unknown')
  transport.receiveAck('win', { messageId: envelope.messageId, linkId: LINK_ID, status: 'accepted', receipt: receiptFor(envelope, 'dsh-late-1') })
  await waitFor(() => repository.snapshot().outbox[key].state === 'accepted')
  assert.equal(repository.snapshot().outbox[key].receipt?.deliveredMessageId, 'dsh-late-1')
})

test('failed unknown-state persistence stays reportable and explicitly retryable', async (t) => {
  class FailUnknownSaveStore extends MemoryStateStore {
    failUnknown = true
    async save(value) {
      const record = Object.values(value.outbox)[0]
      if (this.failUnknown && record?.state === 'unknown') {
        this.failUnknown = false
        throw new Error('disk full while recording the unknown outcome')
      }
      return super.save(value)
    }
  }
  const store = new FailUnknownSaveStore()
  const { runtime, transport, repository } = await createFixture(
    makeSenderConfig({ transport: { ackTimeoutMs: 20 } }),
    { store },
  )
  t.after(() => runtime.stop())
  const pending = runtime.send(senderSend())
  await waitFor(() => transport.sent.length === 1)
  const original = transport.sent[0].envelope
  const result = await pending
  assert.equal(result.status, 'unknown')
  assert.equal(result.error?.code, 'ACK_TIMEOUT')
  const key = messageKey(LINK_ID, original.messageId)
  assert.equal(repository.snapshot().outbox[key].state, 'sending', 'the failed durable write left memory unchanged')
  assert.equal(transport.sent.length, 1)

  const status = runtime.statusFor(LOCAL_SESSION)
  assert.equal(status.links[0].counts.outbox.unknown, 1)
  assert.equal(status.links[0].counts.outbox.sending, 0)
  assert.equal(status.issues[0].state, 'unknown')
  assert.equal(status.issues[0].retryable, true)
  assert.equal(status.issues[0].error?.code, 'UNKNOWN_NOT_PERSISTED')

  const retried = runtime.retry({
    linkId: LINK_ID,
    messageId: original.messageId,
    senderSessionId: LOCAL_SESSION,
    signal: new AbortController().signal,
  })
  await waitFor(() => transport.sent.length === 2)
  transport.receiveAck('win', {
    messageId: original.messageId,
    linkId: LINK_ID,
    status: 'accepted',
    receipt: receiptFor(original, 'dsh-retry-after-disk-recovery'),
  })
  const final = await retried
  assert.equal(final.status, 'accepted')
  assert.equal(repository.snapshot().outbox[key].state, 'accepted')
  assert.equal(runtime.statusFor(LOCAL_SESSION).links[0].counts.outbox.accepted, 1)
})

test('acknowledgement already received before a disconnect resolves the accepted receipt', async (t) => {
  const { runtime, transport, repository } = await sendAcceptedFixture(t)
  const pending = runtime.send(senderSend())
  await waitFor(() => transport.sent.length === 1)
  const { envelope } = transport.sent[0]
  const key = messageKey(LINK_ID, envelope.messageId)
  transport.receiveAck('win', {
    messageId: envelope.messageId,
    linkId: LINK_ID,
    status: 'accepted',
    receipt: receiptFor(envelope, 'dsh-accepted-before-close'),
  })
  // The acknowledgement is persisted asynchronously. A close observed after it
  // was received must not overwrite the caller's result with a spurious unknown.
  transport.disconnect('win')
  const result = await pending
  assert.equal(result.status, 'accepted')
  assert.equal(result.receipt?.deliveredMessageId, 'dsh-accepted-before-close')
  assert.equal(repository.snapshot().outbox[key].state, 'accepted')
})

test('disconnect, abort, and stop leave in-flight sends unknown and do not silently resend', async (t) => {
  const first = await sendAcceptedFixture(t)
  let pending = first.runtime.send(senderSend())
  await waitFor(() => first.transport.sent.length === 1)
  first.transport.disconnect('win')
  let result = await pending
  assert.equal(result.status, 'unknown')
  assert.equal(result.error?.code, 'PEER_DISCONNECTED')

  const second = await sendAcceptedFixture(t)
  const controller = new AbortController()
  pending = second.runtime.send(senderSend(controller))
  await waitFor(() => second.transport.sent.length === 1)
  controller.abort()
  result = await pending
  assert.equal(result.status, 'unknown')
  assert.equal(result.error?.code, 'SEND_ABORTED')

  const third = await sendAcceptedFixture(t, { transport: { ackTimeoutMs: 60000 } })
  pending = third.runtime.send(senderSend())
  await waitFor(() => third.transport.sent.length === 1)
  await third.runtime.stop()
  result = await pending
  assert.equal(result.status, 'unknown')
  assert.equal(result.error?.code, 'PLUGIN_STOPPED')
  await assert.rejects(third.runtime.send(senderSend()), error => error.code === 'NOT_RUNNING')
})

test('explicit retry reuses message id, accepts duplicate ack, and is idempotent after acceptance', async (t) => {
  const { runtime, transport } = await sendAcceptedFixture(t, { transport: { ackTimeoutMs: 20 } })
  const first = runtime.send(senderSend())
  await waitFor(() => transport.sent.length === 1)
  const original = transport.sent[0].envelope
  assert.equal((await first).status, 'unknown')
  const retried = runtime.retry({ linkId: LINK_ID, messageId: original.messageId, senderSessionId: LOCAL_SESSION, signal: new AbortController().signal })
  await waitFor(() => transport.sent.length === 2)
  assert.equal(transport.sent[1].envelope.messageId, original.messageId)
  assert.equal(transport.sent[1].envelope.content, original.content)
  transport.receiveAck('win', { messageId: original.messageId, linkId: LINK_ID, status: 'duplicate', receipt: receiptFor(original, 'dsh-duplicate-1') })
  const second = await retried
  assert.equal(second.status, 'accepted')
  assert.equal(second.duplicate, true)
  const third = await runtime.retry({ linkId: LINK_ID, messageId: original.messageId, senderSessionId: LOCAL_SESSION, signal: new AbortController().signal })
  assert.equal(third.status, 'accepted')
  assert.equal(transport.sent.length, 2)
})

test('a delayed rejection from an earlier attempt cannot turn an accepted retry into rejected', async (t) => {
  const { runtime, transport, repository } = await sendAcceptedFixture(t, { transport: { ackTimeoutMs: 100 } })
  const first = runtime.send(senderSend())
  await waitFor(() => transport.sent.length === 1)
  const original = transport.sent[0].envelope
  assert.equal((await first).status, 'unknown')
  const key = messageKey(LINK_ID, original.messageId)
  const retried = runtime.retry({
    linkId: LINK_ID,
    messageId: original.messageId,
    senderSessionId: LOCAL_SESSION,
    signal: new AbortController().signal,
  })
  await waitFor(() => transport.sent.length === 2)
  // The first attempt's rejection arrives only after the second attempt was
  // already sent. The second attempt is then accepted and has the final say.
  transport.receiveAck('win', {
    messageId: original.messageId,
    linkId: LINK_ID,
    status: 'rejected',
    code: 'TARGET_UNAVAILABLE',
    message: 'the earlier attempt could not be delivered',
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(repository.snapshot().outbox[key].state, 'sending')
  transport.receiveAck('win', {
    messageId: original.messageId,
    linkId: LINK_ID,
    status: 'accepted',
    receipt: receiptFor(original, 'dsh-retry-accepted-after-rejection'),
  })
  const result = await retried
  assert.equal(result.status, 'accepted')
  assert.equal(result.receipt?.deliveredMessageId, 'dsh-retry-accepted-after-rejection')
  assert.equal(repository.snapshot().outbox[key].state, 'accepted')
  assert.equal(repository.snapshot().outbox[key].error, undefined)
})

test('a rejection received during a retry remains an ambiguous unknown outcome', async (t) => {
  const { runtime, transport, repository } = await sendAcceptedFixture(t, { transport: { ackTimeoutMs: 40 } })
  const first = runtime.send(senderSend())
  await waitFor(() => transport.sent.length === 1)
  const original = transport.sent[0].envelope
  assert.equal((await first).status, 'unknown')
  const retried = runtime.retry({
    linkId: LINK_ID,
    messageId: original.messageId,
    senderSessionId: LOCAL_SESSION,
    signal: new AbortController().signal,
  })
  await waitFor(() => transport.sent.length === 2)
  transport.receiveAck('win', {
    messageId: original.messageId,
    linkId: LINK_ID,
    status: 'rejected',
    code: 'TARGET_ARCHIVED',
    message: 'target is archived',
  })
  const result = await retried
  assert.equal(result.status, 'unknown')
  assert.equal(result.error?.code, 'ACK_TIMEOUT')
  const record = repository.snapshot().outbox[messageKey(LINK_ID, original.messageId)]
  assert.equal(record.state, 'unknown')
  assert.equal(record.attempts, 2)
  const retriedAgain = runtime.retry({
    linkId: LINK_ID,
    messageId: original.messageId,
    senderSessionId: LOCAL_SESSION,
    signal: new AbortController().signal,
  })
  await waitFor(() => transport.sent.length === 3)
  transport.receiveAck('win', {
    messageId: original.messageId,
    linkId: LINK_ID,
    status: 'accepted',
    receipt: receiptFor(original, 'dsh-third-attempt'),
  })
  assert.equal((await retriedAgain).status, 'accepted')
})

test('a stale rejection followed by disconnect settles the retry unknown, never rejected', async (t) => {
  const { runtime, transport, repository } = await sendAcceptedFixture(t, { transport: { ackTimeoutMs: 500 } })
  const first = runtime.send(senderSend())
  await waitFor(() => transport.sent.length === 1)
  const original = transport.sent[0].envelope
  // End the first attempt's pending wait with a disconnect so it becomes
  // unknown without waiting for the acknowledgement timer.
  transport.disconnect('win')
  assert.equal((await first).status, 'unknown')
  transport.connections.add('win')
  const retried = runtime.retry({
    linkId: LINK_ID,
    messageId: original.messageId,
    senderSessionId: LOCAL_SESSION,
    signal: new AbortController().signal,
  })
  await waitFor(() => transport.sent.length === 2)
  transport.receiveAck('win', {
    messageId: original.messageId,
    linkId: LINK_ID,
    status: 'rejected',
    code: 'TARGET_UNAVAILABLE',
    message: 'earlier attempt was rejected',
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(repository.snapshot().outbox[messageKey(LINK_ID, original.messageId)].state, 'sending')
  transport.disconnect('win')
  const result = await retried
  assert.equal(result.status, 'unknown')
  assert.equal(result.error?.code, 'PEER_DISCONNECTED')
  const record = repository.snapshot().outbox[messageKey(LINK_ID, original.messageId)]
  assert.equal(record.state, 'unknown')
  assert.equal(record.error?.code, 'PEER_DISCONNECTED')
})

test('retry ensures a new connection and preserves unknown record when connection fails', async (t) => {
  const { runtime, transport, repository } = await sendAcceptedFixture(t, { transport: { ackTimeoutMs: 20 } })
  const first = runtime.send(senderSend())
  await waitFor(() => transport.sent.length === 1)
  const original = transport.sent[0].envelope
  assert.equal((await first).status, 'unknown')
  const key = messageKey(LINK_ID, original.messageId)
  assert.equal(repository.snapshot().outbox[key].attempts, 1)
  transport.connections.clear()
  transport.ensureHandler = async () => { throw new Error('connection refused') }
  const retryInput = { linkId: LINK_ID, messageId: original.messageId, senderSessionId: LOCAL_SESSION, signal: new AbortController().signal }
  await assert.rejects(runtime.retry(retryInput), error => error.code === 'CONNECTION_FAILED')
  assert.equal(repository.snapshot().outbox[key].state, 'unknown')
  assert.equal(repository.snapshot().outbox[key].attempts, 1)
  assert.equal(transport.sent.length, 1)
  transport.ensureHandler = async (peerNodeId) => { transport.connections.add(peerNodeId) }
  const retried = runtime.retry(retryInput)
  await waitFor(() => transport.sent.length === 2)
  assert.equal(transport.sent[1].envelope.messageId, original.messageId)
  transport.receiveAck('win', { messageId: original.messageId, linkId: LINK_ID, status: 'duplicate', receipt: receiptFor(original, 'dsh-retry-after-connect') })
  const result = await retried
  assert.equal(result.status, 'accepted')
  assert.equal(result.duplicate, true)
  assert.equal(repository.snapshot().outbox[key].state, 'accepted')
  assert.equal(repository.snapshot().outbox[key].attempts, 2)
})

test('retry waiting for a connection returns a late accepted receipt instead of a storage error', async (t) => {
  const { runtime, transport, repository } = await sendAcceptedFixture(t, { transport: { ackTimeoutMs: 20 } })
  const first = runtime.send(senderSend())
  await waitFor(() => transport.sent.length === 1)
  const original = transport.sent[0].envelope
  const key = messageKey(LINK_ID, original.messageId)
  assert.equal((await first).status, 'unknown')

  transport.connections.clear()
  let releaseEnsure
  let ensureStarted
  const started = new Promise((resolveStarted) => { ensureStarted = resolveStarted })
  transport.ensureHandler = async (peerNodeId) => {
    ensureStarted()
    await new Promise((resolveRelease) => { releaseEnsure = resolveRelease })
    transport.connections.add(peerNodeId)
  }
  const retried = runtime.retry({
    linkId: LINK_ID,
    messageId: original.messageId,
    senderSessionId: LOCAL_SESSION,
    signal: new AbortController().signal,
  })
  await started
  transport.receiveAck('win', {
    messageId: original.messageId,
    linkId: LINK_ID,
    status: 'accepted',
    receipt: receiptFor(original, 'dsh-late-accepted-while-waiting'),
  })
  await waitFor(() => repository.snapshot().outbox[key].state === 'accepted')
  releaseEnsure()
  const result = await retried
  assert.equal(result.status, 'accepted')
  assert.equal(result.receipt?.deliveredMessageId, 'dsh-late-accepted-while-waiting')
  assert.equal(transport.sent.length, 1, 'an already accepted message must not be transmitted by a waiting retry')
  assert.equal(repository.snapshot().outbox[key].attempts, 1)
})

test('inbound delivery is deduplicated, rejects conflicting reuse, and keeps a receipt', async (t) => {
  const fixture = await createFixture(makeReceiverConfig())
  t.after(() => fixture.runtime.stop())
  const envelope = makeInboundEnvelope()
  const accepted = await fixture.runtime.handleEnvelope('mac', envelope)
  assert.equal(accepted.status, 'accepted')
  assert.equal(accepted.receipt?.deliveredMessageId, 'dsh-1')
  assert.equal(fixture.gateway.deliveries.length, 1)
  assert.equal(fixture.gateway.deliveries[0].allowResume, true)
  const duplicate = await fixture.runtime.handleEnvelope('mac', envelope)
  assert.equal(duplicate.status, 'duplicate')
  assert.equal(duplicate.receipt?.deliveredMessageId, 'dsh-1')
  assert.equal(fixture.gateway.deliveries.length, 1)
  const conflict = await fixture.runtime.handleEnvelope('mac', { ...envelope, content: 'Different content with the same id.' })
  assert.equal(conflict.status, 'rejected')
  assert.equal(conflict.code, 'MESSAGE_ID_CONFLICT')
  assert.equal(fixture.gateway.deliveries.length, 1)
  assert.equal(acceptedAck(envelope, accepted.receipt, true).status, 'duplicate')
})

test('inbound delivery with an unpersistable receipt reports unknown and blocks duplicate re-delivery', async (t) => {
  class FailReceiptSaveStore extends MemoryStateStore {
    saves = 0
    async save(value) {
      this.saves += 1
      if (this.saves === 2) throw new Error('disk full while storing receipt')
      return super.save(value)
    }
  }
  const store = new FailReceiptSaveStore()
  const fixture = await createFixture(makeReceiverConfig(), { store })
  t.after(() => fixture.runtime.stop())
  const envelope = makeInboundEnvelope({ messageId: 'inbound-receipt-fail' })
  const result = await fixture.runtime.handleEnvelope('mac', envelope)
  assert.equal(result.status, 'unknown')
  assert.equal(result.code, 'RECEIPT_STORE_FAILED')
  assert.equal(result.receipt, undefined)
  assert.equal(fixture.gateway.deliveries.length, 1)
  const record = fixture.repository.snapshot().inbox[messageKey(LINK_ID, 'inbound-receipt-fail')]
  assert.equal(record.state, 'unknown')
  assert.equal(record.receipt, undefined)
  assert.equal(record.error?.code, 'RECEIPT_STORE_FAILED')
  const duplicate = await fixture.runtime.handleEnvelope('mac', envelope)
  assert.equal(duplicate.status, 'unknown')
  assert.equal(duplicate.code, 'INBOUND_STATE_UNKNOWN')
  assert.equal(fixture.gateway.deliveries.length, 1)
})

test('inbound rejection removes its marker while unknown blocks a later duplicate', async (t) => {
  const rejectedFixture = await createFixture(makeReceiverConfig())
  t.after(() => rejectedFixture.runtime.stop())
  let attempt = 0
  rejectedFixture.gateway.handler = async () => {
    attempt += 1
    return attempt === 1
      ? { status: 'rejected', code: 'TARGET_ARCHIVED', message: 'target is archived' }
      : { status: 'delivered', deliveredMessageId: 'dsh-after-fix' }
  }
  const envelope = makeInboundEnvelope()
  const first = await rejectedFixture.runtime.handleEnvelope('mac', envelope)
  assert.equal(first.status, 'rejected')
  assert.equal(first.code, 'TARGET_ARCHIVED')
  assert.deepEqual(rejectedFixture.repository.snapshot().inbox, {})
  const second = await rejectedFixture.runtime.handleEnvelope('mac', envelope)
  assert.equal(second.status, 'accepted')
  assert.equal(rejectedFixture.gateway.deliveries.length, 2)

  const unknownFixture = await createFixture(makeReceiverConfig())
  t.after(() => unknownFixture.runtime.stop())
  unknownFixture.gateway.handler = async () => ({ status: 'unknown', code: 'DELIVERY_UNKNOWN', message: 'target inbox outcome is unknown' })
  const unknown = makeInboundEnvelope({ messageId: 'inbound-unknown' })
  const firstUnknown = await unknownFixture.runtime.handleEnvelope('mac', unknown)
  assert.equal(firstUnknown.status, 'unknown')
  assert.equal(unknownFixture.repository.snapshot().inbox[messageKey(LINK_ID, 'inbound-unknown')].state, 'unknown')
  const secondUnknown = await unknownFixture.runtime.handleEnvelope('mac', unknown)
  assert.equal(secondUnknown.status, 'unknown')
  assert.equal(unknownFixture.gateway.deliveries.length, 1)
})

test('inbound validates authenticated source, generic sender and target endpoints, and link', async (t) => {
  const fixture = await createFixture(makeReceiverConfig())
  t.after(() => fixture.runtime.stop())
  const envelope = makeInboundEnvelope()
  assert.equal((await fixture.runtime.handleEnvelope('other', envelope)).code, 'SOURCE_NOT_ALLOWED')
  const identity = await fixture.runtime.handleEnvelope('mac', { ...envelope, sender: { ...envelope.sender, nodeId: 'other' } })
  assert.equal(identity.code, 'IDENTITY_MISMATCH')
  const session = await fixture.runtime.handleEnvelope('mac', { ...envelope, sender: { ...envelope.sender, sessionId: 'other-session' } })
  assert.equal(session.code, 'IDENTITY_MISMATCH')
  const target = await fixture.runtime.handleEnvelope('mac', { ...envelope, target: { ...envelope.target, sessionId: 'other-session' } })
  assert.equal(target.code, 'TARGET_MISMATCH')
  const missing = await fixture.runtime.handleEnvelope('mac', { ...envelope, linkId: 'missing' })
  assert.equal(missing.code, 'LINK_NOT_FOUND')
  const legacy = await fixture.runtime.handleEnvelope('mac', { ...envelope, type: 'instruction' })
  assert.equal(legacy.status, 'rejected')
  assert.equal(legacy.code, 'INVALID_MESSAGE')
  const invalid = await fixture.runtime.handleEnvelope('mac', { ...envelope, messageId: 'bad id' })
  assert.equal(invalid.code, 'INVALID_IDENTIFIER')
  assert.equal(fixture.gateway.deliveries.length, 0)
})

test('concurrent duplicates share one delivery and one acknowledgement', async (t) => {
  const fixture = await createFixture(makeReceiverConfig())
  t.after(() => fixture.runtime.stop())
  let resolveDelivery
  fixture.gateway.handler = () => new Promise((resolve) => { resolveDelivery = resolve })
  const envelope = makeInboundEnvelope({ messageId: 'inbound-concurrent' })
  const first = fixture.runtime.handleEnvelope('mac', envelope)
  const second = fixture.runtime.handleEnvelope('mac', envelope)
  await waitFor(() => resolveDelivery !== undefined)
  resolveDelivery({ status: 'delivered', deliveredMessageId: 'dsh-concurrent' })
  const [left, right] = await Promise.all([first, second])
  assert.equal(left.status, 'accepted')
  assert.equal(right.status, 'accepted')
  assert.equal(fixture.gateway.deliveries.length, 1)
})

test('inbound rate limiting and state-write failure never deliver', async (t) => {
  const limited = await createFixture(makeReceiverConfig({ transport: { maxMessagesPerMinute: 1 } }))
  t.after(() => limited.runtime.stop())
  const firstEnvelope = makeInboundEnvelope({ messageId: 'rate-1' })
  const first = await limited.runtime.handleEnvelope('mac', firstEnvelope)
  assert.equal(first.status, 'accepted')
  const duplicate = await limited.runtime.handleEnvelope('mac', firstEnvelope)
  assert.equal(duplicate.status, 'duplicate')
  assert.equal(duplicate.receipt?.deliveredMessageId, first.receipt?.deliveredMessageId)
  assert.equal(limited.gateway.deliveries.length, 1)
  const second = await limited.runtime.handleEnvelope('mac', makeInboundEnvelope({ messageId: 'rate-2' }))
  assert.equal(second.status, 'rejected')
  assert.equal(second.code, 'RATE_LIMITED')
  assert.equal(limited.gateway.deliveries.length, 1)

  class FailingStore extends MemoryStateStore {
    fail = false
    async save(value) {
      if (this.fail) throw new Error('disk full')
      return super.save(value)
    }
  }
  const store = new FailingStore()
  const failed = await createFixture(makeReceiverConfig(), { store })
  t.after(() => failed.runtime.stop())
  store.fail = true
  const result = await failed.runtime.handleEnvelope('mac', makeInboundEnvelope({ messageId: 'state-fail' }))
  assert.equal(result.status, 'rejected')
  assert.equal(result.code, 'STATE_UNAVAILABLE')
  assert.equal(failed.gateway.deliveries.length, 0)
})

test('status is scoped to caller, reports generic links/counts/issues, and exposes no body or business roles', async (t) => {
  const fixture = await sendAcceptedFixture(t, { transport: { ackTimeoutMs: 20 } })
  const pending = fixture.runtime.send(senderSend())
  await waitFor(() => fixture.transport.sent.length === 1)
  await pending
  const status = fixture.runtime.statusFor(LOCAL_SESSION)
  assert.equal(status.nodeId, 'mac')
  assert.equal(status.links.length, 1)
  assert.equal('relationships' in status, false)
  assert.equal('localRole' in status.links[0], false)
  assert.equal('type' in status.issues[0], false)
  assert.equal(status.links[0].counts.outbox.unknown, 1)
  assert.equal(status.peers.length, 1)
  assert.equal(status.peers[0].peerId, 'win')
  assert.equal(status.issues[0].direction, 'outbound')
  assert.equal(status.issues[0].linkId, LINK_ID)
  assert.equal(status.issues[0].retryable, true)
  assert.equal(status.issues[0].error?.code, 'ACK_TIMEOUT')
  assert.equal(JSON.stringify(status).includes('Plain text without'), false)
  assert.throws(() => fixture.runtime.statusFor('unconfigured-session'), error => error.code === 'NOT_AUTHORIZED_SENDER')
})

test('an orchestration-reserved stable message id reuses accepted or unknown records instead of creating a second message', async (t) => {
  const fixture = await sendAcceptedFixture(t, { transport: { ackTimeoutMs: 20 } })
  const { runtime, transport, repository } = fixture
  const first = runtime.send({ ...senderSend(), messageId: 'msg-stable-2' })
  await waitFor(() => transport.sent.length === 1)
  assert.equal((await first).status, 'unknown')
  const second = runtime.send({ ...senderSend(), messageId: 'msg-stable-2' })
  await waitFor(() => transport.sent.length === 2)
  const retryEnvelope = transport.sent[1].envelope
  assert.equal(retryEnvelope.messageId, 'msg-stable-2')
  assert.equal(retryEnvelope.content, senderSend().message)
  transport.receiveAck('win', {
    messageId: retryEnvelope.messageId,
    linkId: LINK_ID,
    status: 'accepted',
    receipt: receiptFor(retryEnvelope, 'dsh-stable-2'),
  })
  const accepted = await second
  assert.equal(accepted.status, 'accepted')
  assert.equal(accepted.messageId, 'msg-stable-2')
  const again = await runtime.send({ ...senderSend(), messageId: 'msg-stable-2', message: 'must not overwrite accepted content' })
  assert.equal(again.status, 'accepted')
  assert.equal(again.messageId, 'msg-stable-2')
  assert.equal(transport.sent.length, 2)
  const record = repository.snapshot().outbox[messageKey(LINK_ID, 'msg-stable-2')]
  assert.equal(record.attempts, 2)
  assert.equal(record.state, 'accepted')
})

test('a concurrent send using the same reserved message id reports in-flight instead of a storage failure', async (t) => {
  const fixture = await sendAcceptedFixture(t, { transport: { ackTimeoutMs: 500 } })
  const { runtime, transport } = fixture
  const first = runtime.send({ ...senderSend(), messageId: 'msg-stable-concurrent' })
  const second = runtime.send({ ...senderSend(), messageId: 'msg-stable-concurrent' })
  await assert.rejects(
    () => second,
    error => error.code === 'DELIVERY_IN_FLIGHT',
  )
  assert.equal(transport.sent.length, 1)
  assert.equal(transport.sent[0].envelope.messageId, 'msg-stable-concurrent')
  const envelope = transport.sent[0].envelope
  transport.receiveAck('win', {
    messageId: envelope.messageId,
    linkId: LINK_ID,
    status: 'accepted',
    receipt: receiptFor(envelope, 'dsh-stable-concurrent'),
  })
  const accepted = await first
  assert.equal(accepted.status, 'accepted')
  assert.equal(accepted.messageId, 'msg-stable-concurrent')
})
