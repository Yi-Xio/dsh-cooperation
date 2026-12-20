// Isolated automatic-transport test driver. Two real DSH hosts each run one
// deterministic ordinary Session. The initiating lane calls the generic
// session_remote_* tools with arbitrary plain text; the remote lane replies
// with its own text over the same link. Lane labels here only direct the stub
// model and are never passed to the communication plugin.
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const name = 'review-managed-session-driver'
export const inject = ['llm', 'agents', 'tools', 'skills']

const PROVIDER = 'review-managed-session-driver'
const MODEL = 'deterministic-v1'
const SKILL_NAME = 'review-execution-collaboration'
const TOOL_NAMES = [
  'session_remote_connect', 'session_remote_send', 'session_remote_retry',
  'session_remote_status', 'session_remote_remove',
]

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

function jsonFieldFromTool(message, field) {
  if (message === undefined) return null
  const text = allStrings(message.content).join('\n')
  const plain = new RegExp(`"${field}"\\s*:\\s*"([^"]+)"`).exec(text)
  if (plain !== null) return plain[1]
  const escaped = new RegExp(`\\\\"${field}\\\\\"\\s*:\\s*\\\\"([^"\\\\]+)\\\\"`)
    .exec(JSON.stringify(message.content))
  return escaped?.[1] ?? null
}

function writeJsonAtomic(path, value) {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`)
  try {
    renameSync(temp, path)
  } catch {
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
    try {
      unlinkSync(temp)
    } catch {
      // Best-effort cleanup after fallback write.
    }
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
  const configPath = process.env.REVIEW_MANAGED_ACCEPTANCE_CONFIG
  if (typeof configPath !== 'string' || configPath.length === 0) {
    throw new Error('REVIEW_MANAGED_ACCEPTANCE_CONFIG is required for the managed driver')
  }
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const { lane, sessionId, statusPath, markers, texts, host, targetSession } = config
  mkdirSync(dirname(statusPath), { recursive: true })
  let disposed = false
  let agent
  const state = {
    lane,
    sessionId,
    origin: null,
    modelCalls: 0,
    toolCalls: [],
    phase: lane === 'initiator'
      ? (typeof config.linkId === 'string' ? 'restart-send' : 'connect')
      : 'await-first-text',
    connectAttempts: 0,
    firstLinkId: null,
    linkId: null,
    instructionReceipt: null,
    acceptanceReceipt: null,
    handoffReceipt: null,
    inbound: {},
    lastToolText: null,
    completed: false,
  }
  const status = { done: false, error: null, toolsVisible: false, skillVisible: false, state }

  function writeStatus() {
    if (disposed) return
    try {
      writeJsonAtomic(statusPath, status)
    } catch {
      // A later periodic refresh may succeed.
    }
  }

  function recordError(stage, error) {
    status.error = `${stage}: ${error instanceof Error ? error.message : String(error)}`
    writeStatus()
  }

  function recordInbound(messages, expected) {
    const userMessages = Array.isArray(messages) ? messages.filter(message => message.role === 'user') : []
    for (const item of expected) {
      const matched = userMessages.find(message => textOf(message.content).includes(item.marker))
      if (matched === undefined) continue
      const text = textOf(matched.content)
      const source = matched.source ?? null
      state.inbound[item.marker] = {
        text,
        sourceKind: source?.kind ?? null,
        senderSessionId: source?.senderSessionId ?? null,
        senderSessionIdOk: source?.senderSessionId === item.senderId,
      }
    }
  }

  function adapterStream(options) {
    return (async function* () {
      try {
        if (options.purpose !== undefined) {
          yield* finalTextChunks('acceptance: auxiliary model request')
          return
        }
        if (options.sessionId !== sessionId) {
          yield* finalTextChunks('acceptance: unrelated Session')
          return
        }
        state.modelCalls += 1
        const messages = Array.isArray(options.messages) ? options.messages : []
        const lastTool = messages.filter(message => message.role === 'tool').at(-1)
        if (lastTool !== undefined) state.lastToolText = allStrings(lastTool.content).join('\n').slice(0, 3000)
        if (lane === 'initiator') {
          recordInbound(messages, [{ marker: markers.reply, senderId: config.peerSessionId }])
          if (state.phase === 'restart-send') {
            if (state.modelCalls === 1) {
              state.linkId = config.linkId
              state.phase = 'send-instruction'
              state.toolCalls.push('send-instruction')
              yield* toolCallChunks('session_remote_send', {
                link_id: config.linkId,
                message: texts.instruction,
              }, `managed-restart-instruction-${Date.now()}`)
              return
            }
          }
          if (state.phase === 'connect') {
            if (lastTool === undefined) {
              state.toolCalls.push('connect')
              state.connectAttempts = 1
              yield* toolCallChunks('session_remote_connect', {
                host,
                target_session: targetSession,
                allow_resume: true,
              }, `managed-connect-${Date.now()}`)
              return
            }
            const linkId = jsonFieldFromTool(lastTool, 'link_id')
            if (linkId === null) {
              recordError('connect', new Error(state.lastToolText ?? 'no link_id in connect result'))
              yield* finalTextChunks('initiator connect failed')
              return
            }
            if (state.connectAttempts === 1 && config.repeatConnect === true) {
              state.firstLinkId = linkId
              state.connectAttempts = 2
              state.toolCalls.push('connect-again')
              yield* toolCallChunks('session_remote_connect', {
                host,
                target_session: targetSession,
                allow_resume: true,
              }, `managed-reconnect-${Date.now()}`)
              return
            }
            if (state.firstLinkId !== null && linkId !== state.firstLinkId) {
              recordError('connect-idempotence', new Error('repeated connect returned a different link id'))
              yield* finalTextChunks('initiator repeat connect failed')
              return
            }
            state.linkId = linkId
            state.phase = 'send-instruction'
            state.toolCalls.push('send-instruction')
            yield* toolCallChunks('session_remote_send', {
              link_id: linkId,
              message: texts.instruction,
            }, `managed-instruction-${Date.now()}`)
            return
          }
          if (state.phase === 'send-instruction') {
            const receipt = jsonFieldFromTool(lastTool, 'message_id')
            if (receipt === null) {
              recordError('instruction', new Error(state.lastToolText ?? 'missing instruction message_id'))
              yield* finalTextChunks('initiator instruction failed')
              return
            }
            state.instructionReceipt = receipt
            state.phase = 'await-reply'
          } else if (state.phase === 'await-reply') {
            if (state.inbound[markers.reply] !== undefined) {
              state.phase = 'send-closing'
              state.toolCalls.push('send-closing')
              yield* toolCallChunks('session_remote_send', {
                link_id: state.linkId,
                message: texts.closing,
              }, `managed-closing-${Date.now()}`)
              return
            }
          } else if (state.phase === 'send-closing') {
            const receipt = jsonFieldFromTool(lastTool, 'message_id')
            if (receipt === null) {
              recordError('closing', new Error(state.lastToolText ?? 'missing closing message_id'))
              yield* finalTextChunks('initiator closing failed')
              return
            }
            state.acceptanceReceipt = receipt
            state.phase = 'done'
            state.completed = true
          }
          yield* finalTextChunks(state.completed ? 'initiator generic loop complete' : 'initiator waiting')
          return
        }
        recordInbound(messages, [
          { marker: markers.instruction, senderId: config.peerSessionId },
          { marker: markers.closing, senderId: config.peerSessionId },
        ])
        if (state.phase === 'await-first-text') {
          const observed = state.inbound[markers.instruction]
          if (observed !== undefined) {
            const match = /^link:\s*([A-Za-z0-9._:@-]+)\s*$/m.exec(observed.text)
            if (match === null) {
              recordError('inbound-header', new Error('link id missing from inbound header'))
              yield* finalTextChunks('remote lane could not parse header')
              return
            }
            state.linkId = match[1]
            state.phase = 'reply-sent'
            state.toolCalls.push('send-reply')
            yield* toolCallChunks('session_remote_send', {
              link_id: state.linkId,
              message: texts.reply,
            }, `managed-reply-${Date.now()}`)
            return
          }
        } else if (state.phase === 'reply-sent') {
          const receipt = jsonFieldFromTool(lastTool, 'message_id')
          if (receipt === null) {
            recordError('reply', new Error(state.lastToolText ?? 'missing reply message_id'))
            yield* finalTextChunks('remote lane reply failed')
            return
          }
          state.handoffReceipt = receipt
          state.phase = 'await-closing'
        } else if (state.phase === 'await-closing') {
          if (state.inbound[markers.closing] !== undefined && state.handoffReceipt !== null) {
            state.completed = true
            state.phase = 'done'
          }
        }
        yield* finalTextChunks(state.completed ? 'remote lane generic loop complete' : 'remote lane waiting')
      } catch (error) {
        recordError('model-stream', error)
        yield* finalTextChunks('acceptance: model error')
      }
    })()
  }

  const adapter = {
    providerInfo(provider) { return { id: provider, name: 'Generic Session acceptance deterministic model' } },
    providerRetryPolicy() { return undefined },
    async listModels(provider) { return [{ provider, id: MODEL, name: 'Generic Session acceptance deterministic model' }] },
    async resolveModel(provider, model) { return { provider, id: model, name: model } },
    async prepareCall(provider, model) {
      return { model: { provider, id: model, name: model }, stream: options => adapterStream(options) }
    },
  }
  try {
    ctx.llm.registerAdapter([PROVIDER], adapter)
  } catch (error) {
    recordError('register-adapter', error)
  }

  async function createAgent() {
    const started = Date.now()
    let lastError
    while (Date.now() - started < 30_000) {
      try {
        if (config.resume === true) {
          return await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: PROVIDER, model: MODEL } })
        }
        return await ctx.agents.create({ sessionId, agentOptions: { provider: PROVIDER, model: MODEL } })
      } catch (error) {
        lastError = error
        const message = error instanceof Error ? error.message : String(error)
        if (!message.includes('no agent factory registered')) throw error
        await delay(200)
      }
    }
    throw lastError ?? new Error('agent factory did not become available')
  }

  async function drive() {
    try {
      agent = await createAgent()
      state.origin = agent.agent.session.header.origin ?? null
      const deadline = Date.now() + 12_000
      let ready = false
      while (Date.now() < deadline && status.error === null) {
        const candidate = ctx.tools.getAll().map(tool => tool.name)
        status.toolsVisible = TOOL_NAMES.every(name => candidate.includes(name))
        try {
          const skills = await ctx.skills.list({})
          status.skillVisible = skills.some(skill => skill.name === SKILL_NAME)
        } catch {
          status.skillVisible = false
        }
        ready = status.toolsVisible && status.skillVisible
        if (ready) break
        await delay(50)
      }
      if (!ready) throw new Error('managed generic communication tools or skill were not visible before timeout')
      writeStatus()
      if (lane === 'initiator') {
        agent.agent.followup({
          id: `managed-initiator-initial-${Date.now()}`,
          role: 'user',
          content: [{ type: 'text', text: `Connect to the Session on ${host}, then exchange the plain-text notes.` }],
          source: { kind: 'user' },
        })
      }
      const started = Date.now()
      while (Date.now() - started < 50_000 && status.error === null) {
        if (state.completed) break
        await delay(100)
      }
      if (status.error !== null) return
      if (!state.completed) throw new Error(`managed generic flow did not complete: ${JSON.stringify(state)}`)
      await agent.agent.whenIdle()
      status.done = true
      writeStatus()
    } catch (error) {
      recordError('scenario', error)
    }
  }

  const timer = setInterval(writeStatus, 250)
  timer.unref?.()
  ctx.effect(() => () => {
    disposed = true
    clearInterval(timer)
  }, 'review-managed-session-driver lifecycle')
  void drive()
}
