import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionControlService } from '../../lib/control/service.js'
import { ControlRepository, MAX_REVOKED_LINKS, validateControlState } from '../../lib/control/store.js'
import { apply } from '../../lib/index.js'
import { ManagedInstanceLock } from '../../lib/managed/lock.js'
import { CollaborationError } from '../../lib/runtime/errors.js'
import { waitFor } from '../helpers/common.mjs'

const signal = () => new AbortController().signal

class FakeAdapter {
  constructor(options = {}) {
    this.targets = new Map()
    this.createCalls = []
    this.renameCalls = []
    this.injectCalls = []
    this.receiptCalls = []
    this.receipts = new Map()
    this.createMode = options.createMode ?? 'ok'
    this.injectMode = options.injectMode ?? 'ok'
  }

  seed(id, values = {}) {
    this.targets.set(id, {
      exists: true, ordinary: true, archived: false, cwd: '/target/work', agentPreset: 'default-preset',
      loaded: true, running: false, title: null, cursor: 3, seq: 3, injected: [], ...values,
    })
  }

  async targetInfo(id) {
    const target = this.targets.get(id)
    if (!target?.exists) return { exists: false, ordinary: false, archived: false, cwd: null, agentPreset: null }
    return {
      exists: true, ordinary: target.ordinary, archived: target.archived,
      cwd: target.cwd, agentPreset: target.agentPreset,
    }
  }

  snapshot(id) {
    const target = this.targets.get(id)
    if (!target?.exists) throw new CollaborationError('target Session does not exist', 'TARGET_NOT_FOUND')
    if (!target.ordinary) throw new CollaborationError('target belongs to subagent routing', 'TARGET_SUBAGENT')
    if (target.archived) throw new CollaborationError('target is archived', 'TARGET_ARCHIVED')
    return {
      session_id: id,
      observed_at: '2026-12-27T00:00:00.000Z',
      cursor: target.cursor,
      loaded: target.loaded,
      activity: target.loaded ? (target.running ? 'running' : 'loaded_idle') : 'unloaded',
      running: target.running,
      pending_input: [],
      queue: target.loaded
        ? { readable: true, queued: 0, steering: 0, context: 0, total: 0 }
        : { readable: false, queued: null, steering: null, context: null, total: null },
      cwd: target.cwd,
      agent_preset: target.agentPreset,
      projections: { availability: 'sequenced', as_of_seq: target.cursor },
      title: target.title === null ? { availability: 'absent' } : { availability: 'present', value: target.title },
      todos: { availability: 'absent' },
      goal: { availability: 'absent' },
      meaning: 'Point-in-time observation only. running=false does not mean the Session finished, succeeded, or failed.',
    }
  }

  async inspect(id) {
    return this.snapshot(id)
  }

  async rename(id, title) {
    this.renameCalls.push({ id, title })
    const target = this.targets.get(id)
    if (!target?.exists) throw new CollaborationError('missing', 'TARGET_NOT_FOUND')
    if (!target.ordinary) throw new CollaborationError('subagent', 'TARGET_SUBAGENT')
    if (target.archived) throw new CollaborationError('archived', 'TARGET_ARCHIVED')
    const normalized = title.replace(/\s+/gu, ' ').trim()
    if (normalized.length === 0) throw new CollaborationError('title contains no visible characters', 'TITLE_INVALID')
    target.title = normalized
    target.seq += 1
    target.cursor += 1
    return { title: normalized, seq: target.seq }
  }

  async createNamed(id) {
    this.createCalls.push(id)
    if (this.createMode === 'reject') throw new CollaborationError('preset missing', 'CREATE_PRESET_UNAVAILABLE')
    if (this.createMode === 'throw-after-create') {
      this.seed(id, { loaded: true, running: false, title: null, seq: 0, cursor: 0 })
      throw new Error('simulated crash after native creation')
    }
    if (this.createMode === 'wrong-id') {
      this.seed(`${id}-other`, { seq: 0, cursor: 0 })
      return { sessionId: `${id}-other`, agentPreset: 'default-preset' }
    }
    this.seed(id, { loaded: true, running: false, title: null, seq: 0, cursor: 0 })
    return { sessionId: id, agentPreset: 'default-preset' }
  }

  async injectInitialPrompt(input) {
    this.injectCalls.push(input)
    if (this.injectMode === 'fail-before') throw new CollaborationError('target is temporarily unavailable', 'TARGET_UNAVAILABLE')
    const target = this.targets.get(input.targetSessionId)
    if (!target?.exists) throw new CollaborationError('missing', 'TARGET_NOT_FOUND')
    target.injected.push(input.prompt)
    target.seq += 1
    target.cursor += 1
    const messageId = target.injected.length === 1 && this.injectCalls.length === 1 ? 'native-injected-1' : `native-injected-${this.injectCalls.length}`
    const key = `${input.senderNodeId}:${input.senderSessionId}:${input.targetSessionId}:${input.operationId}`
    this.receipts.set(key, messageId)
    if (this.injectMode === 'unknown-after') throw new CollaborationError('target inbox outcome is unknown', 'PROMPT_OUTCOME_UNKNOWN')
    return { messageId }
  }

  async findInitialPromptReceipt(input) {
    this.receiptCalls.push(input)
    return this.receipts.get(`${input.senderNodeId}:${input.senderSessionId}:${input.targetSessionId}:${input.operationId}`)
  }
}

class FakeManaged {
  constructor(nodeId = 'rc-source-node') {
    this.node = nodeId
    this.connectCalls = []
    this.sendCalls = []
    this.retryCalls = []
    this.removeCalls = []
    this.links = new Map()
    this.outbox = new Map()
    this.retiredLinks = new Set()
    this.replacementAncestors = new Map()
    this.linkRemovalObserver = undefined
    this.connectError = null
    this.sendStatus = 'accepted'
    this.retryStatus = 'accepted'
    this.sendErrorCode = undefined
    this.retryErrorCode = undefined
  }

  get nodeId() { return this.node }

  async connect(input) {
    this.connectCalls.push({ ...input, signal: undefined })
    if (this.connectError !== null) {
      const error = this.connectError
      this.connectError = null
      if (error.code === 'TUNNEL_FAILED') {
        const linkId = `lnk-test-${this.connectCalls.length}`
        this.links.set(linkId, {
          sender: input.senderSessionId, host: input.host, target: input.targetSession, allowResume: input.allowResume,
          remoteNodeId: 'rc-target-node',
        })
      }
      throw error
    }
    const linkId = `lnk-test-${this.connectCalls.length}`
    this.links.set(linkId, {
      sender: input.senderSessionId, host: input.host, target: input.targetSession, allowResume: input.allowResume,
      remoteNodeId: 'rc-target-node',
    })
    return {
      link_id: linkId, local_node_id: this.node, local_session_id: input.senderSessionId,
      remote_node_id: 'rc-target-node', remote_session_id: input.targetSession,
      allow_resume: input.allowResume, ready: true,
    }
  }

  async send(input) {
    this.sendCalls.push({ ...input, signal: undefined })
    const key = `${input.linkId}\0${input.messageId}`
    const result = this.sendStatus === 'accepted'
      ? { status: 'accepted', linkId: input.linkId, messageId: input.messageId, receipt: { targetSessionId: 'target', deliveredMessageId: 'delivered-1' } }
      : this.sendStatus === 'unknown'
        ? { status: 'unknown', linkId: input.linkId, messageId: input.messageId, error: { code: this.sendErrorCode ?? 'DELIVERY_UNKNOWN', message: 'delivery outcome is unknown' } }
        : { status: 'rejected', linkId: input.linkId, messageId: input.messageId, error: { code: this.sendErrorCode ?? 'TARGET_UNAVAILABLE', message: 'target rejected' } }
    this.outbox.set(key, result)
    return result
  }

  async retry(input) {
    this.retryCalls.push({ ...input, signal: undefined })
    const key = `${input.linkId}\0${input.messageId}`
    const existing = this.outbox.get(key)
    if (existing === undefined) throw new CollaborationError('no outbound message with that id exists', 'NOT_RETRYABLE')
    if (existing.status === 'rejected') throw new CollaborationError('peer rejected', 'NOT_RETRYABLE')
    const result = this.retryStatus === 'accepted'
      ? { status: 'accepted', linkId: input.linkId, messageId: input.messageId, receipt: { targetSessionId: 'target', deliveredMessageId: 'delivered-retry' } }
      : { status: 'unknown', linkId: input.linkId, messageId: input.messageId, error: { code: this.retryErrorCode ?? 'DELIVERY_UNKNOWN', message: 'still unknown' } }
    this.outbox.set(key, result)
    return result
  }

  hasLocalLink(linkId, localSessionId) {
    return this.links.has(linkId) && this.links.get(linkId).sender === localSessionId
  }

  wasLocalLinkRemoved(linkId) {
    return this.retiredLinks.has(linkId)
  }

  setLinkRemovalObserver(observer) {
    this.linkRemovalObserver = observer
  }

  async remove(input) {
    this.removeCalls.push({ ...input, signal: undefined })
    if (!this.links.has(input.linkId)) throw new CollaborationError('link already absent', 'LINK_NOT_FOUND')
    this.links.delete(input.linkId)
    this.retiredLinks.add(input.linkId)
    try {
      await this.linkRemovalObserver?.(
        input.linkId,
        input.senderSessionId,
        this.replacementAncestors.get(input.linkId),
      )
    } catch {
      // The real manager logs an observer persistence failure after the local
      // removal has succeeded; keep that contract in the deterministic double.
    }
    return {
      link_id: input.linkId, local_removed: true, local_credential_revoked: true,
      peer_notified: true, peer_credential_revoked: true,
    }
  }

  localLinkId(localSessionId, remoteSessionId, remoteNodeId) {
    for (const [linkId, link] of this.links) {
      if (link.sender === localSessionId && link.target === remoteSessionId
        && link.remoteNodeId === remoteNodeId) return linkId
    }
    return undefined
  }
}

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-session-control-unit-'))
  t.after(async () => rm(dir, { recursive: true, force: true }))
  return dir
}

async function serviceFor(t, options = {}) {
  const stateDir = options.stateDir ?? await tempDir(t)
  const adapter = options.adapter ?? new FakeAdapter()
  const managed = options.managed ?? new FakeManaged('rc-local-node')
  const service = new SessionControlService({
    ctx: {}, stateDir, managed, adapter, maxPromptBytes: 1024, retentionDays: 30,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.relayControl === undefined ? {} : { relayControl: options.relayControl }),
  })
  await service.start()
  t.after(() => service.stop())
  return { service, adapter, managed, stateDir }
}

function baseCreate(overrides = {}) {
  return {
    requesterSessionId: 'caller-session', hasRequestFields: true, prompt: 'Please implement PRIVATE_PROMPT_7f3a.',
    title: '  Plan   Alpha  ', signal: signal(), ...overrides,
  }
}

function remoteInspection(overrides = {}) {
  return {
    session_id: 'target',
    node_id: 'rc-observed-node',
    observed_at: '2026-12-27T08:00:00.000Z',
    cursor: 3,
    loaded: false,
    running: false,
    activity: 'unloaded',
    pending_input: [],
    queue: { readable: false, queued: null, steering: null, context: null, total: null },
    cwd: '/target/work',
    agent_preset: 'default-preset',
    projections: { availability: 'sequenced', as_of_seq: 3 },
    title: { availability: 'present', value: 'Existing Target' },
    todos: { availability: 'absent' },
    goal: { availability: 'absent' },
    meaning: 'Point-in-time observation only. running=false does not mean the Session finished, succeeded, or failed.',
    ...overrides,
  }
}

test('local create reports native identity, normalized title, and accepted Agent prompt without persisting prompt text', async (t) => {
  const { service, adapter, stateDir } = await serviceFor(t)
  const report = await service.create(baseCreate())
  assert.match(report.operation_id, /^op-[a-f0-9]{24}$/)
  assert.equal(report.via, 'local')
  assert.equal(report.requester.session_id, 'caller-session')
  assert.equal(report.stages.create.status, 'succeeded')
  assert.deepEqual(report.stages.title, { status: 'succeeded', title: 'Plan Alpha', seq: 1 })
  assert.equal(report.stages.link.status, 'not_applicable')
  assert.deepEqual(report.stages.prompt, { status: 'accepted', message_id: 'native-injected-1' })
  assert.equal(report.target.session_id, adapter.createCalls[0])
  assert.equal(report.target.cwd, '/target/work')
  assert.equal(report.target.agent_preset, 'default-preset')
  assert.deepEqual(adapter.targets.get(report.target.session_id).injected, ['Please implement PRIVATE_PROMPT_7f3a.'])
  const raw = await readFile(join(stateDir, 'control.json'), 'utf8')
  assert.doesNotMatch(raw, /PRIVATE_PROMPT_7f3a/)
  assert.doesNotMatch(raw, /Plan   Alpha/)
  assert.equal((await stat(join(stateDir, 'control.json'))).mode & 0o777, 0o600)
})

test('create retries reuse the recorded result, operation-only queries have no side effects, and changed fields conflict', async (t) => {
  const { service, adapter } = await serviceFor(t)
  const input = baseCreate()
  const first = await service.create(input)
  assert.equal(adapter.createCalls.length, 1)
  assert.equal(adapter.injectCalls.length, 1)
  assert.equal(adapter.renameCalls.length, 1)

  const retry = await service.create(baseCreate({ operationId: first.operation_id }))
  const query = await service.create({
    requesterSessionId: 'caller-session', hasRequestFields: false, operationId: first.operation_id, signal: signal(),
  })
  assert.deepEqual(retry, first)
  assert.deepEqual(query, first)
  assert.equal(adapter.createCalls.length, 1)
  assert.equal(adapter.injectCalls.length, 1)
  assert.equal(adapter.renameCalls.length, 1)

  await assert.rejects(
    () => service.create(baseCreate({ operationId: first.operation_id, prompt: 'A different request.' })),
    error => error.code === 'OPERATION_CONFLICT',
  )
  await assert.rejects(
    () => service.create(baseCreate({ operationId: first.operation_id, requesterSessionId: 'another-caller' })),
    error => error.code === 'OPERATION_CONFLICT',
  )
  assert.equal(adapter.createCalls.length, 1)
})

test('a crash after native creation adopts the pre-generated Session on retry without creating twice', async (t) => {
  const adapter = new FakeAdapter({ createMode: 'throw-after-create' })
  const { service } = await serviceFor(t, { adapter })
  const first = await service.create(baseCreate())
  assert.equal(first.stages.create.status, 'unknown')
  assert.equal(first.stages.title.status, 'not_run')
  assert.equal(first.stages.prompt.status, 'not_run')
  assert.equal(adapter.createCalls.length, 1)

  await service.stop()
  const restarted = new SessionControlService({
    ctx: {}, stateDir: service.options.stateDir, managed: new FakeManaged('rc-local-node'), adapter, maxPromptBytes: 1024,
  })
  await restarted.start()
  t.after(() => restarted.stop())
  const retry = await restarted.create(baseCreate({ operationId: first.operation_id }))
  assert.equal(retry.stages.create.status, 'succeeded')
  assert.equal(retry.stages.title.status, 'succeeded')
  assert.equal(retry.stages.prompt.status, 'accepted')
  assert.equal(adapter.createCalls.length, 1)
  assert.equal(adapter.injectCalls.length, 1)
  assert.equal(retry.target.session_id, adapter.createCalls[0])
})

test('a different native Session identity is never adopted or prompted', async (t) => {
  const adapter = new FakeAdapter({ createMode: 'wrong-id' })
  const { service } = await serviceFor(t, { adapter })
  const report = await service.create(baseCreate())
  assert.equal(report.stages.create.status, 'unknown')
  assert.equal(report.stages.create.code, 'CREATE_IDENTITY_MISMATCH')
  assert.equal(report.target, undefined)
  assert.equal(adapter.injectCalls.length, 0)
  const retry = await service.create(baseCreate({ operationId: report.operation_id }))
  assert.equal(retry.stages.create.code, 'CREATE_IDENTITY_MISMATCH')
  assert.equal(adapter.createCalls.length, 1)
})

test('an interrupted zero-field local create can be recovered using only its operation reference', async (t) => {
  const adapter = new FakeAdapter({ createMode: 'throw-after-create' })
  const { service } = await serviceFor(t, { adapter })
  const first = await service.create({ requesterSessionId: 'caller-session', hasRequestFields: false, signal: signal() })
  assert.equal(first.stages.create.status, 'unknown')
  assert.equal(first.stages.title.status, 'not_requested')
  assert.equal(first.stages.prompt.status, 'not_requested')
  const retry = await service.create({
    requesterSessionId: 'caller-session', operationId: first.operation_id, hasRequestFields: false, signal: signal(),
  })
  assert.equal(retry.stages.create.status, 'succeeded')
  assert.equal(retry.stages.title.status, 'not_requested')
  assert.equal(retry.stages.prompt.status, 'not_requested')
  assert.equal(adapter.createCalls.length, 1)
  assert.equal(adapter.injectCalls.length, 0)
})

test('an interrupted local injection is resolved from its durable marker without resending', async (t) => {
  const adapter = new FakeAdapter({ injectMode: 'unknown-after' })
  const { service } = await serviceFor(t, { adapter })
  const first = await service.create(baseCreate())
  assert.equal(first.stages.prompt.status, 'unknown')
  assert.equal(first.stages.prompt.code, 'PROMPT_OUTCOME_UNKNOWN')
  assert.equal(adapter.injectCalls.length, 1)
  assert.equal(adapter.targets.get(first.target.session_id).injected.length, 1)

  const retry = await service.create(baseCreate({ operationId: first.operation_id }))
  assert.equal(retry.stages.prompt.status, 'accepted')
  assert.equal(retry.stages.prompt.message_id, 'native-injected-1')
  assert.equal(adapter.injectCalls.length, 1)
  assert.equal(adapter.receiptCalls.length, 1)
})

test('a pre-admission local prompt failure remains retryable and does not claim acceptance', async (t) => {
  const adapter = new FakeAdapter()
  const { service } = await serviceFor(t, { adapter })
  adapter.injectMode = 'fail-before'
  const { operationId: ignored, ...request } = baseCreate()
  const first = await service.create(request)
  assert.equal(first.stages.prompt.status, 'not_run')
  assert.equal(first.stages.prompt.code, 'TARGET_UNAVAILABLE')
  await service.stop()

  // A fresh service opens the same private state and continues the same explicit operation.
  const restarted = new SessionControlService({
    ctx: {}, stateDir: service.options.stateDir, managed: new FakeManaged('rc-local-node'), adapter, maxPromptBytes: 1024,
  })
  await restarted.start()
  t.after(() => restarted.stop())
  adapter.injectMode = 'ok'
  const retry = await restarted.create(baseCreate({ operationId: first.operation_id }))
  assert.equal(retry.stages.prompt.status, 'accepted')
  assert.equal(adapter.injectCalls.length, 2)
})

test('local rejected title still reports the created Session while the initial prompt proceeds independently', async (t) => {
  const adapter = new FakeAdapter()
  const { service } = await serviceFor(t, { adapter })
  const report = await service.create(baseCreate({ title: '   ' }))
  assert.equal(report.stages.create.status, 'succeeded')
  assert.equal(report.stages.title.status, 'rejected')
  assert.equal(report.stages.title.code, 'TITLE_INVALID')
  assert.equal(report.stages.prompt.status, 'accepted')
  assert.ok(adapter.targets.has(report.target.session_id))
})

test('remote create reports target identity, auto-links, and accepts one prompt while retries do not re-link or resend', async (t) => {
  const targetManaged = new FakeManaged('rc-target-node')
  const targetAdapter = new FakeAdapter()
  const target = await serviceFor(t, { managed: targetManaged, adapter: targetAdapter })
  const sourceManaged = new FakeManaged('rc-source-node')
  const sourceAdapter = new FakeAdapter()
  const relayControl = async (_host, request) => {
    try {
      return { ok: true, result: await target.service.handleControlRequest(request) }
    } catch (error) {
      return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } }
    }
  }
  const source = await serviceFor(t, { managed: sourceManaged, adapter: sourceAdapter, relayControl })
  const first = await source.service.create(baseCreate({ host: 'peer-host' }))
  assert.equal(first.via, 'remote')
  assert.equal(first.host, 'peer-host')
  assert.equal(first.stages.create.status, 'succeeded')
  assert.equal(first.stages.title.status, 'succeeded')
  assert.equal(first.stages.link.status, 'succeeded')
  assert.equal(first.stages.link.link_id, 'lnk-test-1')
  assert.equal(first.stages.prompt.status, 'accepted')
  assert.equal(first.target.node_id, 'rc-target-node')
  assert.equal(first.target.session_id, targetAdapter.createCalls[0])
  assert.equal(sourceAdapter.createCalls.length, 0)
  assert.equal(targetAdapter.createCalls.length, 1)
  assert.equal(targetAdapter.injectCalls.length, 0)
  assert.equal(sourceManaged.connectCalls.length, 1)
  assert.equal(sourceManaged.sendCalls.length, 1)
  assert.equal(sourceManaged.sendCalls[0].message, 'Please implement PRIVATE_PROMPT_7f3a.')
  assert.equal(sourceManaged.sendCalls[0].messageId, first.stages.prompt.message_id)

  const retry = await source.service.create(baseCreate({ host: 'peer-host', operationId: first.operation_id }))
  assert.deepEqual(retry, first)
  assert.equal(sourceManaged.connectCalls.length, 1)
  assert.equal(sourceManaged.sendCalls.length, 1)
  assert.equal(targetAdapter.createCalls.length, 1)
})

test('remote link failure and unknown prompt are resumed through existing retry without duplicating side effects', async (t) => {
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try {
      return { ok: true, result: await target.service.handleControlRequest(request) }
    } catch (error) {
      return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } }
    }
  }
  const source = await serviceFor(t, { managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  sourceManaged.connectError = new CollaborationError('tunnel could not start; link registered both sides', 'TUNNEL_FAILED')
  sourceManaged.sendStatus = 'unknown'
  const first = await source.service.create(baseCreate({ host: 'peer-host' }))
  assert.equal(first.stages.create.status, 'succeeded')
  assert.equal(first.stages.link.status, 'unknown')
  assert.equal(first.stages.prompt.status, 'not_run')
  assert.equal(sourceManaged.sendCalls.length, 0)

  const second = await source.service.create(baseCreate({ host: 'peer-host', operationId: first.operation_id }))
  assert.equal(second.stages.link.status, 'succeeded')
  assert.equal(second.stages.prompt.status, 'unknown')
  assert.equal(sourceManaged.connectCalls.length, 2)
  assert.equal(sourceManaged.sendCalls.length, 1)
  const reserved = second.stages.prompt.message_id
  assert.equal(typeof reserved, 'string')

  const third = await source.service.create(baseCreate({ host: 'peer-host', operationId: first.operation_id }))
  assert.equal(third.stages.prompt.status, 'accepted')
  assert.equal(sourceManaged.sendCalls.length, 1)
  assert.equal(sourceManaged.retryCalls.length, 1)
  assert.equal(sourceManaged.retryCalls[0].messageId, reserved)
  assert.equal(target.adapter.createCalls.length, 1)
})

test('explicit link revocation blocks a create retry without turning an unconfirmed prompt into rejection', async (t) => {
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  sourceManaged.sendStatus = 'unknown'
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  assert.equal(first.stages.prompt.status, 'unknown')
  const linkId = first.stages.link.link_id
  assert.equal(typeof linkId, 'string')
  await sourceManaged.remove({
    senderSessionId: request.requesterSessionId, linkId, signal: signal(),
  })
  const retry = await source.service.create(baseCreate({ host: 'peer-host', operationId: first.operation_id }))
  assert.equal(retry.stages.link.status, 'succeeded')
  assert.equal(retry.stages.link.link_id, linkId)
  assert.equal(retry.stages.prompt.status, 'unknown')
  assert.equal(retry.stages.prompt.code, 'LINK_REVOKED')
  assert.equal(retry.stages.prompt.message_id, first.stages.prompt.message_id)
  assert.equal(retry.target.session_id, first.target.session_id)
  assert.equal(sourceManaged.connectCalls.length, 1)
  assert.equal(sourceManaged.sendCalls.length, 1)
  assert.equal(sourceManaged.retryCalls.length, 0)

  const repeated = await source.service.create(baseCreate({ host: 'peer-host', operationId: first.operation_id }))
  assert.deepEqual(repeated, retry)
  assert.equal(sourceManaged.connectCalls.length, 1)
  assert.equal(sourceManaged.sendCalls.length, 1)
  assert.equal(sourceManaged.retryCalls.length, 0)
})

test('explicit revocation of a registered but not-ready automatic link wins over create retry', async (t) => {
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  sourceManaged.connectError = new CollaborationError('tunnel failed after registering link', 'TUNNEL_FAILED')
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  assert.equal(first.stages.create.status, 'succeeded')
  assert.equal(first.stages.link.status, 'unknown')
  assert.equal(first.stages.title.status, 'succeeded')
  assert.equal(first.stages.prompt.status, 'not_run')
  const linkId = sourceManaged.localLinkId(request.requesterSessionId, first.target.session_id, 'rc-target-node')
  assert.equal(typeof linkId, 'string')
  assert.equal(sourceManaged.connectCalls.length, 1)
  const stored = JSON.parse(await readFile(join(source.stateDir, 'control.json'), 'utf8'))
  assert.equal(stored.operations[first.operation_id].linkId, linkId)

  sourceManaged.links.clear()
  const retry = await source.service.create({ ...request, operationId: first.operation_id })
  assert.equal(retry.stages.link.status, 'rejected')
  assert.equal(retry.stages.link.code, 'LINK_REVOKED')
  assert.equal(retry.stages.prompt.status, 'rejected')
  assert.equal(retry.stages.prompt.code, 'LINK_REVOKED')
  assert.equal(retry.target.session_id, first.target.session_id)
  assert.equal(sourceManaged.connectCalls.length, 1)
  assert.equal(sourceManaged.sendCalls.length, 0)
  assert.equal(sourceManaged.retryCalls.length, 0)

  const repeated = await source.service.create({ ...request, operationId: first.operation_id })
  assert.deepEqual(repeated, retry)
  assert.equal(sourceManaged.connectCalls.length, 1)
})

test('startup recovers a committed automatic link from the managed ledger before a later revocation', async (t) => {
  const dir = await tempDir(t)
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { stateDir: dir, managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  sourceManaged.connectError = new CollaborationError('tunnel failed after registering link', 'TUNNEL_FAILED')
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  const linkId = sourceManaged.localLinkId(request.requesterSessionId, first.target.session_id, 'rc-target-node')
  assert.equal(typeof linkId, 'string')
  await source.service.stop()

  // Simulate a crash after the manager committed its durable link but before
  // the control record could store the link id.
  const stored = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  stored.operations[first.operation_id].link = { status: 'pending' }
  delete stored.operations[first.operation_id].linkId
  await writeFile(join(dir, 'control.json'), JSON.stringify(stored))

  const restartedManaged = new FakeManaged('rc-source-node')
  restartedManaged.links.set(linkId, {
    sender: request.requesterSessionId, host: 'peer-host', target: first.target.session_id, allowResume: true,
    remoteNodeId: 'rc-target-node',
  })
  const restarted = new SessionControlService({
    ctx: {}, stateDir: dir, managed: restartedManaged, adapter: new FakeAdapter(), maxPromptBytes: 1024,
    retentionDays: 30, relayControl,
  })
  await restarted.start()
  t.after(() => restarted.stop())
  const reconciled = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.equal(reconciled.operations[first.operation_id].linkId, linkId)

  restartedManaged.links.clear()
  const retry = await restarted.create({ ...request, operationId: first.operation_id })
  assert.equal(retry.stages.link.status, 'rejected')
  assert.equal(retry.stages.link.code, 'LINK_REVOKED')
  assert.equal(retry.stages.prompt.status, 'rejected')
  assert.equal(retry.stages.prompt.code, 'LINK_REVOKED')
  assert.equal(retry.target.session_id, first.target.session_id)
  assert.equal(restartedManaged.connectCalls.length, 0)
  assert.equal(restartedManaged.sendCalls.length, 0)
})

test('automatic-link recovery and revocation are scoped to the target node that owns the Session id', async (t) => {
  const dir = await tempDir(t)
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { stateDir: dir, managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  const actualLinkId = first.stages.link.link_id
  assert.equal(typeof actualLinkId, 'string')
  await source.service.stop()

  // Simulate a crash after the manager committed its link but before control
  // state stored the link id or the reserved prompt message id.
  const stored = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  const operation = stored.operations[first.operation_id]
  operation.link = { status: 'pending' }
  delete operation.linkId
  operation.prompt = { status: 'not_run' }
  delete operation.promptMessageId
  await writeFile(join(dir, 'control.json'), JSON.stringify(stored))

  const restartedManaged = new FakeManaged('rc-source-node')
  // Another peer has a Session with the same id and its link is listed first.
  restartedManaged.links.set('lnk-other-peer', {
    sender: request.requesterSessionId, host: 'other-host', target: first.target.session_id, allowResume: true,
    remoteNodeId: 'rc-other-node',
  })
  restartedManaged.links.set(actualLinkId, {
    sender: request.requesterSessionId, host: 'peer-host', target: first.target.session_id, allowResume: true,
    remoteNodeId: 'rc-target-node',
  })
  const restarted = new SessionControlService({
    ctx: {}, stateDir: dir, managed: restartedManaged, adapter: new FakeAdapter(), maxPromptBytes: 1024,
    retentionDays: 30, relayControl,
  })
  await restarted.start()
  t.after(() => restarted.stop())
  const reconciled = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.equal(reconciled.operations[first.operation_id].linkId, actualLinkId)

  // Removing a link to a different node must not revoke this operation's link.
  restartedManaged.links.delete('lnk-other-peer')
  const retry = await restarted.create({ ...request, operationId: first.operation_id })
  assert.equal(retry.stages.link.status, 'succeeded')
  assert.equal(restartedManaged.connectCalls.length, 1)
  assert.equal(retry.target.session_id, first.target.session_id)
})

test('an explicitly rejected remote prompt is terminal and is not resent under the same operation', async (t) => {
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  sourceManaged.sendStatus = 'rejected'
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  const first = await source.service.create(baseCreate({ host: 'peer-host' }))
  assert.equal(first.stages.prompt.status, 'rejected')
  assert.equal(first.stages.prompt.code, 'TARGET_UNAVAILABLE')
  const retry = await source.service.create(baseCreate({ host: 'peer-host', operationId: first.operation_id }))
  assert.equal(retry.stages.prompt.status, 'rejected')
  assert.equal(sourceManaged.sendCalls.length, 1)
  assert.equal(sourceManaged.retryCalls.length, 0)
  assert.equal(target.adapter.createCalls.length, 1)
})

test('concurrent retries of the same operation share one create and one prompt', async (t) => {
  const adapter = new FakeAdapter()
  const original = adapter.createNamed.bind(adapter)
  let release
  const gate = new Promise(resolve => { release = resolve })
  adapter.createNamed = async (id) => {
    await gate
    return original(id)
  }
  const { service } = await serviceFor(t, { adapter })
  const pending = service.create(baseCreate())
  let operationId
  await waitFor(async () => {
    try {
      const operations = await readFile(join(service.options.stateDir, 'control.json'), 'utf8')
      operationId = Object.keys(JSON.parse(operations).operations)[0]
      return operationId !== undefined
    } catch {
      return false
    }
  }, { timeoutMs: 2000, intervalMs: 10 })
  const second = service.create(baseCreate({ operationId }))
  release()
  const [firstReport, secondReport] = await Promise.all([pending, second])
  assert.deepEqual(firstReport, secondReport)
  assert.equal(adapter.createCalls.length, 1)
  assert.equal(adapter.injectCalls.length, 1)
})

test('remote inspection and rename work through service-to-service control dispatch and preserve node identity', async (t) => {
  const targetAdapter = new FakeAdapter()
  targetAdapter.seed('target-session', { title: 'Existing', cursor: 9, seq: 9 })
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: targetAdapter })
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { managed: new FakeManaged('rc-source-node'), relayControl })
  const snapshot = await source.service.inspect({ sessionId: 'target-session', host: 'peer-host', signal: signal() })
  assert.equal(snapshot.via, 'remote')
  assert.equal(snapshot.host, 'peer-host')
  assert.equal(snapshot.node_id, 'rc-target-node')
  assert.equal(snapshot.title.value, 'Existing')
  const renamed = await source.service.rename({ sessionId: 'target-session', host: 'peer-host', title: '  Renamed   Now ', signal: signal() })
  assert.equal(renamed.via, 'remote')
  assert.equal(renamed.node_id, 'rc-target-node')
  assert.equal(renamed.title, 'Renamed Now')
  assert.equal(targetAdapter.renameCalls.length, 1)
})

test('an explicitly rejected target creation is terminal and is not attempted again', async (t) => {
  const adapter = new FakeAdapter({ createMode: 'reject' })
  const { service } = await serviceFor(t, { adapter })
  const first = await service.create(baseCreate())
  assert.equal(first.stages.create.status, 'rejected')
  assert.equal(first.stages.create.code, 'CREATE_PRESET_UNAVAILABLE')
  assert.equal(first.stages.title.status, 'not_run')
  assert.equal(first.stages.prompt.status, 'not_run')
  assert.equal(first.target, undefined)
  assert.equal(adapter.createCalls.length, 1)
  assert.equal(adapter.injectCalls.length, 0)

  const retry = await service.create(baseCreate({ operationId: first.operation_id }))
  assert.deepEqual(retry, first)
  assert.equal(adapter.createCalls.length, 1)
  assert.equal(adapter.injectCalls.length, 0)
})

test('valid remote rejection and title failure responses stay explicit through response validation', async (t) => {
  const rejectedAdapter = new FakeAdapter({ createMode: 'reject' })
  const rejectedTarget = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: rejectedAdapter })
  const rejectedManaged = new FakeManaged('rc-source-node')
  const relayToRejected = async (_host, request) => {
    try { return { ok: true, result: await rejectedTarget.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const rejectedSource = await serviceFor(t, { managed: rejectedManaged, adapter: new FakeAdapter(), relayControl: relayToRejected })
  const request = baseCreate({ host: 'peer-host' })
  const rejected = await rejectedSource.service.create(request)
  assert.equal(rejected.stages.create.status, 'rejected')
  assert.equal(rejected.stages.create.code, 'CREATE_PRESET_UNAVAILABLE')
  assert.equal(rejected.stages.title.status, 'not_run')
  assert.equal(rejected.stages.link.status, 'not_run')
  assert.equal(rejected.stages.prompt.status, 'not_run')
  assert.equal(rejected.target, undefined)
  assert.equal(rejectedManaged.connectCalls.length, 0)
  assert.equal(rejectedManaged.sendCalls.length, 0)
  const rejectedRetry = await rejectedSource.service.create({ ...request, operationId: rejected.operation_id })
  assert.deepEqual(rejectedRetry, rejected)
  assert.equal(rejectedAdapter.createCalls.length, 1)

  const renameAdapter = new FakeAdapter()
  const renameTarget = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: renameAdapter })
  const renameManaged = new FakeManaged('rc-source-node')
  const relayToRename = async (_host, request) => {
    try { return { ok: true, result: await renameTarget.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const renameSource = await serviceFor(t, { managed: renameManaged, adapter: new FakeAdapter(), relayControl: relayToRename })
  const invalidTitle = await renameSource.service.create(baseCreate({ host: 'peer-host', title: '   ' }))
  assert.equal(invalidTitle.stages.create.status, 'succeeded')
  assert.equal(invalidTitle.stages.title.status, 'rejected')
  assert.equal(invalidTitle.stages.title.code, 'TITLE_INVALID')
  assert.equal(invalidTitle.stages.link.status, 'succeeded')
  assert.equal(invalidTitle.stages.prompt.status, 'accepted')
  assert.equal(renameAdapter.renameCalls.length, 1)
  assert.equal(renameAdapter.injectCalls.length, 0)
  assert.equal(renameManaged.sendCalls.length, 1)
})

test('remote create separates confirmed non-execution from uncertain or cancelled dispatch', async (t) => {
  const notRunCases = [
    ['REMOTE_PLUGIN_NOT_READY', 'REMOTE_PLUGIN_NOT_READY'],
    ['UNSUPPORTED_CONTROL_ACTION', 'REMOTE_UNSUPPORTED'],
    ['SESSION_CONTROL_UNAVAILABLE', 'REMOTE_UNSUPPORTED'],
    ['SSH_UNAVAILABLE', 'SSH_UNAVAILABLE'],
  ]
  for (const [relayCode, expectedCode] of notRunCases) {
    const relayControl = async () => ({ ok: false, error: { code: relayCode, message: 'simulated relay failure' } })
    const { service, adapter, managed } = await serviceFor(t, { relayControl })
    const report = await service.create(baseCreate({ host: 'peer-host' }))
    assert.equal(report.stages.create.status, 'not_run', relayCode)
    assert.equal(report.stages.create.code, expectedCode)
    assert.equal(report.stages.title.status, 'not_run')
    assert.equal(report.stages.link.status, 'not_run')
    assert.equal(report.stages.prompt.status, 'not_run')
    assert.equal(report.target, undefined)
    assert.equal(adapter.createCalls.length, 0)
    assert.equal(managed.connectCalls.length, 0)
  }

  const unknownCases = [
    ['SSH_TIMEOUT', 'REMOTE_TIMEOUT'],
    ['SSH_RELAY_FAILED', 'SSH_RELAY_FAILED'],
    ['REMOTE_PLUGIN_TIMEOUT', 'REMOTE_TIMEOUT'],
    ['REMOTE_PLUGIN_INVALID_RESPONSE', 'REMOTE_PLUGIN_UNAVAILABLE'],
    ['REMOTE_HELPER_FAILED', 'REMOTE_PLUGIN_UNAVAILABLE'],
    ['CONNECT_CANCELLED', 'CREATE_OUTCOME_UNKNOWN'],
  ]
  for (const [relayCode, expectedCode] of unknownCases) {
    const relayControl = async () => ({ ok: false, error: { code: relayCode, message: 'simulated ambiguous outcome' } })
    const { service, adapter, managed } = await serviceFor(t, { relayControl })
    const report = await service.create(baseCreate({ host: 'peer-host' }))
    assert.equal(report.stages.create.status, 'unknown', relayCode)
    assert.equal(report.stages.create.code, expectedCode)
    assert.equal(report.stages.title.status, 'not_run')
    assert.equal(report.stages.link.status, 'not_run')
    assert.equal(report.stages.prompt.status, 'not_run')
    assert.equal(report.target, undefined)
    assert.equal(adapter.createCalls.length, 0)
    assert.equal(managed.connectCalls.length, 0)
  }
})

test('remote inspect and rename keep transport failures distinct from idle state or applied rename', async (t) => {
  const inspectCases = [
    ['SSH_TIMEOUT', 'REMOTE_TIMEOUT'],
    ['REMOTE_PLUGIN_TIMEOUT', 'REMOTE_TIMEOUT'],
    ['SSH_RELAY_FAILED', 'SSH_RELAY_FAILED'],
    ['REMOTE_PLUGIN_UNAVAILABLE', 'REMOTE_PLUGIN_UNAVAILABLE'],
    ['REMOTE_PLUGIN_NOT_READY', 'REMOTE_PLUGIN_NOT_READY'],
    ['UNSUPPORTED_CONTROL_ACTION', 'REMOTE_UNSUPPORTED'],
  ]
  for (const [relayCode, expectedCode] of inspectCases) {
    const relayControl = async () => ({ ok: false, error: { code: relayCode, message: 'simulated transport failure' } })
    const { service } = await serviceFor(t, { relayControl })
    await assert.rejects(
      () => service.inspect({ sessionId: 'target', host: 'peer-host', signal: signal() }),
      error => error.code === expectedCode,
    )
  }

  const renameCases = [
    'SSH_TIMEOUT',
    'REMOTE_PLUGIN_TIMEOUT',
    'SSH_RELAY_FAILED',
    'REMOTE_PLUGIN_UNAVAILABLE',
    'REMOTE_PLUGIN_INVALID_RESPONSE',
    'REMOTE_HELPER_FAILED',
    'CONNECT_CANCELLED',
  ]
  for (const relayCode of renameCases) {
    const relayControl = async () => ({ ok: false, error: { code: relayCode, message: 'simulated ambiguous result' } })
    const { service } = await serviceFor(t, { relayControl })
    await assert.rejects(
      () => service.rename({ sessionId: 'target', host: 'peer-host', title: 'New title', signal: signal() }),
      error => error.code === 'RENAME_OUTCOME_UNKNOWN',
      relayCode,
    )
  }

  const invalidInspect = await serviceFor(t, { relayControl: async () => ({ ok: true, result: { session_id: 'target' } }) })
  await assert.rejects(
    () => invalidInspect.service.inspect({ sessionId: 'target', host: 'peer-host', signal: signal() }),
    error => error.code === 'REMOTE_INVALID_RESPONSE',
  )
  const invalidRename = await serviceFor(t, { relayControl: async () => ({ ok: true, result: { session_id: 'target' } }) })
  await assert.rejects(
    () => invalidRename.service.rename({ sessionId: 'target', host: 'peer-host', title: 'New title', signal: signal() }),
    error => error.code === 'RENAME_OUTCOME_UNKNOWN',
  )
  const blankAcceptedRename = await serviceFor(t, {
    relayControl: async () => ({
      ok: true,
      result: { via: 'local', node_id: 'rc-target-node', session_id: 'target', title: ' \n\t ', seq: 4 },
    }),
  })
  await assert.rejects(
    () => blankAcceptedRename.service.rename({ sessionId: 'target', host: 'peer-host', title: 'New title', signal: signal() }),
    error => error.code === 'RENAME_OUTCOME_UNKNOWN',
  )
})

test('remote inspection exposes only the validated public whitelist and rejects contradictory snapshots', async (t) => {
  const valid = await serviceFor(t, {
    relayControl: async () => ({
      ok: true,
      result: remoteInspection({ internal_secret: 'MUST_NOT_REACH_MODEL', via: 'remote' }),
    }),
  })
  const snapshot = await valid.service.inspect({ sessionId: 'target', host: 'peer-host', signal: signal() })
  assert.deepEqual(snapshot, {
    ...remoteInspection(),
    via: 'remote',
    host: 'peer-host',
  })
  assert.equal(Object.hasOwn(snapshot, 'internal_secret'), false)
  assert.equal(JSON.stringify(snapshot).includes('MUST_NOT_REACH_MODEL'), false)

  const invalidCases = [
    ['unloaded Session claims to run', { running: true, activity: 'unloaded' }],
    ['running flag and activity disagree', { activity: 'loaded_idle' }],
    ['readable queue totals disagree', {
      loaded: true, activity: 'loaded_idle',
      queue: { readable: true, queued: 1, steering: 1, context: 0, total: 1 },
    }],
    ['unloaded Session claims a readable queue', {
      queue: { readable: true, queued: 0, steering: 0, context: 0, total: 0 },
    }],
    ['loaded Session hides its queue', {
      loaded: true, activity: 'loaded_idle',
      queue: { readable: false, queued: null, steering: null, context: null, total: null },
    }],
    ['pending input kinds repeat', { pending_input: ['approval', 'approval'] }],
    ['projection cursor is not an integer', { projections: { availability: 'sequenced', as_of_seq: '3' } }],
    ['present title has no text', { title: { availability: 'present' } }],
    ['present title is empty', { title: { availability: 'present', value: '' } }],
    ['present title is whitespace-only', { title: { availability: 'present', value: ' \n\t ' } }],
    ['present title exceeds the supported bound', { title: { availability: 'present', value: 'x'.repeat(32_769) } }],
    ['todo text exceeds its bound', {
      todos: { availability: 'present', items: [{ content: 'x'.repeat(501), status: 'pending' }] },
    }],
    ['goal phase is missing', { goal: { availability: 'present', value: { objective: 'Ship' } } }],
    ['goal phase is outside the native lifecycle', {
      goal: { availability: 'present', value: { objective: 'Ship', phase: 'invented' } },
    }],
    ['goal revision is not positive', {
      goal: { availability: 'present', value: { objective: 'Ship', phase: 'active', revision: 0 } },
    }],
    ['goal rounds exceed the configured cap', {
      goal: { availability: 'present', value: { objective: 'Ship', phase: 'active', max_goal_rounds: 2, rounds_started: 3 } },
    }],
  ]
  for (const [label, overrides] of invalidCases) {
    const invalid = await serviceFor(t, { relayControl: async () => ({ ok: true, result: remoteInspection(overrides) }) })
    await assert.rejects(
      () => invalid.service.inspect({ sessionId: 'target', host: 'peer-host', signal: signal() }),
      error => error.code === 'REMOTE_INVALID_RESPONSE',
      label,
    )
  }
})

test('remote create responses are validated before their stages can be recorded', async (t) => {
  const base = planned => ({
    node_id: 'rc-target-node',
    session_id: planned,
    cwd: '/target/work',
    agent_preset: 'default-preset',
    create: { status: 'succeeded' },
    title: { status: 'succeeded', title: 'Planned Child', seq: 1 },
  })
  const invalidCases = [
    ['unknown status with a non-string code', () => ({
      node_id: 'rc-target-node', create: { status: 'bogus_status', code: 42 }, title: { status: 'not_run' },
    })],
    ['success without the planned identity', planned => ({ ...base(planned), session_id: undefined })],
    ['success reporting another identity', planned => ({ ...base(planned), session_id: `${planned}-other` })],
    ['title success without title or sequence', planned => ({
      ...base(planned), title: { status: 'succeeded', title: 'Missing sequence' },
    })],
    ['title success exceeds the supported title bound', planned => ({
      ...base(planned), title: { status: 'succeeded', title: 'x'.repeat(32_769), seq: 1 },
    })],
    ['title success normalizes to blank', planned => ({
      ...base(planned), title: { status: 'succeeded', title: ' \n\t ', seq: 1 },
    })],
    ['stage code exceeds its persisted bound', planned => ({
      ...base(planned),
      create: { status: 'rejected', code: 'A'.repeat(65), message: 'rejected' },
      title: { status: 'not_run' },
    })],
    ['stage message exceeds its persisted bound', planned => ({
      ...base(planned),
      create: { status: 'rejected', code: 'CREATE_REJECTED', message: 'x'.repeat(1001) },
      title: { status: 'not_run' },
    })],
    ['successful create with a skipped requested title', planned => ({
      ...base(planned), title: { status: 'not_run' },
    })],
    ['rejected create claiming a successful title', planned => ({
      ...base(planned), create: { status: 'rejected', code: 'CREATE_REJECTED' },
      title: { status: 'succeeded', title: 'Must not exist', seq: 1 },
    })],
    ['unknown create returning a target identity', planned => ({
      node_id: 'rc-target-node', session_id: planned, cwd: '/target/work', agent_preset: null,
      create: { status: 'unknown', code: 'CREATE_OUTCOME_UNKNOWN' }, title: { status: 'not_run' },
    })],
  ]
  for (const [label, build] of invalidCases) {
    let planned
    const { service, stateDir } = await serviceFor(t, {
      relayControl: async (_host, request) => {
        planned = request.request.plannedSessionId
        return { ok: true, result: build(planned) }
      },
    })
    const report = await service.create(baseCreate({ host: 'peer-host' }))
    assert.equal(report.stages.create.status, 'unknown', label)
    assert.equal(report.stages.create.code, 'OUTCOME_UNKNOWN', label)
    assert.equal(report.target, undefined, label)
    assert.equal(report.stages.title.status, 'not_run', label)
    assert.equal(report.stages.link.status, 'not_run', label)
    assert.equal(report.stages.prompt.status, 'not_run', label)
    await service.stop()

    // Invalid statuses or extra fields must never make the durable ledger unreadable.
    const reopened = await ControlRepository.open(stateDir, { retentionDays: 30 })
    const stored = reopened.snapshot().operations[report.operation_id]
    assert.deepEqual(stored.create, report.stages.create, label)
    assert.deepEqual(stored.title, report.stages.title, label)
  }
})

test('remote prompt recovery falls back to the reserved message id only when retry has no reusable record', async (t) => {
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  sourceManaged.sendStatus = 'unknown'
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  assert.equal(first.stages.prompt.status, 'unknown')
  const reserved = first.stages.prompt.message_id
  assert.equal(typeof reserved, 'string')
  assert.equal(sourceManaged.sendCalls.length, 1)
  assert.equal(sourceManaged.sendCalls[0].messageId, reserved)

  // Simulate the persisted control intent surviving before the runtime outbox
  // received its first record. Recovery must send the same message identity.
  sourceManaged.outbox.clear()
  sourceManaged.retryStatus = 'unknown'
  const second = await source.service.create(baseCreate({ host: 'peer-host', operationId: first.operation_id }))
  assert.equal(second.stages.prompt.status, 'unknown')
  assert.equal(second.stages.prompt.message_id, reserved)
  assert.equal(sourceManaged.retryCalls.length, 1)
  assert.equal(sourceManaged.sendCalls.length, 2)
  assert.equal(sourceManaged.sendCalls[1].messageId, reserved)
  assert.equal(sourceManaged.sendCalls[1].message, request.prompt)

  const third = await source.service.create(baseCreate({ host: 'peer-host', operationId: first.operation_id }))
  assert.equal(third.stages.prompt.status, 'unknown')
  assert.equal(third.stages.prompt.message_id, reserved)
  assert.equal(sourceManaged.retryCalls.length, 2)
  assert.equal(sourceManaged.sendCalls.length, 2)

  sourceManaged.retryStatus = 'accepted'
  const fourth = await source.service.create(baseCreate({ host: 'peer-host', operationId: first.operation_id }))
  assert.equal(fourth.stages.prompt.status, 'accepted')
  assert.equal(fourth.stages.prompt.message_id, reserved)
  assert.equal(sourceManaged.retryCalls.length, 3)
  assert.equal(sourceManaged.sendCalls.length, 2)
  assert.equal(target.adapter.createCalls.length, 1)
  assert.equal(sourceManaged.connectCalls.length, 1)
})

test('create validates its inputs before recording an operation or dispatching work', async (t) => {
  let relayCalls = 0
  const { service, adapter, stateDir } = await serviceFor(t, {
    relayControl: async () => { relayCalls += 1; throw new Error('invalid input must not reach the relay') },
  })
  for (const prompt of ['   ', 'bad\u0000prompt', '你'.repeat(342)]) {
    await assert.rejects(() => service.create(baseCreate({ prompt })), error => error.code === 'INVALID_PROMPT')
  }
  for (const title of [42, 'x'.repeat(32_769)]) {
    await assert.rejects(() => service.create(baseCreate({ title })), error => error.code === 'INVALID_TITLE')
    await assert.rejects(
      () => service.create({ requesterSessionId: 'caller-session', hasRequestFields: true, title, signal: signal() }),
      error => error.code === 'INVALID_TITLE',
    )
  }
  for (const host of ['bad host', '-peer', 'peer!', 'a'.repeat(256), 'bad\nhost']) {
    await assert.rejects(() => service.create(baseCreate({ host })), error => error.code === 'INVALID_SSH_HOST')
    await assert.rejects(
      () => service.rename({ sessionId: 'target', host, title: 'New title', signal: signal() }),
      error => error.code === 'INVALID_SSH_HOST',
    )
  }
  for (const operationId of ['op-short', 'op-ABCDEF0123456789ABCDEF01', 'create-1']) {
    await assert.rejects(
      () => service.create({ requesterSessionId: 'caller-session', operationId, hasRequestFields: false, signal: signal() }),
      error => error.code === 'INVALID_OPERATION_ID',
    )
  }
  for (const title of [42, 'x'.repeat(32_769)]) {
    await assert.rejects(
      () => service.rename({ sessionId: 'target', title, signal: signal() }),
      error => error.code === 'INVALID_TITLE',
    )
    await assert.rejects(
      () => service.rename({ sessionId: 'target', host: 'peer-host', title, signal: signal() }),
      error => error.code === 'INVALID_TITLE',
    )
  }
  await assert.rejects(
    () => service.create({
      requesterSessionId: 'caller-session', operationId: `op-${'0'.repeat(24)}`, hasRequestFields: false, signal: signal(),
    }),
    error => error.code === 'OPERATION_NOT_FOUND',
  )
  assert.equal(adapter.createCalls.length, 0)
  assert.equal(adapter.renameCalls.length, 0)
  assert.equal(relayCalls, 0)
  await assert.rejects(() => readFile(join(stateDir, 'control.json'), 'utf8'), error => error.code === 'ENOENT')

  const accepted = await service.create(baseCreate({ prompt: '第一行\n\t第二行' }))
  assert.equal(accepted.stages.create.status, 'succeeded')
  assert.equal(accepted.stages.prompt.status, 'accepted')
  assert.equal(adapter.createCalls.length, 1)
})

test('target creation ledger survives source-operation pruning and control state rejects corruption', async (t) => {
  const dir = await tempDir(t)
  let clock = new Date('2026-12-27T00:00:00.000Z')
  const first = await serviceFor(t, { stateDir: dir, now: () => clock })
  const report = await first.service.create(baseCreate())
  await first.service.stop()
  const raw = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.equal(Object.keys(raw.operations).length, 1)
  assert.equal(Object.keys(raw.creations).length, 1)
  const reopened = await ControlRepository.open(dir, { retentionDays: 30, now: () => new Date('2027-02-01T00:00:00.000Z') })
  const state = reopened.snapshot()
  assert.equal(Object.keys(state.operations).length, 0)
  assert.equal(Object.keys(state.creations).length, 1)

  await writeFile(join(dir, 'control.json'), JSON.stringify({ ...state, extra: true }))
  await assert.rejects(() => ControlRepository.open(dir), /invalid/)
  await writeFile(join(dir, 'control.json'), '{not json')
  await assert.rejects(() => ControlRepository.open(dir), /not valid JSON/)
})

test('unconfirmed source operations survive retention pruning while the target ledger remains', async (t) => {
  const dir = await tempDir(t)
  const clock = () => new Date('2026-12-27T00:00:00.000Z')
  const adapter = new FakeAdapter()
  const { service } = await serviceFor(t, { stateDir: dir, adapter, now: clock })
  const completed = await service.create(baseCreate())
  adapter.injectMode = 'unknown-after'
  const partial = await service.create(baseCreate({ prompt: 'Second private prompt' }))
  assert.equal(completed.stages.prompt.status, 'accepted')
  assert.equal(partial.stages.create.status, 'succeeded')
  assert.equal(partial.stages.prompt.status, 'unknown')
  assert.equal(adapter.createCalls.length, 2)
  await service.stop()

  const reopened = await ControlRepository.open(dir, { retentionDays: 30, now: () => new Date('2027-02-01T00:00:00.000Z') })
  const state = reopened.snapshot()
  assert.deepEqual(Object.keys(state.operations), [partial.operation_id])
  assert.equal(state.operations[partial.operation_id].prompt.status, 'unknown')
  assert.equal(Object.keys(state.creations).length, 2)
})

test('plugin activation does not prune control state before it owns the instance lock', async (t) => {
  const dir = await tempDir(t)
  const old = '2025-01-01T00:00:00.000Z'
  const operationId = `op-${'a'.repeat(24)}`
  await writeFile(join(dir, 'control.json'), JSON.stringify({
    version: 1,
    operations: {
      [operationId]: {
        operationId, requesterNodeId: 'rc-lock-source', requesterSessionId: 'caller-session', host: null,
        fingerprint: 'a'.repeat(64), plannedSessionId: 'session-lock-probe',
        promptRequested: false, titleRequested: false, createdAt: old, updatedAt: old,
        create: { status: 'succeeded' }, title: { status: 'not_requested' },
        link: { status: 'not_applicable' }, prompt: { status: 'not_requested' },
      },
    },
    creations: {},
  }))
  const held = await ManagedInstanceLock.acquire(dir)
  t.after(() => held.release())
  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    effect(callback) { disposers.push(callback); return () => {} },
  }
  await assert.rejects(
    () => apply(ctx, { stateDir: dir, stateRetentionDays: 30 }),
    /already in use by process/,
  )
  const untouched = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.ok(Object.hasOwn(untouched.operations, operationId), 'control state must remain untouched without the instance lock')
})

test('stopping waits for an admitted create whose first ledger write is still in progress', async (t) => {
  const { service, adapter, stateDir } = await serviceFor(t)
  const repository = service.repository
  const originalUpdate = repository.update.bind(repository)
  let enteredResolve
  const entered = new Promise(resolve => { enteredResolve = resolve })
  let releaseResolve
  const gate = new Promise(resolve => { releaseResolve = resolve })
  let blockFirst = true
  repository.update = async (mutate) => {
    if (blockFirst) {
      blockFirst = false
      enteredResolve()
      await gate
    }
    return originalUpdate(mutate)
  }
  const pending = service.create(baseCreate())
  await entered
  let stopped = false
  const stopping = service.stop().then(() => { stopped = true })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(stopped, false, 'stop must not release the manager lock while the first control write is pending')
  releaseResolve()
  await assert.rejects(pending, error => error.code === 'NOT_RUNNING')
  await stopping
  assert.equal(stopped, true)
  assert.equal(adapter.createCalls.length, 0, 'a create stopped before dispatch must not touch the target')
  const stored = JSON.parse(await readFile(join(stateDir, 'control.json'), 'utf8'))
  const records = Object.values(stored.operations)
  assert.equal(records.length, 1)
  assert.deepEqual(records[0].create, { status: 'pending' })
})

test('stopping awaits already admitted local rename and inspect calls', async (t) => {
  const renameFixture = await serviceFor(t)
  renameFixture.adapter.seed('rename-target')
  let renameStartedResolve
  const renameStarted = new Promise(resolve => { renameStartedResolve = resolve })
  let releaseRename
  const renameGate = new Promise(resolve => { releaseRename = resolve })
  const nativeRename = renameFixture.adapter.rename.bind(renameFixture.adapter)
  renameFixture.adapter.rename = async (...args) => {
    renameStartedResolve()
    await renameGate
    return nativeRename(...args)
  }
  const renaming = renameFixture.service.rename({ sessionId: 'rename-target', title: 'New title', signal: signal() })
  let renameSettled = false
  renaming.then(() => { renameSettled = true }, () => { renameSettled = true })
  await renameStarted
  let renameStopSettled = false
  const stoppingRename = renameFixture.service.stop().then(() => { renameStopSettled = true })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(renameSettled, false)
  assert.equal(renameStopSettled, false, 'stop must await a native rename that is already committed to running')
  releaseRename()
  assert.equal((await renaming).title, 'New title')
  await stoppingRename
  assert.equal(renameSettled, true)

  const inspectFixture = await serviceFor(t)
  let inspectStartedResolve
  const inspectStarted = new Promise(resolve => { inspectStartedResolve = resolve })
  let rejectInspect
  inspectFixture.adapter.inspect = (id, readSignal) => new Promise((_resolve, reject) => {
    inspectStartedResolve()
    readSignal.addEventListener('abort', () => {
      rejectInspect = () => reject(new CollaborationError('inspection stopped', 'PLUGIN_STOPPING'))
    }, { once: true })
  })
  const inspecting = inspectFixture.service.inspect({ sessionId: 'target', signal: signal() })
  let inspectSettled = false
  const observedInspection = inspecting.catch(error => {
    inspectSettled = true
    throw error
  })
  await inspectStarted
  let inspectStopSettled = false
  const stoppingInspect = inspectFixture.service.stop().then(() => { inspectStopSettled = true })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(typeof rejectInspect, 'function', 'stop must abort an in-progress inspection')
  assert.equal(inspectSettled, false)
  assert.equal(inspectStopSettled, false)
  rejectInspect()
  await assert.rejects(observedInspection, error => error.code === 'PLUGIN_STOPPING')
  await stoppingInspect
  assert.equal(inspectSettled, true)
})

test('a title retry failure cannot demote a confirmed create or target identity', async (t) => {
  const targetAdapter = new FakeAdapter()
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: targetAdapter })
  const originalRename = targetAdapter.rename.bind(targetAdapter)
  let renameAttempts = 0
  targetAdapter.rename = async (...args) => {
    renameAttempts += 1
    if (renameAttempts === 1) throw new CollaborationError('rename outcome unknown', 'RENAME_OUTCOME_UNKNOWN')
    return originalRename(...args)
  }
  const sourceManaged = new FakeManaged('rc-source-node')
  let failTitleRetry = false
  const relayControl = async (_host, request) => {
    if (failTitleRetry) return { ok: false, error: { code: 'SSH_TIMEOUT', message: 'relay timed out' } }
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  assert.equal(first.stages.create.status, 'succeeded')
  assert.equal(first.stages.title.status, 'unknown')
  assert.equal(first.stages.title.code, 'RENAME_OUTCOME_UNKNOWN')
  assert.equal(first.stages.link.status, 'succeeded')
  assert.equal(first.stages.prompt.status, 'accepted')

  failTitleRetry = true
  const second = await source.service.create({ ...request, operationId: first.operation_id })
  assert.deepEqual(second.stages.create, first.stages.create)
  assert.deepEqual(second.target, first.target)
  assert.equal(second.stages.title.status, 'unknown')
  assert.equal(second.stages.title.code, 'RENAME_OUTCOME_UNKNOWN')
  assert.deepEqual(second.stages.link, first.stages.link)
  assert.deepEqual(second.stages.prompt, first.stages.prompt)
  assert.equal(sourceManaged.connectCalls.length, 1)
  assert.equal(sourceManaged.sendCalls.length, 1)
  assert.equal(sourceManaged.retryCalls.length, 0)

  failTitleRetry = false
  const third = await source.service.create({ ...request, operationId: first.operation_id })
  assert.equal(third.stages.create.status, 'succeeded')
  assert.equal(third.stages.title.status, 'succeeded')
  assert.equal(third.stages.title.title, 'Plan Alpha')
  assert.deepEqual(third.target, first.target)
  assert.equal(sourceManaged.connectCalls.length, 1)
  assert.equal(sourceManaged.sendCalls.length, 1)
  assert.equal(renameAttempts, 2)
})

test('a definite title retry failure cannot erase an earlier unknown rename attempt', async (t) => {
  const targetAdapter = new FakeAdapter()
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: targetAdapter })
  const nativeRename = targetAdapter.rename.bind(targetAdapter)
  let dropResult = true
  targetAdapter.rename = async (...args) => {
    const accepted = await nativeRename(...args)
    if (dropResult) {
      dropResult = false
      throw new CollaborationError('the native rename was applied but its result was not recorded', 'RENAME_OUTCOME_UNKNOWN')
    }
    return accepted
  }
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  assert.equal(first.stages.create.status, 'succeeded')
  assert.deepEqual(first.stages.title, {
    status: 'unknown',
    code: 'RENAME_OUTCOME_UNKNOWN',
    message: 'the native rename was applied but its result was not recorded',
  })
  assert.equal(first.stages.link.status, 'succeeded')
  assert.equal(first.stages.prompt.status, 'accepted')
  const targetId = first.target.session_id
  assert.equal(targetAdapter.targets.get(targetId).title, 'Plan Alpha')

  // The earlier attempt already changed the title. Archiving the target makes
  // the later retry deterministically fail without undoing that earlier rename.
  targetAdapter.targets.get(targetId).archived = true
  const retry = await source.service.create({ ...request, operationId: first.operation_id })
  assert.deepEqual(retry.stages.create, first.stages.create)
  assert.deepEqual(retry.target, first.target)
  assert.deepEqual(retry.stages.title, {
    status: 'unknown',
    code: 'RENAME_OUTCOME_UNKNOWN',
    message: 'a previous rename attempt was not confirmed; the later retry did not change the title, but the earlier outcome remains unknown',
  })
  assert.deepEqual(retry.stages.link, first.stages.link)
  assert.deepEqual(retry.stages.prompt, first.stages.prompt)
  assert.equal(targetAdapter.renameCalls.length, 2)
  assert.equal(targetAdapter.targets.get(targetId).title, 'Plan Alpha')
  const targetRecord = Object.values(target.service.repository.snapshot().creations)[0]
  assert.equal(targetRecord.titleState, 'unknown')
  assert.equal(targetRecord.titleResult.status, 'unknown')
  assert.equal(source.service.repository.snapshot().operations[first.operation_id].title.status, 'unknown')
})

test('a definite target rejection on retry cannot relabel a possibly executed creation as rejected', async (t) => {
  const targetAdapter = new FakeAdapter({ createMode: 'throw-after-create' })
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: targetAdapter })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  assert.deepEqual(first.stages.create, {
    status: 'unknown',
    code: 'CREATE_OUTCOME_UNKNOWN',
    message: 'simulated crash after native creation',
  })
  assert.equal(first.target, undefined)
  assert.deepEqual(first.stages.title, { status: 'not_run' })
  assert.deepEqual(first.stages.link, { status: 'not_run' })
  assert.deepEqual(first.stages.prompt, { status: 'not_run' })
  assert.equal(targetAdapter.createCalls.length, 1)
  const targetId = targetAdapter.createCalls[0]
  assert.equal(targetAdapter.targets.get(targetId).exists, true)

  // The planned Session exists and is now archived. That is compatible with
  // the earlier unconfirmed native creation; it does not prove non-creation.
  targetAdapter.targets.get(targetId).archived = true
  const retry = await source.service.create({ ...request, operationId: first.operation_id })
  assert.deepEqual(retry.stages.create, {
    status: 'unknown',
    code: 'CREATE_OUTCOME_UNKNOWN',
    message: 'a previous creation attempt was not confirmed; the planned Session identity is now archived, so the earlier attempt may have created it',
  })
  assert.equal(retry.target, undefined)
  assert.deepEqual(retry.stages.title, { status: 'not_run' })
  assert.deepEqual(retry.stages.link, { status: 'not_run' })
  assert.deepEqual(retry.stages.prompt, { status: 'not_run' })
  assert.equal(targetAdapter.createCalls.length, 1)
  assert.equal(targetAdapter.renameCalls.length, 0)
  assert.equal(targetAdapter.targets.get(targetId).exists, true)
  const targetRecord = Object.values(target.service.repository.snapshot().creations)[0]
  assert.equal(targetRecord.createState, 'unknown')
  assert.equal(targetRecord.createCode, 'CREATE_OUTCOME_UNKNOWN')
  assert.equal(targetRecord.titleState, 'pending')
  assert.equal(source.service.repository.snapshot().operations[first.operation_id].create.status, 'unknown')
})

test('an explicit removal while a link retry is awaiting persistence prevents any replacement link or prompt', async (t) => {
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  sourceManaged.connectError = new CollaborationError('tunnel failed after registering link', 'TUNNEL_FAILED')
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  const originalLinkId = sourceManaged.localLinkId(request.requesterSessionId, first.target.session_id, 'rc-target-node')
  assert.equal(first.stages.link.status, 'unknown')
  assert.equal(typeof originalLinkId, 'string')

  const repository = source.service.repository
  const originalUpdate = repository.update.bind(repository)
  let enteredResolve
  const entered = new Promise(resolve => { enteredResolve = resolve })
  let releaseResolve
  const gate = new Promise(resolve => { releaseResolve = resolve })
  let blockPendingMarker = true
  repository.update = async (mutate) => {
    if (blockPendingMarker) {
      const draft = repository.snapshot()
      mutate(draft)
      if (draft.operations[first.operation_id]?.link.status === 'pending') {
        blockPendingMarker = false
        enteredResolve()
        await gate
      }
    }
    return originalUpdate(mutate)
  }
  const retry = source.service.create({ ...request, operationId: first.operation_id })
  await entered
  sourceManaged.links.delete(originalLinkId)
  sourceManaged.retiredLinks.add(originalLinkId)
  releaseResolve()
  const report = await retry
  assert.equal(report.stages.link.status, 'rejected')
  assert.equal(report.stages.link.code, 'LINK_REVOKED')
  assert.equal(report.stages.prompt.status, 'rejected')
  assert.equal(report.stages.prompt.code, 'LINK_REVOKED')
  assert.equal(sourceManaged.connectCalls.length, 1, 'revocation during the marker write must prevent a new connect')
  assert.equal(sourceManaged.sendCalls.length, 0)
  assert.equal(sourceManaged.retryCalls.length, 0)
})

test('a replacement link created while the old one is revoked is removed before the retry settles', async (t) => {
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  sourceManaged.connectError = new CollaborationError('tunnel failed after registering link', 'TUNNEL_FAILED')
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  const originalLinkId = sourceManaged.localLinkId(request.requesterSessionId, first.target.session_id, 'rc-target-node')
  assert.equal(typeof originalLinkId, 'string')

  const originalConnect = sourceManaged.connect.bind(sourceManaged)
  let attempts = 0
  let replacementLinkId
  sourceManaged.connect = async (input) => {
    attempts += 1
    const result = await originalConnect(input)
    if (attempts === 1) {
      replacementLinkId = result.link_id
      sourceManaged.links.delete(originalLinkId)
      sourceManaged.retiredLinks.add(originalLinkId)
    }
    return result
  }
  const retry = await source.service.create({ ...request, operationId: first.operation_id })
  assert.equal(attempts, 1)
  assert.notEqual(replacementLinkId, originalLinkId)
  assert.equal(retry.stages.link.status, 'rejected')
  assert.equal(retry.stages.link.code, 'LINK_REVOKED')
  assert.equal(retry.stages.prompt.status, 'rejected')
  assert.equal(retry.stages.prompt.code, 'LINK_REVOKED')
  assert.deepEqual(sourceManaged.removeCalls.map(call => call.linkId), [replacementLinkId])
  assert.equal(sourceManaged.links.size, 0)
  assert.equal(sourceManaged.sendCalls.length, 0)
  assert.equal(sourceManaged.retryCalls.length, 0)
})

test('stopping the control domain cancels a hanging cleanup removal without losing revoked settlement', async (t) => {
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  sourceManaged.connectError = new CollaborationError('tunnel failed after registering link', 'TUNNEL_FAILED')
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  const originalLinkId = sourceManaged.localLinkId(request.requesterSessionId, first.target.session_id, 'rc-target-node')
  assert.equal(typeof originalLinkId, 'string')

  const originalConnect = sourceManaged.connect.bind(sourceManaged)
  let replacementLinkId
  sourceManaged.connect = async (input) => {
    const result = await originalConnect(input)
    replacementLinkId = result.link_id
    sourceManaged.links.delete(originalLinkId)
    sourceManaged.retiredLinks.add(originalLinkId)
    return result
  }
  let cleanupSignal
  let cleanupStartedResolve
  const cleanupStarted = new Promise((resolve) => { cleanupStartedResolve = resolve })
  sourceManaged.remove = async (input) => {
    cleanupSignal = input.signal
    sourceManaged.removeCalls.push({ ...input, signal: undefined })
    sourceManaged.links.delete(input.linkId)
    sourceManaged.retiredLinks.add(input.linkId)
    cleanupStartedResolve()
    // The real manager has already committed local removal here and is now
    // waiting on a remote notification that only stops with the lifecycle.
    await new Promise((resolve) => {
      if (input.signal.aborted) resolve()
      else input.signal.addEventListener('abort', resolve, { once: true })
    })
    return {
      link_id: input.linkId, local_removed: true, local_credential_revoked: true,
      peer_notified: false, peer_removal_error: 'CONNECT_CANCELLED: stopped during remote removal',
      peer_credential_revoked: false,
    }
  }

  const pending = source.service.create({ ...request, operationId: first.operation_id })
  await cleanupStarted
  const stopping = source.service.stop()
  const settled = await Promise.race([
    Promise.all([pending, stopping]),
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('control stop did not cancel hanging cleanup removal')), 1000)
      timer.unref()
    }),
  ])
  const [retry] = settled
  assert.equal(cleanupSignal.aborted, true)
  assert.equal(retry.stages.link.status, 'rejected')
  assert.equal(retry.stages.link.code, 'LINK_REVOKED')
  assert.equal(retry.stages.prompt.status, 'rejected')
  assert.equal(retry.stages.prompt.code, 'LINK_REVOKED')
  assert.equal(sourceManaged.removeCalls.length, 1)
  assert.equal(sourceManaged.sendCalls.length, 0)
  assert.equal(sourceManaged.links.has(replacementLinkId), false)
})

test('a tunnel failure after an in-flight retry re-registers the revoked link id still cleans it up', async (t) => {
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  sourceManaged.connectError = new CollaborationError('tunnel failed after registering link', 'TUNNEL_FAILED')
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  const originalLinkId = sourceManaged.localLinkId(request.requesterSessionId, first.target.session_id, 'rc-target-node')
  assert.equal(typeof originalLinkId, 'string')

  let retryAttempts = 0
  sourceManaged.connect = async input => {
    retryAttempts += 1
    sourceManaged.connectCalls.push({ ...input, signal: undefined })
    // The explicit removal wins locally while the invite is in flight, then
    // the retry commits the remote's response using that same link id and
    // fails only when starting its tunnel.
    await sourceManaged.remove({ senderSessionId: input.senderSessionId, linkId: originalLinkId, signal: signal() })
    sourceManaged.links.set(originalLinkId, {
      sender: input.senderSessionId, host: input.host, target: input.targetSession,
      allowResume: input.allowResume, remoteNodeId: 'rc-target-node',
    })
    throw new CollaborationError('tunnel failed after re-registering the revoked link', 'TUNNEL_FAILED')
  }

  const retry = await source.service.create({ ...request, operationId: first.operation_id })
  assert.equal(retryAttempts, 1)
  assert.equal(retry.stages.link.status, 'rejected')
  assert.equal(retry.stages.link.code, 'LINK_REVOKED')
  assert.equal(retry.stages.prompt.status, 'rejected')
  assert.equal(retry.stages.prompt.code, 'LINK_REVOKED')
  assert.equal(sourceManaged.links.has(originalLinkId), false)
  assert.deepEqual(
    sourceManaged.removeCalls.map(call => call.linkId),
    [originalLinkId, originalLinkId],
    'the first removal is the user action and the second is control cleaning up the re-registered id',
  )
  assert.equal(sourceManaged.sendCalls.length, 0)
  assert.equal(sourceManaged.retryCalls.length, 0)
})

test('automatic replacement of a remembered link id is not mistaken for explicit revocation', async (t) => {
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  sourceManaged.connectError = new CollaborationError('tunnel failed after registering link', 'TUNNEL_FAILED')
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  const oldLinkId = sourceManaged.localLinkId(request.requesterSessionId, first.target.session_id, 'rc-target-node')
  assert.equal(first.stages.link.status, 'unknown')

  const originalConnect = sourceManaged.connect.bind(sourceManaged)
  let replacementLinkId
  let reconnect = true
  sourceManaged.connect = async (input) => {
    const result = await originalConnect(input)
    if (reconnect) {
      reconnect = false
      replacementLinkId = result.link_id
      // The real manager can replace the same-endpoint record with the
      // remote's new id without any local or remote explicit removal.
      sourceManaged.links.delete(oldLinkId)
    }
    return result
  }
  const retry = await source.service.create({ ...request, operationId: first.operation_id })
  assert.notEqual(replacementLinkId, oldLinkId)
  assert.equal(retry.stages.link.status, 'succeeded')
  assert.equal(retry.stages.link.link_id, replacementLinkId)
  assert.equal(retry.stages.prompt.status, 'accepted')
  assert.equal(sourceManaged.removeCalls.length, 0)
  assert.equal(sourceManaged.links.has(replacementLinkId), true)
  assert.equal(sourceManaged.sendCalls.length, 1)
})

test('a managed replacement already present before a create retry is adopted without another registration attempt', async (t) => {
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  sourceManaged.connectError = new CollaborationError('first tunnel failed', 'TUNNEL_FAILED')
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  const oldLinkId = sourceManaged.localLinkId(request.requesterSessionId, first.target.session_id, 'rc-target-node')
  assert.equal(typeof oldLinkId, 'string')
  assert.equal(first.stages.link.status, 'unknown')

  // Another managed reconnect completed the remote-side replacement before the
  // control operation retried. The old id is gone, but it was never explicitly
  // removed and the manager now has a live link for the same endpoints.
  const replacementLinkId = 'lnk-managed-replacement'
  sourceManaged.links.delete(oldLinkId)
  sourceManaged.links.set(replacementLinkId, {
    sender: request.requesterSessionId, host: 'peer-host', target: first.target.session_id,
    allowResume: true, remoteNodeId: 'rc-target-node',
  })
  sourceManaged.connect = async input => {
    sourceManaged.connectCalls.push({ ...input, signal: undefined })
    return {
      link_id: replacementLinkId, local_node_id: sourceManaged.nodeId,
      local_session_id: input.senderSessionId, remote_node_id: 'rc-target-node',
      remote_session_id: input.targetSession, allow_resume: input.allowResume, ready: true,
    }
  }

  const retry = await source.service.create({ ...request, operationId: first.operation_id })
  assert.equal(sourceManaged.connectCalls.length, 2)
  assert.equal(retry.stages.link.status, 'succeeded')
  assert.equal(retry.stages.link.link_id, replacementLinkId)
  assert.equal(retry.stages.prompt.status, 'accepted')
  assert.equal(sourceManaged.removeCalls.length, 0)
  assert.equal(sourceManaged.links.has(replacementLinkId), true)
  assert.equal(sourceManaged.links.has(oldLinkId), false)
  assert.equal(sourceManaged.sendCalls.length, 1)
})

test('automatic replacement followed by a tunnel failure stays unknown and retains the new link', async (t) => {
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  sourceManaged.connectError = new CollaborationError('first tunnel failed', 'TUNNEL_FAILED')
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  const oldLinkId = sourceManaged.localLinkId(request.requesterSessionId, first.target.session_id, 'rc-target-node')

  const originalConnect = sourceManaged.connect.bind(sourceManaged)
  sourceManaged.connectError = new CollaborationError('new tunnel failed after automatic replacement', 'TUNNEL_FAILED')
  let replacementLinkId
  const existingLinkIds = new Set(sourceManaged.links.keys())
  sourceManaged.connect = async (input) => {
    try {
      return await originalConnect(input)
    } catch (error) {
      replacementLinkId = [...sourceManaged.links.keys()].find(id => !existingLinkIds.has(id))
      sourceManaged.links.delete(oldLinkId)
      throw error
    }
  }
  const retry = await source.service.create({ ...request, operationId: first.operation_id })
  assert.notEqual(replacementLinkId, oldLinkId)
  assert.equal(retry.stages.link.status, 'unknown')
  assert.equal(retry.stages.link.code, 'TUNNEL_FAILED')
  assert.equal(retry.stages.prompt.status, 'not_run')
  assert.equal(sourceManaged.removeCalls.length, 0)
  assert.equal(sourceManaged.links.has(replacementLinkId), true)
  assert.equal(sourceManaged.sendCalls.length, 0)
  const stored = JSON.parse(await readFile(join(source.stateDir, 'control.json'), 'utf8'))
  assert.equal(stored.operations[first.operation_id].linkId, replacementLinkId)
})

test('restart reconciliation fills an automatic replacement when control persistence failed mid-connect', async (t) => {
  const dir = await tempDir(t)
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { stateDir: dir, managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  sourceManaged.connectError = new CollaborationError('first tunnel failed', 'TUNNEL_FAILED')
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  const oldLinkId = sourceManaged.localLinkId(request.requesterSessionId, first.target.session_id, 'rc-target-node')
  assert.equal(typeof oldLinkId, 'string')

  const originalConnect = sourceManaged.connect.bind(sourceManaged)
  let replacementLinkId
  sourceManaged.connect = async (input) => {
    const result = await originalConnect(input)
    replacementLinkId = result.link_id
    sourceManaged.links.delete(oldLinkId)
    return result
  }
  const repository = source.service.repository
  const originalUpdate = repository.update.bind(repository)
  let failedControlWrites = 0
  repository.update = async (mutate) => {
    const probe = repository.snapshot()
    mutate(probe)
    const linkStage = probe.operations[first.operation_id]?.link
    if (linkStage?.status === 'succeeded' || linkStage?.code === 'LINK_UNAVAILABLE') {
      failedControlWrites += 1
      throw new Error('simulated control storage interruption after manager replacement')
    }
    return originalUpdate(mutate)
  }
  await assert.rejects(
    () => source.service.create({ ...request, operationId: first.operation_id }),
    /simulated control storage interruption/,
  )
  assert.equal(failedControlWrites, 2)
  assert.notEqual(replacementLinkId, oldLinkId)
  await source.service.stop()
  const interrupted = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.equal(interrupted.operations[first.operation_id].link.status, 'pending')
  assert.equal(interrupted.operations[first.operation_id].linkId, oldLinkId)
  assert.deepEqual(interrupted.revokedLinks, {})
  assert.equal(sourceManaged.links.has(replacementLinkId), true)

  const restartedManaged = new FakeManaged('rc-source-node')
  restartedManaged.links.set(replacementLinkId, {
    sender: request.requesterSessionId, host: 'peer-host', target: first.target.session_id, allowResume: true,
    remoteNodeId: 'rc-target-node',
  })
  restartedManaged.connect = async (input) => {
    const existing = restartedManaged.localLinkId(input.senderSessionId, input.targetSession, 'rc-target-node')
    if (existing === undefined) throw new Error('the test expects the replacement link to be reused')
    restartedManaged.connectCalls.push({ ...input, signal: undefined })
    return {
      link_id: existing, local_node_id: restartedManaged.nodeId, local_session_id: input.senderSessionId,
      remote_node_id: 'rc-target-node', remote_session_id: input.targetSession,
      allow_resume: input.allowResume, ready: true,
    }
  }
  const restarted = new SessionControlService({
    ctx: {}, stateDir: dir, managed: restartedManaged, adapter: new FakeAdapter(), maxPromptBytes: 1024,
    retentionDays: 30, relayControl,
  })
  await restarted.start()
  t.after(() => restarted.stop())
  const reconciled = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.equal(reconciled.operations[first.operation_id].linkId, replacementLinkId)
  const retry = await restarted.create({ ...request, operationId: first.operation_id })
  assert.equal(retry.stages.link.status, 'succeeded')
  assert.equal(retry.stages.link.link_id, replacementLinkId)
  assert.equal(retry.stages.prompt.status, 'accepted')
  assert.equal(restartedManaged.removeCalls.length, 0)
  assert.equal(restartedManaged.links.has(replacementLinkId), true)
  assert.equal(restartedManaged.sendCalls.length, 1)
})

test('explicit removal of an in-flight replacement remains authoritative after restart', async (t) => {
  const dir = await tempDir(t)
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { stateDir: dir, managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  sourceManaged.connectError = new CollaborationError('first tunnel failed', 'TUNNEL_FAILED')
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  const oldLinkId = sourceManaged.localLinkId(request.requesterSessionId, first.target.session_id, 'rc-target-node')
  assert.equal(typeof oldLinkId, 'string')
  assert.equal(first.stages.link.status, 'unknown')

  const originalConnect = sourceManaged.connect.bind(sourceManaged)
  let replacementLinkId
  sourceManaged.connect = async (input) => {
    const result = await originalConnect(input)
    replacementLinkId = result.link_id
    sourceManaged.links.delete(oldLinkId)
    return result
  }
  const repository = source.service.repository
  const originalUpdate = repository.update.bind(repository)
  repository.update = async (mutate) => {
    const probe = repository.snapshot()
    mutate(probe)
    const linkStage = probe.operations[first.operation_id]?.link
    if (linkStage?.status === 'succeeded' || linkStage?.code === 'LINK_UNAVAILABLE') {
      throw new Error('simulated control storage interruption after replacement')
    }
    return originalUpdate(mutate)
  }
  await assert.rejects(
    () => source.service.create({ ...request, operationId: first.operation_id }),
    /simulated control storage interruption/,
  )
  assert.notEqual(replacementLinkId, oldLinkId)
  const interrupted = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.equal(interrupted.operations[first.operation_id].link.status, 'pending')
  assert.equal(interrupted.operations[first.operation_id].linkId, oldLinkId)

  // Storage recovers before the user explicitly removes the replacement that
  // only existed in this activation's observation map.
  repository.update = originalUpdate
  await sourceManaged.remove({
    senderSessionId: request.requesterSessionId, linkId: replacementLinkId, signal: signal(),
  })
  const recorded = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.equal(recorded.operations[first.operation_id].linkId, replacementLinkId)
  assert.equal(recorded.revokedLinks[replacementLinkId].localSessionId, request.requesterSessionId)
  await source.service.stop()

  const manualLinkId = 'lnk-manual-after-revoked-replacement'
  const restartedManaged = new FakeManaged('rc-source-node')
  restartedManaged.links.set(manualLinkId, {
    sender: request.requesterSessionId, host: 'peer-host', target: first.target.session_id, allowResume: true,
    remoteNodeId: 'rc-target-node',
  })
  const restarted = new SessionControlService({
    ctx: {}, stateDir: dir, managed: restartedManaged, adapter: new FakeAdapter(), maxPromptBytes: 1024,
    retentionDays: 30, relayControl,
  })
  await restarted.start()
  t.after(() => restarted.stop())
  const reconciled = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.equal(reconciled.operations[first.operation_id].linkId, replacementLinkId)
  const retry = await restarted.create({ ...request, operationId: first.operation_id })
  assert.equal(retry.stages.create.status, 'succeeded')
  assert.equal(retry.stages.link.status, 'rejected')
  assert.equal(retry.stages.link.code, 'LINK_REVOKED')
  assert.equal(retry.stages.prompt.status, 'rejected')
  assert.equal(retry.stages.prompt.code, 'LINK_REVOKED')
  assert.equal(restartedManaged.connectCalls.length, 0)
  assert.equal(restartedManaged.sendCalls.length, 0)
  assert.equal(restartedManaged.retryCalls.length, 0)
  assert.equal(restartedManaged.links.has(manualLinkId), true)
})

test('a confirmed automatic link replacement carries an untouched prompt after restart', async (t) => {
  const dir = await tempDir(t)
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { stateDir: dir, managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  const request = baseCreate({ host: 'peer-host' })
  const repository = source.service.repository
  const originalUpdate = repository.update.bind(repository)
  repository.update = async (mutate) => {
    const probe = repository.snapshot()
    mutate(probe)
    const prompt = Object.values(probe.operations)[0]?.prompt
    if (prompt?.status === 'pending'
      || (prompt?.status === 'unknown' && prompt.code === 'OUTCOME_UNKNOWN')) {
      throw new Error('simulated control interruption before prompt persistence')
    }
    return originalUpdate(mutate)
  }
  await assert.rejects(
    () => source.service.create(request),
    /simulated control interruption before prompt persistence/,
  )
  const interrupted = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  const [operationId, persisted] = Object.entries(interrupted.operations)[0]
  assert.equal(persisted.link.status, 'succeeded')
  assert.equal(persisted.prompt.status, 'not_run')
  assert.equal(sourceManaged.sendCalls.length, 0)
  await source.service.stop()

  const replacementLinkId = 'lnk-managed-confirmed-replacement'
  const restartedManaged = new FakeManaged('rc-source-node')
  restartedManaged.links.set(replacementLinkId, {
    sender: request.requesterSessionId, host: 'peer-host', target: persisted.target.sessionId, allowResume: true,
    remoteNodeId: 'rc-target-node',
  })
  const restarted = new SessionControlService({
    ctx: {}, stateDir: dir, managed: restartedManaged, adapter: new FakeAdapter(), maxPromptBytes: 1024,
    retentionDays: 30, relayControl,
  })
  await restarted.start()
  t.after(() => restarted.stop())
  const retry = await restarted.create({ ...request, operationId })
  assert.equal(retry.stages.create.status, 'succeeded')
  assert.equal(retry.stages.link.status, 'succeeded')
  assert.equal(retry.stages.link.link_id, replacementLinkId)
  assert.equal(retry.stages.prompt.status, 'accepted')
  assert.equal(restartedManaged.connectCalls.length, 0)
  assert.equal(restartedManaged.sendCalls.length, 1)
  assert.equal(restartedManaged.sendCalls[0].linkId, replacementLinkId)
  assert.equal(restartedManaged.retryCalls.length, 0)
  assert.equal(restartedManaged.removeCalls.length, 0)
  const stored = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.equal(stored.operations[operationId].linkId, replacementLinkId)
  assert.equal(stored.operations[operationId].link.link_id, replacementLinkId)
})

test('an automatic replacement never resends an uncertain prompt over a different link id', async (t) => {
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  sourceManaged.sendStatus = 'unknown'
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  const oldLinkId = first.stages.link.link_id
  assert.equal(first.stages.prompt.status, 'unknown')
  assert.equal(typeof first.stages.prompt.message_id, 'string')
  assert.equal(sourceManaged.sendCalls.length, 1)

  // Another managed reconnect replaces the same-endpoint link without any
  // explicit revocation evidence and without this control domain observing it.
  const replacementLinkId = 'lnk-managed-after-uncertain-prompt'
  sourceManaged.links.delete(oldLinkId)
  sourceManaged.links.set(replacementLinkId, {
    sender: request.requesterSessionId, host: 'peer-host', target: first.target.session_id, allowResume: true,
    remoteNodeId: 'rc-target-node',
  })
  const retry = await source.service.create({ ...request, operationId: first.operation_id })
  assert.equal(retry.stages.link.status, 'succeeded')
  assert.equal(retry.stages.link.link_id, oldLinkId)
  assert.equal(retry.stages.prompt.status, 'unknown')
  assert.equal(retry.stages.prompt.code, 'LINK_REPLACED')
  assert.equal(retry.stages.prompt.message_id, first.stages.prompt.message_id)
  assert.equal(sourceManaged.sendCalls.length, 1)
  assert.equal(sourceManaged.retryCalls.length, 0)
  assert.equal(sourceManaged.removeCalls.length, 0)
  const again = await source.service.create({ ...request, operationId: first.operation_id })
  assert.equal(again.stages.prompt.status, 'unknown')
  assert.equal(again.stages.prompt.code, 'LINK_REPLACED')
  assert.equal(again.stages.prompt.message_id, first.stages.prompt.message_id)
  assert.equal(sourceManaged.sendCalls.length, 1)
  assert.equal(sourceManaged.retryCalls.length, 0)
})

test('restart recovery never adopts a later manual link over a previously recorded link id', async (t) => {
  const dir = await tempDir(t)
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { stateDir: dir, managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  sourceManaged.connectError = new CollaborationError('tunnel failed after registering link', 'TUNNEL_FAILED')
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  const originalLinkId = first.stages.link.link_id ?? sourceManaged.localLinkId(
    request.requesterSessionId, first.target.session_id, 'rc-target-node',
  )
  assert.equal(typeof originalLinkId, 'string')
  assert.equal(originalLinkId.startsWith('lnk-test-'), true)
  const removed = await sourceManaged.remove({
    senderSessionId: request.requesterSessionId, linkId: originalLinkId, signal: signal(),
  })
  assert.equal(removed.local_removed, true)
  const recordedBeforeStop = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.equal(recordedBeforeStop.revokedLinks[originalLinkId].localSessionId, request.requesterSessionId)
  await source.service.stop()

  const manualLinkId = 'lnk-manual-new'
  const restartedManaged = new FakeManaged('rc-source-node')
  restartedManaged.links.set(manualLinkId, {
    sender: request.requesterSessionId, host: 'peer-host', target: first.target.session_id, allowResume: true,
    remoteNodeId: 'rc-target-node',
  })
  const restarted = new SessionControlService({
    ctx: {}, stateDir: dir, managed: restartedManaged, adapter: new FakeAdapter(), maxPromptBytes: 1024,
    retentionDays: 30, relayControl,
  })
  await restarted.start()
  t.after(() => restarted.stop())
  const reconciled = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.equal(reconciled.operations[first.operation_id].linkId, originalLinkId)
  assert.notEqual(reconciled.operations[first.operation_id].linkId, manualLinkId)

  const retry = await restarted.create({ ...request, operationId: first.operation_id })
  assert.equal(retry.stages.link.status, 'rejected')
  assert.equal(retry.stages.link.code, 'LINK_REVOKED')
  assert.equal(retry.stages.prompt.status, 'rejected')
  assert.equal(retry.stages.prompt.code, 'LINK_REVOKED')
  assert.equal(restartedManaged.connectCalls.length, 0)
  assert.equal(restartedManaged.sendCalls.length, 0)
  assert.equal(restartedManaged.links.has(manualLinkId), true, 'an unrelated later manual link must remain intact')
})

test('an explicit removal recorded during a retry survives interruption and blocks recovery through a later link', async (t) => {
  const dir = await tempDir(t)
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { stateDir: dir, managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  sourceManaged.connectError = new CollaborationError('tunnel failed after registering link', 'TUNNEL_FAILED')
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  const originalLinkId = sourceManaged.localLinkId(request.requesterSessionId, first.target.session_id, 'rc-target-node')
  assert.equal(typeof originalLinkId, 'string')

  const repository = source.service.repository
  const originalUpdate = repository.update.bind(repository)
  let interruptOperationWrites = false
  repository.update = async (mutate) => {
    if (interruptOperationWrites) throw new Error('simulated process interruption before control settles')
    return originalUpdate(mutate)
  }
  sourceManaged.connect = async (input) => {
    // The local user revokes the remembered link while connect is starting.
    // Its observer persists the evidence before remove returns.
    await sourceManaged.remove({
      senderSessionId: input.senderSessionId, linkId: originalLinkId, signal: new AbortController().signal,
    })
    interruptOperationWrites = true
    throw new Error('simulated process interruption before control settles')
  }
  await assert.rejects(
    () => source.service.create({ ...request, operationId: first.operation_id }),
    /simulated process interruption/,
  )
  await source.service.stop()
  const interrupted = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.equal(interrupted.operations[first.operation_id].linkId, originalLinkId)
  assert.equal(interrupted.revokedLinks[originalLinkId].localSessionId, request.requesterSessionId)
  assert.equal(sourceManaged.links.size, 0)

  const manualLinkId = 'lnk-manual-after-interruption'
  const restartedManaged = new FakeManaged('rc-source-node')
  restartedManaged.links.set(manualLinkId, {
    sender: request.requesterSessionId, host: 'peer-host', target: first.target.session_id, allowResume: true,
    remoteNodeId: 'rc-target-node',
  })
  const restarted = new SessionControlService({
    ctx: {}, stateDir: dir, managed: restartedManaged, adapter: new FakeAdapter(), maxPromptBytes: 1024,
    retentionDays: 30, relayControl,
  })
  await restarted.start()
  t.after(() => restarted.stop())
  const reconciled = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.equal(reconciled.operations[first.operation_id].linkId, originalLinkId)
  assert.equal(reconciled.revokedLinks[originalLinkId].localSessionId, request.requesterSessionId)
  const retry = await restarted.create({ ...request, operationId: first.operation_id })
  assert.equal(retry.stages.link.status, 'rejected')
  assert.equal(retry.stages.link.code, 'LINK_REVOKED')
  assert.equal(retry.stages.prompt.status, 'rejected')
  assert.equal(retry.stages.prompt.code, 'LINK_REVOKED')
  assert.equal(restartedManaged.connectCalls.length, 0)
  assert.equal(restartedManaged.sendCalls.length, 0)
  assert.equal(restartedManaged.links.has(manualLinkId), true)
})

test('an explicit removal after a control write interruption retains the observed link association across restart', async (t) => {
  const dir = await tempDir(t)
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, {
    stateDir: dir, managed: sourceManaged, adapter: new FakeAdapter(), relayControl,
  })
  const request = baseCreate({ host: 'peer-host' })
  const repository = source.service.repository
  const originalUpdate = repository.update.bind(repository)
  let controlWritesAvailable = false
  repository.update = async mutate => {
    if (!controlWritesAvailable) {
      const probe = repository.snapshot()
      mutate(probe)
      const operation = Object.values(probe.operations)[0]
      if (operation?.link.status === 'succeeded' || operation?.link.code === 'LINK_UNAVAILABLE') {
        throw new Error('simulated control write interruption after managed commit')
      }
    }
    return originalUpdate(mutate)
  }
  await assert.rejects(
    () => source.service.create(request),
    /simulated control write interruption after managed commit/,
  )
  const interrupted = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  const [operationId, persisted] = Object.entries(interrupted.operations)[0]
  assert.deepEqual(persisted.link, { status: 'pending' })
  assert.equal(persisted.linkId, undefined)
  const originalLinkId = sourceManaged.localLinkId(
    request.requesterSessionId, persisted.target.sessionId, 'rc-target-node',
  )
  assert.equal(typeof originalLinkId, 'string')
  assert.equal(sourceManaged.links.has(originalLinkId), true)

  // Storage is available again when the user explicitly removes the link.
  controlWritesAvailable = true
  await sourceManaged.remove({
    senderSessionId: request.requesterSessionId, linkId: originalLinkId, signal: signal(),
  })
  const recorded = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.equal(recorded.operations[operationId].linkId, originalLinkId)
  assert.equal(recorded.revokedLinks[originalLinkId].localSessionId, request.requesterSessionId)
  await source.service.stop()

  const manualLinkId = 'lnk-manual-after-interrupted-success'
  const restartedManaged = new FakeManaged('rc-source-node')
  restartedManaged.links.set(manualLinkId, {
    sender: request.requesterSessionId, host: 'peer-host', target: persisted.target.sessionId,
    allowResume: true, remoteNodeId: 'rc-target-node',
  })
  const restarted = new SessionControlService({
    ctx: {}, stateDir: dir, managed: restartedManaged, adapter: new FakeAdapter(), maxPromptBytes: 1024,
    retentionDays: 30, relayControl,
  })
  await restarted.start()
  t.after(() => restarted.stop())
  const retry = await restarted.create({ ...request, operationId })
  assert.equal(retry.stages.create.status, 'succeeded')
  assert.equal(retry.stages.link.status, 'rejected')
  assert.equal(retry.stages.link.code, 'LINK_REVOKED')
  assert.equal(retry.stages.prompt.status, 'rejected')
  assert.equal(retry.stages.prompt.code, 'LINK_REVOKED')
  assert.equal(restartedManaged.connectCalls.length, 0)
  assert.equal(restartedManaged.sendCalls.length, 0)
  assert.equal(restartedManaged.links.has(manualLinkId), true)
})

test('explicit removal of an interrupted confirmed replacement blocks a later manual link', async (t) => {
  const dir = await tempDir(t)
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, {
    stateDir: dir, managed: sourceManaged, adapter: new FakeAdapter(), relayControl,
  })
  const request = baseCreate({ host: 'peer-host' })
  const repository = source.service.repository
  const originalUpdate = repository.update.bind(repository)
  repository.update = async mutate => {
    const probe = repository.snapshot()
    mutate(probe)
    if (Object.values(probe.operations).some(operation => operation.prompt.status === 'pending')) {
      throw new Error('simulated prompt pending write failure')
    }
    return originalUpdate(mutate)
  }
  await assert.rejects(() => source.service.create(request), /simulated prompt pending write failure/)
  const interrupted = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  const [operationId, persisted] = Object.entries(interrupted.operations)[0]
  assert.deepEqual(persisted.link, { status: 'succeeded', link_id: persisted.linkId })
  assert.deepEqual(persisted.prompt, { status: 'not_run' })
  assert.equal(sourceManaged.sendCalls.length, 0)
  const originalLinkId = persisted.linkId
  const replacementLinkId = 'lnk-confirmed-replacement'
  sourceManaged.links.delete(originalLinkId)
  sourceManaged.links.set(replacementLinkId, {
    sender: request.requesterSessionId, host: 'peer-host', target: persisted.target.sessionId,
    allowResume: true, remoteNodeId: 'rc-target-node',
  })
  repository.update = async mutate => {
    const probe = repository.snapshot()
    mutate(probe)
    if (probe.operations[operationId].linkId === replacementLinkId) {
      throw new Error('simulated confirmed-replacement association write failure')
    }
    return originalUpdate(mutate)
  }
  await assert.rejects(
    () => source.service.create({ ...request, operationId }),
    /simulated confirmed-replacement association write failure/,
  )
  repository.update = originalUpdate
  const stillRecorded = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.equal(stillRecorded.operations[operationId].linkId, originalLinkId)
  assert.equal(stillRecorded.revokedLinks[replacementLinkId], undefined)
  assert.equal(sourceManaged.sendCalls.length, 0)

  // The association write failed before the user explicitly removed the
  // replacement. Revocation must now persist the newest automatic link so a
  // different manual link for the same endpoints cannot be adopted as it.
  await sourceManaged.remove({
    senderSessionId: request.requesterSessionId, linkId: replacementLinkId, signal: signal(),
  })
  const revoked = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.doesNotThrow(() => validateControlState(revoked))
  assert.equal(revoked.operations[operationId].linkId, replacementLinkId)
  assert.deepEqual(revoked.operations[operationId].link, { status: 'succeeded', link_id: replacementLinkId })
  assert.equal(revoked.revokedLinks[replacementLinkId].localSessionId, request.requesterSessionId)
  const manualLinkId = 'lnk-manual-after-revoked-confirmed-replacement'
  sourceManaged.links.set(manualLinkId, {
    sender: request.requesterSessionId, host: 'peer-host', target: persisted.target.sessionId,
    allowResume: true, remoteNodeId: 'rc-target-node',
  })
  const retry = await source.service.create({ ...request, operationId })
  assert.equal(retry.stages.create.status, 'succeeded')
  assert.equal(retry.stages.link.status, 'succeeded')
  assert.equal(retry.stages.link.link_id, replacementLinkId)
  assert.equal(retry.stages.prompt.status, 'rejected')
  assert.equal(retry.stages.prompt.code, 'LINK_REVOKED')
  assert.equal(sourceManaged.connectCalls.length, 1)
  assert.equal(sourceManaged.sendCalls.length, 0)
  assert.equal(sourceManaged.retryCalls.length, 0)
  assert.equal(sourceManaged.links.has(manualLinkId), true)
})

test('manager-reported replacement lineage attributes a removal before control observed it', async (t) => {
  const dir = await tempDir(t)
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, {
    stateDir: dir, managed: sourceManaged, adapter: new FakeAdapter(), relayControl,
  })
  const request = baseCreate({ host: 'peer-host' })
  const repository = source.service.repository
  const originalUpdate = repository.update.bind(repository)
  repository.update = async mutate => {
    const probe = repository.snapshot()
    mutate(probe)
    if (Object.values(probe.operations).some(operation => operation.prompt.status === 'pending')) {
      throw new Error('simulated prompt pending write failure')
    }
    return originalUpdate(mutate)
  }
  await assert.rejects(() => source.service.create(request), /simulated prompt pending write failure/)
  repository.update = originalUpdate
  const interrupted = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  const [operationId, persisted] = Object.entries(interrupted.operations)[0]
  assert.deepEqual(persisted.link, { status: 'succeeded', link_id: persisted.linkId })
  assert.deepEqual(persisted.prompt, { status: 'not_run' })
  const originalLinkId = persisted.linkId
  const replacementLinkId = 'lnk-lineage-confirmed-replacement'
  sourceManaged.links.delete(originalLinkId)
  sourceManaged.links.set(replacementLinkId, {
    sender: request.requesterSessionId, host: 'peer-host', target: persisted.target.sessionId,
    allowResume: true, remoteNodeId: 'rc-target-node',
  })
  sourceManaged.replacementAncestors.set(replacementLinkId, [originalLinkId])
  // No control retry or restart reconciliation has observed this automatic
  // replacement yet; the explicit removal's lineage supplies the association.
  await sourceManaged.remove({
    senderSessionId: request.requesterSessionId, linkId: replacementLinkId, signal: signal(),
  })
  const revoked = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.equal(revoked.operations[operationId].linkId, replacementLinkId)
  assert.deepEqual(revoked.operations[operationId].link, { status: 'succeeded', link_id: replacementLinkId })
  assert.equal(revoked.revokedLinks[replacementLinkId].localSessionId, request.requesterSessionId)
  const manualLinkId = 'lnk-manual-after-lineage-revocation'
  sourceManaged.links.set(manualLinkId, {
    sender: request.requesterSessionId, host: 'peer-host', target: persisted.target.sessionId,
    allowResume: true, remoteNodeId: 'rc-target-node',
  })
  const retry = await source.service.create({ ...request, operationId })
  assert.equal(retry.stages.link.status, 'succeeded')
  assert.equal(retry.stages.link.link_id, replacementLinkId)
  assert.equal(retry.stages.prompt.status, 'rejected')
  assert.equal(retry.stages.prompt.code, 'LINK_REVOKED')
  assert.equal(sourceManaged.sendCalls.length, 0)
  assert.equal(sourceManaged.links.has(manualLinkId), true)
})

test('restart reconciliation remembers a confirmed replacement before its explicit removal', async (t) => {
  const dir = await tempDir(t)
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const firstManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const first = await serviceFor(t, {
    stateDir: dir, managed: firstManaged, adapter: new FakeAdapter(), relayControl,
  })
  const request = baseCreate({ host: 'peer-host' })
  const repository = first.service.repository
  const originalUpdate = repository.update.bind(repository)
  repository.update = async mutate => {
    const probe = repository.snapshot()
    mutate(probe)
    if (Object.values(probe.operations).some(operation => operation.prompt.status === 'pending')) {
      throw new Error('simulated prompt pending write failure')
    }
    return originalUpdate(mutate)
  }
  await assert.rejects(() => first.service.create(request), /simulated prompt pending write failure/)
  repository.update = originalUpdate
  const interrupted = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  const [operationId, persisted] = Object.entries(interrupted.operations)[0]
  assert.deepEqual(persisted.link, { status: 'succeeded', link_id: persisted.linkId })
  assert.deepEqual(persisted.prompt, { status: 'not_run' })
  const originalLinkId = persisted.linkId
  await first.service.stop()

  const replacementLinkId = 'lnk-replacement-before-removal-restart'
  const restartedManaged = new FakeManaged('rc-source-node')
  restartedManaged.links.set(replacementLinkId, {
    sender: request.requesterSessionId, host: 'peer-host', target: persisted.target.sessionId,
    allowResume: true, remoteNodeId: 'rc-target-node',
  })
  const restarted = new SessionControlService({
    ctx: {}, stateDir: dir, managed: restartedManaged, adapter: new FakeAdapter(), maxPromptBytes: 1024,
    retentionDays: 30, relayControl,
  })
  await restarted.start()
  t.after(() => restarted.stop())
  const reconciled = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.deepEqual(reconciled.operations[operationId].link, { status: 'succeeded', link_id: originalLinkId })
  assert.deepEqual(reconciled.operations[operationId].prompt, { status: 'not_run' })
  assert.equal(reconciled.revokedLinks[replacementLinkId], undefined)

  await restartedManaged.remove({
    senderSessionId: request.requesterSessionId, linkId: replacementLinkId, signal: signal(),
  })
  const revoked = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.equal(revoked.operations[operationId].linkId, replacementLinkId)
  assert.deepEqual(revoked.operations[operationId].link, { status: 'succeeded', link_id: replacementLinkId })
  assert.equal(revoked.revokedLinks[replacementLinkId].localSessionId, request.requesterSessionId)
  const manualLinkId = 'lnk-manual-after-restarted-replacement-revocation'
  restartedManaged.links.set(manualLinkId, {
    sender: request.requesterSessionId, host: 'peer-host', target: persisted.target.sessionId,
    allowResume: true, remoteNodeId: 'rc-target-node',
  })
  const retry = await restarted.create({ ...request, operationId })
  assert.equal(retry.stages.link.status, 'succeeded')
  assert.equal(retry.stages.link.link_id, replacementLinkId)
  assert.equal(retry.stages.prompt.status, 'rejected')
  assert.equal(retry.stages.prompt.code, 'LINK_REVOKED')
  assert.equal(restartedManaged.sendCalls.length, 0)
  assert.equal(restartedManaged.connectCalls.length, 0)
  assert.equal(restartedManaged.links.has(manualLinkId), true)
})

test('in-memory revocation evidence still blocks a manual link when observer persistence fails', async (t) => {
  const dir = await tempDir(t)
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, {
    stateDir: dir, managed: sourceManaged, adapter: new FakeAdapter(), relayControl,
  })
  const request = baseCreate({ host: 'peer-host' })
  const repository = source.service.repository
  const originalUpdate = repository.update.bind(repository)
  repository.update = async mutate => {
    const probe = repository.snapshot()
    mutate(probe)
    if (Object.values(probe.operations).some(operation => operation.prompt.status === 'pending')) {
      throw new Error('simulated prompt pending write failure')
    }
    return originalUpdate(mutate)
  }
  await assert.rejects(() => source.service.create(request), /simulated prompt pending write failure/)
  const interrupted = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  const [operationId, persisted] = Object.entries(interrupted.operations)[0]
  const originalLinkId = persisted.linkId
  const replacementLinkId = 'lnk-memory-only-replacement'
  sourceManaged.links.delete(originalLinkId)
  sourceManaged.links.set(replacementLinkId, {
    sender: request.requesterSessionId, host: 'peer-host', target: persisted.target.sessionId,
    allowResume: true, remoteNodeId: 'rc-target-node',
  })
  repository.update = async mutate => {
    const probe = repository.snapshot()
    mutate(probe)
    if (probe.operations[operationId].linkId === replacementLinkId) {
      throw new Error('simulated confirmed-replacement association write failure')
    }
    return originalUpdate(mutate)
  }
  await assert.rejects(
    () => source.service.create({ ...request, operationId }),
    /simulated confirmed-replacement association write failure/,
  )
  repository.update = async mutate => {
    const probe = repository.snapshot()
    mutate(probe)
    if (probe.revokedLinks[replacementLinkId] !== undefined) {
      throw new Error('simulated revocation ledger write failure')
    }
    return originalUpdate(mutate)
  }
  await sourceManaged.remove({
    senderSessionId: request.requesterSessionId, linkId: replacementLinkId, signal: signal(),
  })
  repository.update = originalUpdate
  const afterRemoval = JSON.parse(await readFile(join(dir, 'control.json'), 'utf8'))
  assert.equal(afterRemoval.operations[operationId].linkId, originalLinkId)
  assert.equal(afterRemoval.revokedLinks[replacementLinkId], undefined)
  assert.equal(sourceManaged.retiredLinks.has(replacementLinkId), true)
  const manualLinkId = 'lnk-manual-after-memory-only-revocation'
  sourceManaged.links.set(manualLinkId, {
    sender: request.requesterSessionId, host: 'peer-host', target: persisted.target.sessionId,
    allowResume: true, remoteNodeId: 'rc-target-node',
  })
  const retry = await source.service.create({ ...request, operationId })
  assert.equal(retry.stages.link.status, 'succeeded')
  assert.equal(retry.stages.link.link_id, replacementLinkId)
  assert.equal(retry.stages.prompt.status, 'rejected')
  assert.equal(retry.stages.prompt.code, 'LINK_REVOKED')
  assert.equal(sourceManaged.sendCalls.length, 0)
  assert.equal(sourceManaged.links.has(manualLinkId), true)
  assert.equal(JSON.parse(await readFile(join(dir, 'control.json'), 'utf8')).revokedLinks[replacementLinkId], undefined)
})

test('failed creates without a requested title keep title not_requested in both paths', async (t) => {
  const localAdapter = new FakeAdapter({ createMode: 'reject' })
  const local = await serviceFor(t, { adapter: localAdapter })
  const localReport = await local.service.create({
    requesterSessionId: 'caller-session', hasRequestFields: true, signal: signal(),
  })
  assert.equal(localReport.stages.create.status, 'rejected')
  assert.equal(localReport.stages.create.code, 'CREATE_PRESET_UNAVAILABLE')
  assert.deepEqual(localReport.stages.title, { status: 'not_requested' })
  assert.deepEqual(localReport.stages.prompt, { status: 'not_requested' })

  const remote = await serviceFor(t, {
    relayControl: async () => ({ ok: false, error: { code: 'SSH_UNAVAILABLE', message: 'peer unreachable' } }),
  })
  const remoteReport = await remote.service.create({
    requesterSessionId: 'caller-session', hasRequestFields: true, host: 'peer-host', signal: signal(),
  })
  assert.equal(remoteReport.stages.create.status, 'not_run')
  assert.equal(remoteReport.stages.create.code, 'SSH_UNAVAILABLE')
  assert.deepEqual(remoteReport.stages.title, { status: 'not_requested' })
  assert.deepEqual(remoteReport.stages.prompt, { status: 'not_requested' })
  const stored = JSON.parse(await readFile(join(remote.stateDir, 'control.json'), 'utf8'))
  assert.doesNotThrow(() => validateControlState(stored))
})

test('persisted control state rejects records whose stages contradict their lifecycle', async (t) => {
  const { service, stateDir } = await serviceFor(t)
  const report = await service.create(baseCreate())
  const raw = JSON.parse(await readFile(join(stateDir, 'control.json'), 'utf8'))
  assert.doesNotThrow(() => validateControlState(structuredClone(raw)))
  const operationId = report.operation_id
  const creationKey = Object.keys(raw.creations)[0]
  const invalid = [
    ['confirmed create without target', state => { delete state.operations[operationId].target }],
    ['accepted prompt without native receipt', state => { delete state.operations[operationId].prompt.message_id }],
    ['non-digest request fingerprint', state => { state.operations[operationId].fingerprint = 'xx' }],
    ['unparseable update timestamp', state => { state.operations[operationId].updatedAt = 'not-a-date' }],
    ['unsupported create stage status', state => { state.operations[operationId].create = { status: 'not_applicable' } }],
    ['successful title without its accepted value', state => {
      state.operations[operationId].title = { status: 'succeeded' }
    }],
    ['successful source title is only whitespace', state => {
      state.operations[operationId].title = { status: 'succeeded', title: ' \t\n ', seq: 1 }
    }],
    ['successful target title is only whitespace', state => {
      state.creations[creationKey].titleState = 'succeeded'
      state.creations[creationKey].titleResult = { status: 'succeeded', title: ' \t\n ', seq: 1 }
    }],
    ['target claims title success without a result', state => {
      state.creations[creationKey].titleRequested = true
      state.creations[creationKey].titleState = 'succeeded'
      delete state.creations[creationKey].titleResult
    }],
    ['target claims success without its Session identity', state => {
      delete state.creations[creationKey].sessionId
    }],
    ['target title success without a sequence', state => {
      delete state.creations[creationKey].titleResult.seq
    }],
    ['target rejection without a code', state => {
      const record = state.creations[creationKey]
      record.createState = 'rejected'
      delete record.sessionId
      delete record.cwd
      delete record.agentPreset
      delete record.titleResult
      record.titleState = 'pending'
      delete record.createCode
    }],
    ['target fingerprint is not a digest', state => { state.creations[creationKey].fingerprint = 'not-a-hex' }],
  ]
  for (const [label, mutate] of invalid) {
    const candidate = structuredClone(raw)
    mutate(candidate)
    assert.throws(() => validateControlState(candidate), /invalid|inconsistent/, label)
  }
})

test('persisted control state enforces stage progress between creation, link, and prompt', async (t) => {
  const { service, stateDir } = await serviceFor(t, {
    relayControl: async (_host, request) => ({
      ok: true,
      result: {
        node_id: 'rc-target-node',
        session_id: request.request.plannedSessionId,
        cwd: '/target/work',
        agent_preset: 'default-preset',
        create: { status: 'succeeded' },
        title: { status: 'succeeded', title: 'Plan Alpha', seq: 1 },
      },
    }),
  })
  const report = await service.create(baseCreate({ host: 'peer-host' }))
  assert.equal(report.stages.prompt.status, 'accepted')
  const raw = JSON.parse(await readFile(join(stateDir, 'control.json'), 'utf8'))
  const operationId = report.operation_id
  assert.doesNotThrow(() => validateControlState(structuredClone(raw)))

  const beforeLinkConfirmation = structuredClone(raw)
  beforeLinkConfirmation.operations[operationId].link = { status: 'pending' }
  delete beforeLinkConfirmation.operations[operationId].linkId
  assert.throws(() => validateControlState(beforeLinkConfirmation), /prompt stage precedes link confirmation/)

  const titleBeforeCreate = structuredClone(raw)
  const uncreated = titleBeforeCreate.operations[operationId]
  uncreated.create = { status: 'pending' }
  delete uncreated.target
  uncreated.link = { status: 'not_run' }
  delete uncreated.linkId
  uncreated.prompt = { status: 'not_run' }
  delete uncreated.promptMessageId
  assert.throws(() => validateControlState(titleBeforeCreate), /title stage precedes/)

  const linkBeforeCreate = structuredClone(raw)
  const rejected = linkBeforeCreate.operations[operationId]
  rejected.titleRequested = false
  rejected.title = { status: 'not_requested' }
  rejected.promptRequested = false
  rejected.prompt = { status: 'not_requested' }
  delete rejected.promptMessageId
  rejected.link = { status: 'pending' }
  delete rejected.linkId
  rejected.create = { status: 'rejected', code: 'CREATE_REJECTED' }
  delete rejected.target
  assert.throws(() => validateControlState(linkBeforeCreate), /link stage precedes creation/)

  const confirmedAwaitingLink = structuredClone(raw)
  const waiting = confirmedAwaitingLink.operations[operationId]
  waiting.link = { status: 'not_run' }
  delete waiting.linkId
  waiting.prompt = { status: 'not_run' }
  delete waiting.promptMessageId
  assert.doesNotThrow(() => validateControlState(confirmedAwaitingLink))
})

test('in-memory explicit-removal evidence shares the durable rolling bound', async (t) => {
  const { service } = await serviceFor(t)
  let durable = service.repository.snapshot()
  service.repository = {
    async update(mutate) {
      mutate(durable)
    },
  }
  const total = MAX_REVOKED_LINKS + 3
  for (let index = 0; index < total; index += 1) {
    await service.recordLinkRevocation(`lnk-memory-${index}`, 'caller-session')
  }
  assert.equal(service.revokedLinks.size, MAX_REVOKED_LINKS)
  assert.equal(service.revokedLinks.has('lnk-memory-0'), false)
  assert.equal(service.revokedLinks.has('lnk-memory-2'), false)
  assert.equal(service.revokedLinks.has('lnk-memory-3'), true)
  assert.equal(service.revokedLinks.has(`lnk-memory-${total - 1}`), true)
  const durableKeys = Object.keys(durable.revokedLinks)
  assert.equal(durableKeys.length, MAX_REVOKED_LINKS)
  assert.equal(durableKeys[0], 'lnk-memory-3')
  assert.equal(durableKeys.at(-1), `lnk-memory-${total - 1}`)
})

test('prompt acknowledgement codes allowed by the message protocol but too long for control state are normalized before persistence', async (t) => {
  const scenarios = [
    {
      label: 'first unknown acknowledgement',
      prepare(managed) {
        managed.sendStatus = 'unknown'
        managed.sendErrorCode = 'E'.repeat(128)
      },
      expectedStatus: 'unknown',
      expectedCode: 'PROMPT_OUTCOME_UNKNOWN',
      expectedText: 'delivery outcome is unknown',
    },
    {
      label: 'first rejected acknowledgement',
      prepare(managed) {
        managed.sendStatus = 'rejected'
        managed.sendErrorCode = 'R'.repeat(65)
      },
      expectedStatus: 'rejected',
      expectedCode: 'PROMPT_REJECTED',
      expectedText: 'target rejected',
    },
  ]
  for (const scenario of scenarios) {
    const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
    const sourceManaged = new FakeManaged('rc-source-node')
    const relayControl = async (_host, request) => {
      try { return { ok: true, result: await target.service.handleControlRequest(request) } }
      catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
    }
    const source = await serviceFor(t, { managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
    scenario.prepare(sourceManaged)
    const report = await source.service.create(baseCreate({ host: 'peer-host' }))
    assert.equal(report.stages.create.status, 'succeeded', scenario.label)
    assert.equal(report.stages.link.status, 'succeeded', scenario.label)
    assert.equal(report.stages.prompt.status, scenario.expectedStatus, scenario.label)
    assert.equal(report.stages.prompt.code, scenario.expectedCode, scenario.label)
    assert.equal(report.stages.prompt.message, scenario.expectedText, scenario.label)
    assert.equal(typeof report.stages.prompt.message_id, 'string', scenario.label)
    assert.equal(sourceManaged.sendCalls.length, 1, scenario.label)

    await source.service.stop()
    const reopened = await ControlRepository.open(source.stateDir, { retentionDays: 30 })
    const stored = reopened.snapshot().operations[report.operation_id]
    assert.deepEqual(stored.prompt, report.stages.prompt, scenario.label)
  }
})

test('a retry acknowledgement with an oversized error code is normalized before persisting the prompt result', async (t) => {
  const target = await serviceFor(t, { managed: new FakeManaged('rc-target-node'), adapter: new FakeAdapter() })
  const sourceManaged = new FakeManaged('rc-source-node')
  const relayControl = async (_host, request) => {
    try { return { ok: true, result: await target.service.handleControlRequest(request) } }
    catch (error) { return { ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } } }
  }
  const source = await serviceFor(t, { managed: sourceManaged, adapter: new FakeAdapter(), relayControl })
  sourceManaged.sendStatus = 'unknown'
  const request = baseCreate({ host: 'peer-host' })
  const first = await source.service.create(request)
  assert.equal(first.stages.prompt.status, 'unknown')
  assert.equal(first.stages.prompt.code, 'DELIVERY_UNKNOWN')

  sourceManaged.retryStatus = 'unknown'
  sourceManaged.retryErrorCode = 'E'.repeat(128)
  const retried = await source.service.create({ ...request, operationId: first.operation_id })
  assert.equal(retried.stages.create.status, 'succeeded')
  assert.equal(retried.stages.prompt.status, 'unknown')
  assert.equal(retried.stages.prompt.code, 'PROMPT_OUTCOME_UNKNOWN')
  assert.equal(retried.stages.prompt.message, 'still unknown')
  assert.equal(retried.stages.prompt.message_id, first.stages.prompt.message_id)
  assert.equal(sourceManaged.sendCalls.length, 1)
  assert.equal(sourceManaged.retryCalls.length, 1)

  await source.service.stop()
  const reopened = await ControlRepository.open(source.stateDir, { retentionDays: 30 })
  assert.deepEqual(reopened.snapshot().operations[first.operation_id].prompt, retried.stages.prompt)
})

test('invalid codes in remote create error envelopes are normalized before entering the durable ledger', async (t) => {
  for (const code of ['E'.repeat(65), '']) {
    const relayControl = async () => ({
      ok: false,
      error: { code, message: 'simulated invalid remote failure code' },
    })
    const { service, stateDir } = await serviceFor(t, { relayControl })
    const report = await service.create(baseCreate({ host: 'peer-host' }))
    assert.equal(report.stages.create.status, 'unknown', `code length ${code.length}`)
    assert.equal(report.stages.create.code, 'OUTCOME_UNKNOWN', `code length ${code.length}`)
    assert.deepEqual(report.stages.title, { status: 'not_run' })
    assert.deepEqual(report.stages.link, { status: 'not_run' })
    assert.deepEqual(report.stages.prompt, { status: 'not_run' })

    await service.stop()
    const reopened = await ControlRepository.open(stateDir, { retentionDays: 30 })
    assert.deepEqual(reopened.snapshot().operations[report.operation_id].create, report.stages.create)
  }
})
