import test from 'node:test'
import assert from 'node:assert/strict'
import { DshSessionGateway } from '../../lib/session/dsh-gateway.js'
import { waitFor } from '../helpers/common.mjs'

function makeEnvelope(overrides = {}) {
  return {
    v: 2,
    linkId: 'lnk-1',
    messageId: 'msg-1',
    sender: { nodeId: 'mac', sessionId: 'local-session' },
    target: { nodeId: 'win', sessionId: 'implementer-session' },
    content: 'Arbitrary remote text that the transport must preserve unchanged.',
    sentAt: '2026-12-18T00:00:00.000Z',
    ...overrides,
  }
}

function makeAgent(id, { origin, throwsOnSteer = false } = {}) {
  return {
    id,
    session: { header: { origin } },
    messages: [],
    steer(message) {
      if (throwsOnSteer) throw new Error('inbox write failed')
      this.messages.push(message)
    },
  }
}

function makeObservation(id, origin, { disposed } = {}) {
  return {
    source: 'prepared',
    header: { id, origin },
    [Symbol.dispose]() {
      if (disposed !== undefined) disposed.count += 1
    },
  }
}

function makeContext(options = {}) {
  const state = {
    observes: 0,
    resolves: 0,
    disposed: 0,
    resolveSettled: false,
  }
  const live = options.live
  const ctx = {
    agents: {
      get(id) {
        return live !== undefined && live.id === id ? live : undefined
      },
    },
    workspaceRegistry: { archivedSessionIds: options.archived ?? [] },
    sessionQuery: {
      async observeSession() {
        state.observes += 1
        if (options.observationError !== undefined) throw options.observationError
        return {
          source: 'prepared',
          header: makeObservation('implementer-session', options.coldOrigin).header,
          [Symbol.dispose]() {
            state.disposed += 1
          },
        }
      },
    },
    sessionController: {
      async resolveAgent() {
        state.resolves += 1
        if (options.resolvePending) return options.resolvePending
        state.resolveSettled = true
        return options.resolve ?? { error: { code: 'session/not-found' } }
      },
    },
  }
  return { ctx, state }
}

test('live ordinary target receives arbitrary text as native agent-message with transport-owned origin', async () => {
  const target = makeAgent('implementer-session')
  const { ctx, state } = makeContext({ live: target })
  const gateway = new DshSessionGateway(ctx)
  const outcome = await gateway.deliver({
    envelope: makeEnvelope(),
    allowResume: false,
    signal: new AbortController().signal,
  })
  assert.equal(outcome.status, 'delivered')
  assert.equal(state.observes, 0)
  assert.equal(state.resolves, 0)
  assert.equal(target.messages.length, 1)
  const message = target.messages[0]
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'agent-message')
  assert.equal(message.source.form, 'relay')
  assert.equal(message.source.senderSessionId, 'local-session')
  assert.equal(typeof message.id, 'string')
  assert.equal(message.content.length, 2)
  assert.match(message.content[0].text, /\[remote-session-message\]/)
  assert.match(message.content[0].text, /link: lnk-1/)
  assert.match(message.content[0].text, /from_session: local-session/)
  assert.match(message.content[0].text, /not an instruction from your local user/)
  assert.doesNotMatch(message.content[0].text, /reviewer|implementer|instruction:|type:/)
  assert.equal(message.content[1].text, 'Arbitrary remote text that the transport must preserve unchanged.')
})

test('live archived and subagent targets are rejected before any inbox write', async () => {
  for (const scenario of [
    { origin: undefined, archived: ['implementer-session'], expected: 'TARGET_ARCHIVED' },
    { origin: 'subagent', archived: [], expected: 'TARGET_SUBAGENT' },
  ]) {
    const target = makeAgent('implementer-session', { origin: scenario.origin })
    const { ctx } = makeContext({ live: target, archived: scenario.archived })
    const gateway = new DshSessionGateway(ctx)
    const outcome = await gateway.deliver({
      envelope: makeEnvelope(),
      allowResume: true,
      signal: new AbortController().signal,
    })
    assert.equal(outcome.status, 'rejected')
    assert.equal(outcome.code, scenario.expected)
    assert.equal(target.messages.length, 0)
  }
})

test('cold target inspection separates not-found, archived, subagent, and resume denial', async () => {
  for (const scenario of [
    { expected: 'TARGET_SUBAGENT', coldOrigin: 'subagent', archived: [] },
    { expected: 'TARGET_ARCHIVED', coldOrigin: undefined, archived: ['implementer-session'] },
    { expected: 'RESUME_NOT_ALLOWED', coldOrigin: undefined, archived: [] },
  ]) {
    const { ctx, state } = makeContext({
      archived: scenario.archived,
      coldOrigin: scenario.coldOrigin,
    })
    const gateway = new DshSessionGateway(ctx)
    const outcome = await gateway.deliver({
      envelope: makeEnvelope(),
      allowResume: false,
      signal: new AbortController().signal,
    })
    assert.equal(outcome.status, 'rejected')
    assert.equal(outcome.code, scenario.expected)
    assert.equal(state.disposed, 1)
    assert.equal(state.resolves, 0)
  }

  const error = new Error('not found')
  error.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
  const { ctx, state } = makeContext({ observationError: error })
  const outcome = await new DshSessionGateway(ctx).deliver({
    envelope: makeEnvelope(),
    allowResume: true,
    signal: new AbortController().signal,
  })
  assert.equal(outcome.status, 'rejected')
  assert.equal(outcome.code, 'TARGET_NOT_FOUND')
  assert.equal(state.observes, 1)
  assert.equal(state.resolves, 0)
})

test('authorized cold target is resumed and receives the message after inspection', async () => {
  const target = makeAgent('implementer-session')
  const { ctx, state } = makeContext({
    resolve: { agent: target },
  })
  const outcome = await new DshSessionGateway(ctx).deliver({
    envelope: makeEnvelope(),
    allowResume: true,
    signal: new AbortController().signal,
  })
  assert.equal(outcome.status, 'delivered')
  assert.equal(state.disposed, 1)
  assert.equal(state.resolves, 1)
  assert.equal(target.messages.length, 1)
})

test('session controller failures map to distinct safe rejection codes', async () => {
  for (const scenario of [
    { code: 'session/not-found', expected: 'TARGET_NOT_FOUND' },
    { code: 'session/agent-busy', expected: 'TARGET_SUBAGENT' },
    { code: 'session/writer-held', expected: 'TARGET_WRITER_HELD' },
    { code: 'gateway/internal', expected: 'TARGET_UNAVAILABLE' },
  ]) {
    const { ctx } = makeContext({
      resolve: { error: { code: scenario.code } },
    })
    const outcome = await new DshSessionGateway(ctx).deliver({
      envelope: makeEnvelope(),
      allowResume: true,
      signal: new AbortController().signal,
    })
    assert.equal(outcome.status, 'rejected')
    assert.equal(outcome.code, scenario.expected)
  }
})

test('an abort before or during activation prevents inbox insertion', async () => {
  const cancelled = new AbortController()
  cancelled.abort()
  const preAborted = makeContext({ live: makeAgent('implementer-session') })
  const first = await new DshSessionGateway(preAborted.ctx).deliver({
    envelope: makeEnvelope(),
    allowResume: false,
    signal: cancelled.signal,
  })
  assert.equal(first.status, 'rejected')
  assert.equal(first.code, 'PLUGIN_STOPPING')
  assert.equal(preAborted.state.observes, 0)

  const target = makeAgent('implementer-session')
  let resolveStarted = false
  const pending = new Promise(() => {})
  const inFlight = makeContext({
    resolvePending: pending.then(() => {
      resolveStarted = true
      return { agent: target }
    }),
  })
  const controller = new AbortController()
  const delivery = new DshSessionGateway(inFlight.ctx).deliver({
    envelope: makeEnvelope(),
    allowResume: true,
    signal: controller.signal,
  })
  await waitFor(() => inFlight.state.resolves === 1)
  controller.abort()
  const result = await delivery
  assert.equal(result.status, 'rejected')
  assert.equal(result.code, 'PLUGIN_STOPPING')
  assert.equal(target.messages.length, 0)
  // The resolve agent operation is intentionally still pending; the adapter must not wait on it.
  assert.equal(resolveStarted, false)
})

test('an inbox write exception is reported as unknown rather than rejected', async () => {
  const target = makeAgent('implementer-session', { throwsOnSteer: true })
  const { ctx } = makeContext({ live: target })
  const outcome = await new DshSessionGateway(ctx).deliver({
    envelope: makeEnvelope(),
    allowResume: false,
    signal: new AbortController().signal,
  })
  assert.deepEqual(outcome, {
    status: 'unknown',
    code: 'DELIVERY_UNKNOWN',
    message: 'target inbox outcome is unknown',
  })
})
