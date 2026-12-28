// Isolated Session-control acceptance driver. It installs a deterministic model
// route, drives the product tools through their registered definitions with a
// real ordinary caller Agent, and records observations for external assertions.
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const name = 'session-control-acceptance'
export const inject = ['llm', 'agents', 'tools', 'skills', 'agentDefaultModel']

const PROVIDER = 'session-control-acceptance'
const MODEL = 'deterministic-v1'

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function allStrings(value, output = []) {
  if (typeof value === 'string') {
    output.push(value)
  } else if (Array.isArray(value)) {
    for (const item of value) allStrings(item, output)
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) allStrings(item, output)
  }
  return output
}

function writeJsonAtomic(path, value) {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`)
  try {
    renameSync(temp, path)
  } catch {
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
    try { unlinkSync(temp) } catch { /* best effort */ }
  }
}

function finalTextChunks(text) {
  return (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}

function toolCallChunks(toolName, args, callId) {
  const argumentsText = JSON.stringify(args)
  return (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id: callId, name: toolName, argumentsDelta: argumentsText }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: toolName, arguments: argumentsText } }
    yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  })()
}

export async function apply(ctx) {
  const configPath = process.env.DSH_SESSION_CONTROL_TEST_CONFIG
  if (typeof configPath !== 'string' || configPath.length === 0) {
    throw new Error('DSH_SESSION_CONTROL_TEST_CONFIG is required for Session-control acceptance')
  }
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const scenario = config.scenario
  mkdirSync(dirname(config.statusPath), { recursive: true })
  let disposed = false
  let releaseRunning
  const runningGate = new Promise(resolve => { releaseRunning = resolve })
  const states = new Map()
  const status = {
    scenario,
    done: false,
    error: null,
    ready: false,
    toolsVisible: [],
    checks: {},
    sessionStates: {},
    observations: {},
    handles: {},
  }

  function stateFor(sessionId) {
    if (!states.has(sessionId)) {
      states.set(sessionId, {
        modelCalls: 0,
        inbound: [],
        toolCalls: [],
        replyStarted: false,
        replied: false,
        replyToolResult: null,
        lastAssistantText: null,
      })
    }
    return states.get(sessionId)
  }

  function recordError(stage, error) {
    if (status.error !== null) return
    status.error = `${stage}: ${error instanceof Error ? error.message : String(error)}`
    writeStatus()
  }

  function snapshotStates() {
    const output = {}
    for (const [id, value] of states) output[id] = value
    status.sessionStates = output
    if (typeof ctx.agents.list === 'function') {
      status.agentIds = ctx.agents.list().map(agent => agent.id)
    }
  }

  function writeStatus() {
    if (disposed) return
    try {
      snapshotStates()
      writeJsonAtomic(config.statusPath, status)
    } catch {
      // A later status refresh may succeed.
    }
  }

  function recordInbound(state, messages) {
    if (!Array.isArray(messages)) return
    for (const message of messages) {
      if (message?.role !== 'user') continue
      const text = textOf(message.content)
      const id = typeof message.id === 'string' ? message.id : `${message.source?.kind ?? ''}:${text}`
      if (state.inbound.some(item => item.id === id)) continue
      const first = Array.isArray(message.content) && message.content[0]?.type === 'text'
        ? message.content[0].text : ''
      state.inbound.push({
        id,
        text: text.slice(0, 2000),
        firstText: first.slice(0, 500),
        sourceKind: message.source?.kind ?? null,
        senderSessionId: message.source?.senderSessionId ?? null,
      })
    }
  }

  function promptForReply(state, sessionId) {
    if (typeof config.promptMarker !== 'string') return undefined
    return state.inbound.find(item => item.text.includes(config.promptMarker)
      && (item.firstText.startsWith('[session-control-initial-prompt]') || item.firstText.startsWith('[remote-session-message]')))
  }

  async function* adapterStream(options) {
    try {
      if (options.purpose !== undefined) {
        yield* finalTextChunks('acceptance: auxiliary model request')
        return
      }
      const sessionId = options.sessionId
      const state = stateFor(sessionId)
      state.modelCalls += 1
      const messages = Array.isArray(options.messages) ? options.messages : []
      recordInbound(state, messages)
      const isRunningHold = scenario === 'local' && sessionId === config.runningSessionId
      if (isRunningHold && !state.releasedHold) {
        writeStatus()
        await runningGate
        state.releasedHold = true
      }
      if (scenario !== 'remote-source' && typeof config.promptMarker === 'string') {
        const prompt = promptForReply(state, sessionId)
        if (prompt !== undefined) {
          const toolMessages = messages.filter(message => message.role === 'tool')
          if (state.replyStarted) {
            const lastTool = toolMessages.at(-1)
            if (lastTool !== undefined) {
              state.replyToolResult = allStrings(lastTool.content).join('\n').slice(0, 1000)
              state.replied = true
            }
            writeStatus()
            yield* finalTextChunks('acceptance: initial prompt reply handled')
            return
          }
          if (!state.replyStarted) {
            state.replyStarted = true
            let toolName
            let args
            if (prompt.firstText.startsWith('[remote-session-message]')) {
              const link = /^link: ([^\n]+)$/m.exec(prompt.firstText)?.[1]
              if (link === undefined) throw new Error('remote prompt header omitted link')
              toolName = 'session_remote_send'
              args = { link_id: link, message: config.replyMarker }
            } else {
              const source = /^from_session: ([^\n]+)$/m.exec(prompt.firstText)?.[1]
              if (source === undefined) throw new Error('local initial prompt header omitted from_session')
              toolName = 'session_send_message'
              args = { session_id: source, message: config.replyMarker }
            }
            state.toolCalls.push(toolName)
            writeStatus()
            yield* toolCallChunks(toolName, args, `session-control-reply-${Date.now()}`)
            return
          }
        }
      }
      state.lastAssistantText = 'acceptance deterministic reply'
      writeStatus()
      yield* finalTextChunks('acceptance deterministic reply')
    } catch (error) {
      recordError('model-stream', error)
      yield* finalTextChunks('acceptance: model error')
    }
  }

  const adapter = {
    providerInfo(provider) {
      return { id: provider, name: 'Session-control deterministic model' }
    },
    providerRetryPolicy() {
      return undefined
    },
    async listModels(provider) {
      return [{ provider, id: MODEL, name: 'Session-control deterministic model' }]
    },
    async resolveModel(provider, model) {
      return { provider, id: model, name: model }
    },
    async prepareCall(provider, model) {
      return {
        model: { provider, id: model, name: model },
        stream: options => adapterStream(options),
      }
    },
  }

  try {
    ctx.llm.registerAdapter([PROVIDER], adapter)
  } catch (error) {
    recordError('register-adapter', error)
  }

  async function createHandle(sessionId) {
    const started = Date.now()
    let lastError
    while (Date.now() - started < 30_000) {
      try {
        return await ctx.agents.create({
          sessionId,
          agentOptions: { provider: PROVIDER, model: MODEL },
          meta: { cwd: process.cwd() },
        })
      } catch (error) {
        lastError = error
        const message = error instanceof Error ? error.message : String(error)
        if (!message.includes('no agent factory registered')) throw error
        await delay(100)
      }
    }
    throw lastError ?? new Error('agent factory did not become available')
  }

  function toolFor(agent, name) {
    return ctx.tools.get(name, agent) ?? ctx.tools.getAll().find(tool => tool.name === name)
  }

  async function callTool(agent, name, args) {
    const definition = toolFor(agent, name)
    if (definition === undefined) throw new Error(`tool ${name} is not visible`)
    return definition.execute(args, {
      agent,
      signal: new AbortController().signal,
    })
  }

  async function waitUntil(predicate, timeoutMs, label) {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      if (status.error !== null) throw new Error(status.error)
      if (await predicate()) return
      await delay(50)
    }
    throw new Error(`timed out waiting for ${label}`)
  }

  async function invokeAndCapture(agent, name, args) {
    try {
      return { ok: true, value: await callTool(agent, name, args) }
    } catch (error) {
      return { ok: false, code: error?.code ?? null, message: error instanceof Error ? error.message : String(error) }
    }
  }

  async function sendUserMessage(agent, text) {
    agent.followup({
      id: `session-control-user-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })
  }

  async function driveHost() {
    for (const seed of config.seed ?? []) {
      const handle = await createHandle(seed.id)
      status.handles[seed.id] = 'created'
      if (seed.prompt !== undefined) await sendUserMessage(handle.agent, seed.prompt)
      if (seed.prompt !== undefined) await handle.agent.whenIdle()
      if (seed.cold === true) {
        await handle.dispose()
        status.handles[seed.id] = 'cold'
      }
    }
    status.ready = true
    status.done = true
    writeStatus()
  }

  async function driveLocal() {
    status.ready = Boolean(ctx.agentDefaultModel.currentSelection)
    const caller = await createHandle(config.callerSessionId)
    const idle = await createHandle(config.idleSessionId)
    const cold = await createHandle(config.coldSessionId)
    await sendUserMessage(cold.agent, 'cold seed turn')
    await cold.agent.whenIdle()
    await cold.dispose()
    const running = await createHandle(config.runningSessionId)
    await sendUserMessage(running.agent, 'running seed turn')
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline && (ctx.agents.get(config.runningSessionId)?.status !== 'running'
      || stateFor(config.runningSessionId).modelCalls < 1)) await delay(50)
    status.toolsVisible = ctx.tools.getAll().map(tool => tool.name)
    const callerAgent = caller.agent

    status.observations.idleInspect = await callTool(callerAgent, 'session_inspect', { session_id: config.idleSessionId })
    const runningBeforeCalls = stateFor(config.runningSessionId).modelCalls
    status.observations.runningInspect = await callTool(callerAgent, 'session_inspect', { session_id: config.runningSessionId })
    status.checks.runningInspectDidNotAddCall = stateFor(config.runningSessionId).modelCalls === runningBeforeCalls
    const coldCallsBefore = stateFor(config.coldSessionId).modelCalls
    status.observations.coldInspect = await callTool(callerAgent, 'session_inspect', { session_id: config.coldSessionId })
    status.checks.coldStillUnloaded = ctx.agents.get(config.coldSessionId) === undefined
    status.checks.coldInspectDidNotAddCall = stateFor(config.coldSessionId).modelCalls === coldCallsBefore
    status.checks.idleInspectDidNotAddCall = stateFor(config.idleSessionId).modelCalls === 0

    status.observations.renameCold = await invokeAndCapture(callerAgent, 'session_rename', {
      session_id: config.coldSessionId,
      title: '  Cold   Renamed  ',
    })
    status.checks.coldLoadedAfterRename = ctx.agents.get(config.coldSessionId) !== undefined
    status.observations.coldAfterRename = await callTool(callerAgent, 'session_inspect', { session_id: config.coldSessionId })

    status.observations.renameIdle = await invokeAndCapture(callerAgent, 'session_rename', {
      session_id: config.idleSessionId,
      title: '  Pinned   Title  ',
    })
    const idleCallsBeforeHuman = stateFor(config.idleSessionId).modelCalls
    status.checks.renameIdleNoTurn = idleCallsBeforeHuman === 0
    await sendUserMessage(idle.agent, 'A later human message must not replace the explicit title.')
    await idle.agent.whenIdle()
    status.checks.humanTurnIncrementedAfterRename = stateFor(config.idleSessionId).modelCalls === idleCallsBeforeHuman + 1
    status.observations.invalidRename = await invokeAndCapture(callerAgent, 'session_rename', {
      session_id: config.idleSessionId,
      title: '   ',
    })
    const visibleInvalidRename = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: 'session-control-visible-invalid-rename',
        name: 'session_rename',
        arguments: JSON.stringify({ session_id: config.idleSessionId, title: '   ' }),
      }],
      signal: new AbortController().signal,
      agent: callerAgent,
    })
    const visibleInvalidResult = visibleInvalidRename.results[0]?.result
    status.observations.visibleInvalidRename = {
      isError: visibleInvalidResult?.isError === true,
      text: visibleInvalidResult?.content
        ?.filter(block => block.type === 'text').map(block => block.text).join('\n'),
      infoCode: visibleInvalidResult?.error?.info?.code ?? null,
    }
    const visibleNoLinkStatus = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: 'session-control-visible-no-link-status',
        name: 'session_remote_status',
        arguments: '{}',
      }],
      signal: new AbortController().signal,
      agent: callerAgent,
    })
    const visibleNoLinkResult = visibleNoLinkStatus.results[0]?.result
    status.observations.visibleNoLinkStatus = {
      isError: visibleNoLinkResult?.isError === true,
      text: visibleNoLinkResult?.content
        ?.filter(block => block.type === 'text').map(block => block.text).join('\n'),
      infoCode: visibleNoLinkResult?.error?.info?.code ?? null,
    }
    status.observations.idleAfterInvalidRename = await callTool(callerAgent, 'session_inspect', { session_id: config.idleSessionId })

    const createArgs = {
      title: '  New   Child  ',
      prompt: `Initial instruction ${config.promptMarker}`,
    }
    const created = await invokeAndCapture(callerAgent, 'session_create', createArgs)
    status.observations.createLocal = created
    if (!created.ok) throw new Error(`local session_create failed: ${created.message}`)
    const report = created.value
    status.checks.createAccepted = report.stages.create.status === 'succeeded'
    status.checks.titleAccepted = report.stages.title.status === 'succeeded'
    status.checks.linkNotApplicable = report.stages.link.status === 'not_applicable'
    status.checks.promptAccepted = report.stages.prompt.status === 'accepted'
    if (report.target?.session_id !== undefined) {
      await waitUntil(() => stateFor(report.target.session_id).replied, 15_000, 'created local Session reply tool')
      await waitUntil(() => stateFor(config.callerSessionId).inbound.some(item => item.text.includes(config.replyMarker)), 15_000, 'creator inbound reply')
      await ctx.agents.get(report.target.session_id)?.whenIdle()
      status.observations.createdInspect = await callTool(callerAgent, 'session_inspect', { session_id: report.target.session_id })
      const targetModelCallsBeforeRetry = stateFor(report.target.session_id).modelCalls
      const createdRetry = await callTool(callerAgent, 'session_create', { ...createArgs, operation_id: report.operation_id })
      status.checks.retrySameResult = JSON.stringify(createdRetry) === JSON.stringify(report)
      const createdQuery = await callTool(callerAgent, 'session_create', { operation_id: report.operation_id })
      status.checks.queryNoChange = JSON.stringify(createdQuery) === JSON.stringify(report)
      status.checks.retryAndQueryAddedNoTurn = stateFor(report.target.session_id).modelCalls === targetModelCallsBeforeRetry
      status.checks.initialPromptReceivedOnce = stateFor(report.target.session_id).inbound
        .filter(item => item.text.includes(config.promptMarker)).length === 1
      status.checks.replyReceivedOnce = stateFor(config.callerSessionId).inbound.filter(item => item.text.includes(config.replyMarker)).length === 1
    }
    releaseRunning()
    await running.agent.whenIdle()
    status.observations.runningAfterRelease = await callTool(callerAgent, 'session_inspect', { session_id: config.runningSessionId })
    status.done = true
    writeStatus()
  }

  async function driveRemoteSource() {
    await waitUntil(async () => {
      try { return JSON.parse(readFileSync(config.targetStatusPath, 'utf8')).ready === true } catch { return false }
    }, 30_000, 'remote target host readiness')
    const caller = await createHandle(config.callerSessionId)
    const callerAgent = caller.agent
    status.toolsVisible = ctx.tools.getAll().map(tool => tool.name)
    status.observations.remoteIdleInspect = await callTool(callerAgent, 'session_inspect', {
      session_id: config.remoteIdleSessionId, host: config.host,
    })
    status.observations.remoteColdInspect = await callTool(callerAgent, 'session_inspect', {
      session_id: config.remoteColdSessionId, host: config.host,
    })
    status.observations.remoteRename = await invokeAndCapture(callerAgent, 'session_rename', {
      session_id: config.remoteColdSessionId, host: config.host, title: '  Remote   Renamed  ',
    })
    status.observations.remoteAfterRename = await callTool(callerAgent, 'session_inspect', {
      session_id: config.remoteColdSessionId, host: config.host,
    })
    const createArgs = {
      host: config.host,
      title: '  Remote   Child  ',
      prompt: `Remote initial instruction ${config.promptMarker}`,
    }
    const created = await invokeAndCapture(callerAgent, 'session_create', createArgs)
    status.observations.createRemote = created
    if (!created.ok) throw new Error(`remote session_create failed: ${created.message}`)
    let report = created.value
    if (config.faultStage === 'create') {
      status.checks.firstCreateUnknown = report.stages.create.status === 'unknown' && report.target === undefined
      const retry = await callTool(callerAgent, 'session_create', { ...createArgs, operation_id: report.operation_id })
      status.observations.createRemoteRetry = retry
      report = retry
    }
    if (config.faultStage === 'invite') {
      status.checks.firstLinkUnknown = report.stages.create.status === 'succeeded'
        && report.stages.link.status === 'unknown' && report.stages.prompt.status === 'not_run'
      const retry = await callTool(callerAgent, 'session_create', { ...createArgs, operation_id: report.operation_id })
      status.observations.createRemoteRetry = retry
      report = retry
    }
    status.observations.createRemoteFinal = report
    status.checks.createAccepted = report.stages.create.status === 'succeeded'
    status.checks.titleAccepted = report.stages.title.status === 'succeeded'
    status.checks.linkAccepted = report.stages.link.status === 'succeeded'
    status.checks.promptAccepted = report.stages.prompt.status === 'accepted'
    if (report.target?.session_id !== undefined) {
      await waitUntil(() => stateFor(config.callerSessionId).inbound.some(item => item.text.includes(config.replyMarker)), 20_000, 'creator inbound reply from remote child')
      const retry = await callTool(callerAgent, 'session_create', { ...createArgs, operation_id: report.operation_id })
      status.checks.retrySameResult = JSON.stringify(retry) === JSON.stringify(report)
      status.checks.replyReceivedOnce = stateFor(config.callerSessionId).inbound.filter(item => item.text.includes(config.replyMarker)).length === 1
      status.observations.createdInspect = await callTool(callerAgent, 'session_inspect', {
        session_id: report.target.session_id, host: config.host,
      })
    }
    status.done = true
    writeStatus()
  }

  async function driveUnsupportedSource() {
    const caller = await createHandle(config.callerSessionId)
    const callerAgent = caller.agent
    status.observations.inspect = await invokeAndCapture(callerAgent, 'session_inspect', {
      session_id: config.remoteIdleSessionId, host: config.host,
    })
    status.observations.rename = await invokeAndCapture(callerAgent, 'session_rename', {
      session_id: config.remoteIdleSessionId, host: config.host, title: 'Should not apply',
    })
    status.observations.create = await invokeAndCapture(callerAgent, 'session_create', {
      host: config.host, prompt: 'Should not be created', title: 'Should not be created',
    })
    status.done = true
    writeStatus()
  }

  async function drive() {
    try {
      const selection = ctx.agentDefaultModel.currentSelection()
      if (selection.provider !== PROVIDER || selection.model !== MODEL) {
        await ctx.agentDefaultModel.saveSelection({ provider: PROVIDER, model: MODEL })
      }
      status.checks.defaultRoute = ctx.agentDefaultModel.currentSelection()
      if (scenario === 'local') await driveLocal()
      else if (scenario === 'remote-source') await driveRemoteSource()
      else if (scenario === 'unsupported-source') await driveUnsupportedSource()
      else if (scenario === 'host') await driveHost()
      else throw new Error(`unknown session-control scenario: ${String(scenario)}`)
      status.done = true
      writeStatus()
    } catch (error) {
      recordError('scenario', error)
    }
  }

  const timer = setInterval(writeStatus, 150)
  timer.unref?.()
  ctx.effect(() => () => {
    disposed = true
    clearInterval(timer)
  }, 'session-control-acceptance lifecycle')
  void drive()
}
