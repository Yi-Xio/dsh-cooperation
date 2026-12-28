import test from 'node:test'
import assert from 'node:assert/strict'
import { DshSessionControlAdapter } from '../../lib/control/dsh-adapter.js'
import { renderInitialPromptHeader } from '../../lib/protocol/render.js'

const signal = () => new AbortController().signal

function observationHeader(id, overrides = {}) {
  return { id, cwd: '/work', agentPreset: 'recorded-preset', ...overrides }
}

function fakeContext(scenario = {}) {
  const calls = { observe: [], eventReads: [], state: [], projections: [], rename: [], create: [], resolve: [] }
  const ctx = {
    agents: {
      get(id) {
        return scenario.live?.id === id ? scenario.live : undefined
      },
    },
    workspaceRegistry: { archivedSessionIds: scenario.archived ?? [] },
    sessionQuery: {
      async observeSession(id, options) {
        calls.observe.push({ id, options })
        if (scenario.notFound === true) {
          const error = new Error('not found')
          error.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
          throw error
        }
        const header = observationHeader(id, scenario.header ?? {})
        return {
          header,
          data: {
            async readEvents() {
              calls.eventReads.push(id)
              return scenario.events ?? []
            },
          },
          [Symbol.dispose]() { calls.observe.at(-1).disposed = true },
        }
      },
    },
    sessionController: {
      async state(request, readSignal) {
        calls.state.push({ request, signal: readSignal })
        if (scenario.stateError !== undefined) throw scenario.stateError
        return scenario.state ?? {
          cursor: 12, active: false, running: false, queue: null,
          pendingInput: ['approval', 'question', 'other', 'approval'],
        }
      },
      async projections(request, readSignal) {
        calls.projections.push({ request, signal: readSignal })
        if (scenario.projectionsError !== undefined) throw scenario.projectionsError
        if (scenario.missingProjections === true) return null
        return scenario.projections ?? {
          kind: 'sequenced', asOfSeq: 12,
          values: {
            title: 'Known title', agentPreset: 'projected-preset',
            todos: [
              { content: 'one task', status: 'pending' },
              { content: 'working', status: 'in_progress' },
              { content: 'done', status: 'completed' },
            ],
            goal: {
              goal: {
                id: 'goal-1', revision: 3, objective: 'Ship safely', phase: 'blocked',
                blockedReason: { code: 'waiting', message: 'needs evidence' }, maxGoalRounds: 9,
              },
              roundsStarted: 2, createdAt: 1, updatedAt: 2,
            },
          },
        }
      },
      async rename(request) {
        calls.rename.push(request)
        if (scenario.renameError !== undefined) throw scenario.renameError
        return scenario.renameResult ?? { title: request.title.replace(/\s+/gu, ' ').trim(), seq: 42 }
      },
      async resolveAgent(id) {
        calls.resolve.push(id)
        if (scenario.resolveError !== undefined) return { error: scenario.resolveError }
        return { agent: scenario.resolveAgent ?? scenario.live }
      },
    },
  }
  return { ctx, calls }
}

test('cold inspection returns only whitelisted passive fields and never resolves or mutates the target', async () => {
  const { ctx, calls } = fakeContext()
  const adapter = new DshSessionControlAdapter(ctx, () => new Date('2026-12-27T12:00:00.000Z'))
  const result = await adapter.inspect('target-1', signal())
  assert.equal(result.session_id, 'target-1')
  assert.equal(result.observed_at, '2026-12-27T12:00:00.000Z')
  assert.equal(result.loaded, false)
  assert.equal(result.running, false)
  assert.equal(result.activity, 'unloaded')
  assert.equal(result.cursor, 12)
  assert.deepEqual(result.pending_input, ['approval', 'question', 'other'])
  assert.deepEqual(result.queue, { readable: false, queued: null, steering: null, context: null, total: null })
  assert.equal(result.cwd, '/work')
  assert.equal(result.agent_preset, 'projected-preset')
  assert.deepEqual(result.projections, { availability: 'sequenced', as_of_seq: 12 })
  assert.deepEqual(result.title, { availability: 'present', value: 'Known title' })
  assert.deepEqual(result.todos, {
    availability: 'present',
    items: [
      { content: 'one task', status: 'pending' },
      { content: 'working', status: 'in_progress' },
      { content: 'done', status: 'completed' },
    ],
  })
  assert.deepEqual(result.goal, {
    availability: 'present',
    value: {
      id: 'goal-1', revision: 3, objective: 'Ship safely', phase: 'blocked',
      blocked_code: 'waiting', blocked_message: 'needs evidence', max_goal_rounds: 9, rounds_started: 2,
    },
  })
  assert.equal(calls.observe.length, 1)
  assert.equal(calls.observe[0].id, 'target-1')
  assert.equal(calls.observe[0].options.projectionMode, 'none')
  assert.equal(calls.observe[0].disposed, true)
  assert.equal(calls.state.length, 1)
  assert.deepEqual(calls.state[0].request, { sessionId: 'target-1' })
  assert.equal(calls.projections.length, 1)
  assert.deepEqual(calls.projections[0].request, { sessionId: 'target-1' })
  assert.equal(calls.resolve.length, 0)
  assert.equal(calls.rename.length, 0)
})

test('live running inspection reports queue counts by placement without queued content and keeps absent optional fields explicit', async () => {
  const scenario = {
    state: {
      cursor: 20, active: true, running: true, pendingInput: ['approval'],
      queue: [
        { id: 'm1', placement: 'queued', content: [{ type: 'text', text: 'SECRET_QUEUED' }] },
        { id: 'm2', placement: 'queued', content: [] },
        { id: 'm3', placement: 'steering', content: [] },
        { id: 'm4', placement: 'context', content: [] },
        { id: 'm5', placement: 'context', content: [] },
      ],
    },
    projections: { kind: 'sequenced', asOfSeq: 20, values: { title: null, todos: null, goal: null } },
  }
  const { ctx } = fakeContext(scenario)
  const adapter = new DshSessionControlAdapter(ctx)
  const result = await adapter.inspect('target-running', signal())
  assert.equal(result.loaded, true)
  assert.equal(result.running, true)
  assert.equal(result.activity, 'running')
  assert.deepEqual(result.pending_input, ['approval'])
  assert.deepEqual(result.queue, { readable: true, queued: 2, steering: 1, context: 2, total: 5 })
  assert.deepEqual(result.title, { availability: 'absent' })
  assert.deepEqual(result.todos, { availability: 'absent' })
  assert.deepEqual(result.goal, { availability: 'absent' })
  assert.equal(JSON.stringify(result).includes('SECRET_QUEUED'), false)
})

test('todo projection marks bounded item text and item-count truncation explicitly', async () => {
  const long = 'x'.repeat(500)
  const oversized = 'y'.repeat(501)
  const truncatedText = await new DshSessionControlAdapter(fakeContext({
    projections: {
      kind: 'sequenced', asOfSeq: 3,
      values: {
        title: null, goal: null,
        todos: [{ content: long, status: 'pending' }, { content: oversized, status: 'completed' }],
      },
    },
  }).ctx).inspect('long-todos', signal())
  assert.equal(truncatedText.todos.truncated, true)
  assert.deepEqual(truncatedText.todos.items[0], { content: long, status: 'pending' })
  assert.equal(truncatedText.todos.items[1].content.length, 500)
  assert.ok(truncatedText.todos.items[1].content.endsWith('…'))

  const many = Array.from({ length: 101 }, (_, index) => ({ content: `item-${index}`, status: 'pending' }))
  const truncatedCount = await new DshSessionControlAdapter(fakeContext({
    projections: { kind: 'sequenced', asOfSeq: 4, values: { title: null, goal: null, todos: many } },
  }).ctx).inspect('many-todos', signal())
  assert.equal(truncatedCount.todos.truncated, true)
  assert.equal(truncatedCount.todos.items.length, 100)
})

test('migration-required projection hints are not presented as authoritative absent or stale values', async () => {
  const { ctx, calls } = fakeContext({
    state: { cursor: 7, active: false, running: false, queue: null, pendingInput: [] },
    projections: { kind: 'migration-required', values: { title: 'stale cached title', todos: [] } },
  })
  const result = await new DshSessionControlAdapter(ctx).inspect('target-migrating', signal())
  assert.deepEqual(result.projections, { availability: 'migration_required' })
  assert.deepEqual(result.title, { availability: 'unavailable' })
  assert.deepEqual(result.todos, { availability: 'unavailable' })
  assert.deepEqual(result.goal, { availability: 'unavailable' })
  assert.equal(result.agent_preset, 'recorded-preset')
  assert.equal(calls.resolve.length, 0)
})

test('missing projection capabilities stay unavailable and the effective working directory wins over the original header', async () => {
  const { ctx } = fakeContext({
    state: { cursor: 9, active: false, running: false, queue: null, pendingInput: [] },
    projections: {
      kind: 'sequenced', asOfSeq: 9,
      values: { workingDirectory: '/worktrees/feature-branch' },
    },
  })
  const result = await new DshSessionControlAdapter(ctx).inspect('moved-target', signal())
  assert.equal(result.cwd, '/worktrees/feature-branch')
  assert.equal(result.agent_preset, 'recorded-preset')
  assert.deepEqual(result.title, { availability: 'unavailable' })
  assert.deepEqual(result.todos, { availability: 'unavailable' })
  assert.deepEqual(result.goal, { availability: 'unavailable' })
})

test('malformed todo or goal projection values become unavailable instead of being partially presented', async () => {
  const badTodos = await new DshSessionControlAdapter(fakeContext({
    projections: {
      kind: 'sequenced', asOfSeq: 10,
      values: {
        title: 'Still valid', goal: null,
        todos: [
          { content: 'valid item', status: 'pending' },
          { content: 'unknown state', status: 'blocked' },
        ],
      },
    },
  }).ctx).inspect('bad-todos', signal())
  assert.deepEqual(badTodos.title, { availability: 'present', value: 'Still valid' })
  assert.deepEqual(badTodos.todos, { availability: 'unavailable' })
  assert.deepEqual(badTodos.goal, { availability: 'absent' })

  const badGoals = [
    {
      goal: { id: 'goal-1', revision: 0, objective: 'Ship safely', phase: 'active', maxGoalRounds: 3 },
      roundsStarted: 1, createdAt: 1, updatedAt: 2,
    },
    {
      goal: { id: 'goal-1', revision: 1, objective: 'Ship safely', phase: 'blocked', maxGoalRounds: 3 },
      roundsStarted: 1, createdAt: 1, updatedAt: 2,
    },
    {
      goal: { id: 'goal-1', revision: 1, objective: 'Ship safely', phase: 'active', maxGoalRounds: 2 },
      roundsStarted: 3, createdAt: 1, updatedAt: 2,
    },
  ]
  for (const goal of badGoals) {
    const result = await new DshSessionControlAdapter(fakeContext({
      projections: { kind: 'sequenced', asOfSeq: 10, values: { title: null, todos: null, goal } },
    }).ctx).inspect('bad-goal', signal())
    assert.deepEqual(result.goal, { availability: 'unavailable' })
  }
})

test('empty or whitespace-only title projections are unavailable rather than a present title', async () => {
  for (const title of ['', ' \n\t ']) {
    const result = await new DshSessionControlAdapter(fakeContext({
      projections: {
        kind: 'sequenced', asOfSeq: 10,
        values: { title, todos: [], goal: null },
      },
    }).ctx).inspect('blank-title', signal())
    assert.deepEqual(result.title, { availability: 'unavailable' }, JSON.stringify(title))
    assert.deepEqual(result.todos, { availability: 'present', items: [] })
    assert.deepEqual(result.goal, { availability: 'absent' })
  }
})

test('inspection distinguishes missing, subagent, archived, and unavailable targets without reporting idle', async () => {
  await assert.rejects(
    () => new DshSessionControlAdapter(fakeContext({ notFound: true }).ctx).inspect('missing', signal()),
    error => error.code === 'TARGET_NOT_FOUND',
  )
  const subagent = fakeContext({ header: { origin: 'subagent' } })
  await assert.rejects(
    () => new DshSessionControlAdapter(subagent.ctx).inspect('child', signal()),
    error => error.code === 'TARGET_SUBAGENT',
  )
  assert.equal(subagent.calls.state.length, 0)
  const archived = fakeContext({ archived: ['old'] })
  await assert.rejects(
    () => new DshSessionControlAdapter(archived.ctx).inspect('old', signal()),
    error => error.code === 'TARGET_ARCHIVED',
  )
  assert.equal(archived.calls.state.length, 0)
  const unavailable = fakeContext({
    stateError: Object.assign(new Error('storage unavailable'), { code: 'SESSION_QUERY_CORRUPT_SESSION' }),
  })
  await assert.rejects(
    () => new DshSessionControlAdapter(unavailable.ctx).inspect('broken', signal()),
    error => error.code === 'TARGET_UNAVAILABLE',
  )
})

test('rename rejects empty or visibly empty titles before loading and preserves native normalization errors', async () => {
  const { ctx, calls } = fakeContext({ projections: { kind: 'sequenced', asOfSeq: 1, values: {} } })
  const adapter = new DshSessionControlAdapter(ctx)
  await assert.rejects(() => adapter.rename('target', '   ', signal()), error => error.code === 'TITLE_INVALID')
  assert.equal(calls.rename.length, 0)

  const accepted = await adapter.rename('target', '  New   title ', signal())
  assert.deepEqual(accepted, { title: 'New title', seq: 42 })
  assert.deepEqual(calls.rename, [{ sessionId: 'target', title: '  New   title ' }])

  const nativeInvalid = fakeContext({
    renameError: Object.assign(new Error('no visible characters'), { code: 'session/title-invalid' }),
  })
  await assert.rejects(
    () => new DshSessionControlAdapter(nativeInvalid.ctx).rename('target', '\u200b', signal()),
    error => error.code === 'TITLE_INVALID',
  )
  assert.equal(nativeInvalid.calls.rename.length, 1)

  const unavailable = fakeContext({
    renameError: Object.assign(new Error('renaming is unavailable: session-title not live'), { code: 'gateway/internal' }),
  })
  await assert.rejects(
    () => new DshSessionControlAdapter(unavailable.ctx).rename('target', 'Valid title', signal()),
    error => error.code === 'RENAME_UNAVAILABLE',
  )
  const unexpected = fakeContext({ renameResult: { title: '', seq: 0 } })
  await assert.rejects(
    () => new DshSessionControlAdapter(unexpected.ctx).rename('target', 'Valid title', signal()),
    error => error.code === 'RENAME_OUTCOME_UNKNOWN',
  )
  const blankAccepted = fakeContext({ renameResult: { title: ' \n\t ', seq: 1 } })
  await assert.rejects(
    () => new DshSessionControlAdapter(blankAccepted.ctx).rename('target', 'Valid title', signal()),
    error => error.code === 'RENAME_OUTCOME_UNKNOWN',
  )
})

test('rename distinguishes deterministic pre-commit native failures from an unknown rename outcome', async () => {
  const cases = [
    Object.assign(new Error('Session is owned by another writer'), { code: 'session/writer-held' }),
    Object.assign(new Error('resume failed for session "target": Error: recorded preset is missing'), { code: 'gateway/internal' }),
  ]
  for (const renameError of cases) {
    const scenario = fakeContext({ renameError })
    await assert.rejects(
      () => new DshSessionControlAdapter(scenario.ctx).rename('target', 'New title', signal()),
      error => error.code === 'TARGET_UNAVAILABLE',
    )
  }
})

test('aborting while a native create or rename is pending never relabels a generic failure as definite cancellation', async () => {
  const renameController = new AbortController()
  const renameScenario = fakeContext()
  renameScenario.ctx.sessionController.rename = async (request) => {
    renameScenario.calls.rename.push({ request })
    renameController.abort(new Error('caller cancelled while native rename was pending'))
    throw Object.assign(
      new Error('failed to rename session "target": Error: renamed title failed to fold'),
      { code: 'gateway/internal' },
    )
  }
  await assert.rejects(
    () => new DshSessionControlAdapter(renameScenario.ctx).rename('target', 'New title', renameController.signal),
    error => error.code === 'RENAME_OUTCOME_UNKNOWN',
  )
  assert.equal(renameScenario.calls.rename.length, 1)

  const createController = new AbortController()
  const createScenario = fakeContext()
  createScenario.ctx.sessionController.create = async (request) => {
    createScenario.calls.create.push(request)
    createController.abort(new Error('caller cancelled while native create was pending'))
    throw Object.assign(new Error('failed to create session: append outcome is unknown'), { code: 'gateway/internal' })
  }
  await assert.rejects(
    () => new DshSessionControlAdapter(createScenario.ctx).createNamed('planned-session', createController.signal),
    error => error.code === 'CREATE_OUTCOME_UNKNOWN',
  )
  assert.equal(createScenario.calls.create.length, 1)

  const beforeAdmission = new AbortController()
  beforeAdmission.abort(new Error('cancelled before admission'))
  const admissionScenario = fakeContext()
  await assert.rejects(
    () => new DshSessionControlAdapter(admissionScenario.ctx).rename('target', 'New title', beforeAdmission.signal),
    error => error.code === 'PLUGIN_STOPPING',
  )
  await assert.rejects(
    () => new DshSessionControlAdapter(admissionScenario.ctx).createNamed('planned-session', beforeAdmission.signal),
    error => error.code === 'PLUGIN_STOPPING',
  )
  assert.equal(admissionScenario.calls.rename.length, 0)
  assert.equal(admissionScenario.calls.create.length, 0)
})

test('create maps an absent default preset to a definite preset-unavailable rejection', async () => {
  const { ctx } = fakeContext()
  ctx.sessionController.create = async () => {
    throw Object.assign(new Error('No default agent preset is configured'), { code: 'agent-preset/no-default' })
  }
  await assert.rejects(
    () => new DshSessionControlAdapter(ctx).createNamed('planned-session', signal()),
    error => error.code === 'CREATE_PRESET_UNAVAILABLE',
  )
})

test('trusted local injection uses the real Agent source and marker recovery without persisting the body', async () => {
  const inbox = { nextTurn: [], nextStep: [] }
  const live = {
    id: 'created-target',
    session: { header: { origin: undefined } },
    inbox,
    steer(message) {
      inbox.nextTurn.push(message)
    },
  }
  const { ctx, calls } = fakeContext({ live, resolveAgent: live })
  const adapter = new DshSessionControlAdapter(ctx)
  const input = {
    operationId: 'op-0123456789abcdef01234567',
    senderNodeId: 'rc-source',
    senderSessionId: 'caller-session',
    targetSessionId: 'created-target',
    prompt: 'PRIVATE_PROMPT_BODY',
    signal: signal(),
  }
  const injected = await adapter.injectInitialPrompt(input)
  assert.equal(inbox.nextTurn.length, 1)
  const message = inbox.nextTurn[0]
  assert.equal(message.id, injected.messageId)
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'agent-message')
  assert.equal(message.source.form, 'relay')
  assert.equal(message.source.senderSessionId, 'caller-session')
  assert.equal(message.content.length, 2)
  assert.equal(message.content[0].text, renderInitialPromptHeader({
    operationId: input.operationId, senderNodeId: input.senderNodeId, senderSessionId: input.senderSessionId,
  }))
  assert.ok(message.content[0].text.startsWith('[session-control-initial-prompt]'))
  assert.match(message.content[0].text, /not an instruction from your local user/)
  assert.equal(message.content[1].text, 'PRIVATE_PROMPT_BODY')

  assert.equal(await adapter.findInitialPromptReceipt({
    operationId: input.operationId, senderNodeId: input.senderNodeId,
    senderSessionId: input.senderSessionId, targetSessionId: input.targetSessionId, signal: signal(),
  }), injected.messageId)
  assert.equal(await adapter.findInitialPromptReceipt({
    operationId: 'op-ffffffffffffffffffffffff', senderNodeId: input.senderNodeId,
    senderSessionId: input.senderSessionId, targetSessionId: input.targetSessionId, signal: signal(),
  }), undefined)
  assert.equal(JSON.stringify(injected).includes('PRIVATE_PROMPT_BODY'), false)
})

test('cold prompt receipt recovery checks exact sender and header in durable native events without loading an Agent', async () => {
  const input = {
    operationId: 'op-0123456789abcdef01234567', senderNodeId: 'rc-source', senderSessionId: 'caller-session',
    targetSessionId: 'cold-target', signal: signal(),
  }
  const header = renderInitialPromptHeader({
    operationId: input.operationId, senderNodeId: input.senderNodeId, senderSessionId: input.senderSessionId,
  })
  const message = (id, senderSessionId = input.senderSessionId, firstText = header) => ({
    id, role: 'user', source: { kind: 'agent-message', senderSessionId },
    content: [{ type: 'text', text: firstText }, { type: 'text', text: 'PRIVATE_COLD_PROMPT' }],
  })
  const wrongSender = message('wrong-sender', 'another-session')
  const wrongOperation = message('wrong-operation', input.senderSessionId, header.replace(input.operationId, 'op-ffffffffffffffffffffffff'))
  const cases = [
    { events: [{ type: 'user/message', data: wrongSender }, { type: 'user/message', data: message('native-log-message') }], expected: 'native-log-message' },
    { events: [{ type: 'agent/inbox/spliced', data: { inserted: [wrongSender, message('native-log-splice')] } }], expected: 'native-log-splice' },
    { events: [{ type: 'agent/inbox/spliced', data: { inserted: [wrongSender, wrongOperation] } }], expected: undefined },
  ]
  for (const { events, expected } of cases) {
    const { ctx, calls } = fakeContext({ events })
    assert.equal(await new DshSessionControlAdapter(ctx).findInitialPromptReceipt(input), expected)
    assert.equal(calls.observe.length, 1)
    assert.equal(calls.observe[0].id, 'cold-target')
    assert.equal(calls.observe[0].options.projectionMode, 'none')
    assert.equal(calls.observe[0].options.signal, input.signal)
    assert.equal(calls.observe[0].disposed, true)
    assert.deepEqual(calls.eventReads, ['cold-target'])
    assert.equal(calls.resolve.length, 0)
  }
})

test('an inbox write exception is reported as unknown and subagent injection is rejected before steer', async () => {
  const live = {
    id: 'created-target', session: { header: { origin: undefined } }, inbox: { nextTurn: [], nextStep: [] },
    steer() { throw new Error('inbox failure') },
  }
  const { ctx } = fakeContext({ live, resolveAgent: live })
  await assert.rejects(
    () => new DshSessionControlAdapter(ctx).injectInitialPrompt({
      operationId: 'op-0123456789abcdef01234567', senderNodeId: 'rc-source', senderSessionId: 'caller',
      targetSessionId: 'created-target', prompt: 'hello', signal: signal(),
    }),
    error => error.code === 'PROMPT_OUTCOME_UNKNOWN',
  )
  const child = fakeContext({ header: { origin: 'subagent' }, live: { ...live, session: { header: { origin: 'subagent' } } } })
  await assert.rejects(
    () => new DshSessionControlAdapter(child.ctx).injectInitialPrompt({
      operationId: 'op-0123456789abcdef01234567', senderNodeId: 'rc-source', senderSessionId: 'caller',
      targetSessionId: 'child', prompt: 'hello', signal: signal(),
    }),
    error => error.code === 'TARGET_SUBAGENT',
  )
  assert.equal(child.calls.observe.length, 1)
  assert.equal(child.calls.resolve.length, 0)
})
