// Isolated local-collaboration acceptance helper. It registers a deterministic,
// keyless model route, creates two ordinary Sessions in one DSH Web host, and
// drives their built-in session_send_message calls through a full review loop.
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const name = 'review-collab-local-acceptance'
export const inject = ['llm', 'agents', 'tools', 'skills']

const PROVIDER = 'review-local-acceptance'
const MODEL = 'deterministic-v1'
const SKILL_NAME = 'review-execution-collaboration'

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

function messageIdFromToolMessage(message) {
  const text = allStrings(message.content).join('\n')
  const plain = /"message_id"\s*:\s*"([^"]+)"/.exec(text)
  if (plain !== null) return plain[1]
  const escaped = /\\"message_id\\"\s*:\s*\\"([^"\\]+)\\"/.exec(JSON.stringify(message.content))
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
      // Best-effort cleanup after the fallback write.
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
    yield {
      type: 'tool-call-delta',
      index: 0,
      id: callId,
      name: toolName,
      argumentsDelta: argumentsText,
    }
    yield {
      type: 'block-end',
      index: 0,
      block: {
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: argumentsText,
      },
    }
    yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  })()
}

export async function apply(ctx) {
  const configPath = process.env.REVIEW_LOCAL_ACCEPTANCE_CONFIG
  if (typeof configPath !== 'string' || configPath.length === 0) {
    throw new Error('REVIEW_LOCAL_ACCEPTANCE_CONFIG is required for the local acceptance driver')
  }
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const { reviewerSessionId, implementerSessionId, statusPath, texts, markers } = config
  mkdirSync(dirname(statusPath), { recursive: true })

  let disposed = false
  let reviewer
  let implementer
  const reviewerState = {
    sessionId: reviewerSessionId,
    origin: null,
    modelCalls: 0,
    sentInstruction: false,
    toolResultIds: [],
    lastToolText: null,
    lastToolError: null,
    instructionReceipt: null,
    acceptanceReceipt: null,
    inbound: {},
    handoffObserved: false,
    sentAcceptance: false,
    completed: false,
  }
  const implementerState = {
    sessionId: implementerSessionId,
    origin: null,
    modelCalls: 0,
    firstCallHadInstruction: null,
    toolResultIds: [],
    handoffReceipt: null,
    inbound: {},
    instructionObserved: false,
    acceptanceObserved: false,
    sentHandoff: false,
    completed: false,
  }
  const status = {
    done: false,
    error: null,
    sessionSendMessageVisible: false,
    sessionSendMessageForReviewer: false,
    sessionSendMessageForImplementer: false,
    skillVisible: false,
    skillBodyVisible: false,
    reviewer: reviewerState,
    implementer: implementerState,
  }

  function recordError(stage, error) {
    status.error = `${stage}: ${error instanceof Error ? error.message : String(error)}`
    writeStatus()
  }

  function writeStatus() {
    if (disposed) return
    try {
      writeJsonAtomic(statusPath, status)
    } catch {
      // A later status refresh may succeed.
    }
  }

  function recordInbound(role, messages, expected) {
    const state = role === 'reviewer' ? reviewerState : implementerState
    const userMessages = Array.isArray(messages) ? messages.filter(message => message.role === 'user') : []
    for (const item of expected) {
      const matched = userMessages.find(message => textOf(message.content).includes(item.marker))
      if (matched === undefined) continue
      const text = textOf(matched.content)
      const source = matched.source ?? null
      const prefix = `Session ${item.senderId} sent a message:`
      state.inbound[item.marker] = {
        text,
        senderPrefixOk: text.startsWith(prefix) && /\s/.test(text.charAt(prefix.length)),
        sourceKind: source?.kind ?? null,
        senderSessionId: source?.senderSessionId ?? null,
        senderSessionIdOk: source?.senderSessionId === item.senderId,
      }
    }
  }

  function recordToolReceipts(role, messages) {
    const state = role === 'reviewer' ? reviewerState : implementerState
    const ids = []
    for (const message of Array.isArray(messages) ? messages : []) {
      if (message.role !== 'tool') continue
      const id = messageIdFromToolMessage(message)
      if (id !== null) ids.push(id)
    }
    state.toolResultIds = ids
    if (role === 'reviewer') {
      if (ids[0] !== undefined && state.instructionReceipt === null) state.instructionReceipt = ids[0]
      if (ids[1] !== undefined && state.acceptanceReceipt === null) state.acceptanceReceipt = ids[1]
    } else if (ids[0] !== undefined && state.handoffReceipt === null) {
      state.handoffReceipt = ids[0]
    }
  }

  function adapterStream(options) {
    return (async function* () {
      try {
        if (options.purpose !== undefined) {
          yield* finalTextChunks('acceptance: auxiliary model request')
          return
        }
        const sessionId = options.sessionId
        if (sessionId === reviewerSessionId) {
          reviewerState.modelCalls += 1
          recordInbound('reviewer', options.messages, [
            { marker: markers.handoff, senderId: implementerSessionId },
          ])
          recordToolReceipts('reviewer', options.messages)
          const reviewerTools = Array.isArray(options.messages)
            ? options.messages.filter(message => message.role === 'tool')
            : []
          if (reviewerTools.length > 0) {
            const toolText = allStrings(reviewerTools.at(-1).content).join('\n')
            reviewerState.lastToolText = toolText.slice(0, 1000)
            if (reviewerState.sentInstruction && reviewerState.instructionReceipt === null
              && toolText.includes('Error:') && reviewerState.lastToolError === null) {
              reviewerState.lastToolError = toolText.slice(0, 500)
              recordError('session_send_message', new Error(reviewerState.lastToolError))
            }
          }
          if (!reviewerState.sentInstruction) {
            reviewerState.sentInstruction = true
            yield* toolCallChunks('session_send_message', {
              session_id: implementerSessionId,
              message: texts.instruction,
            }, `local-reviewer-instruction-${Date.now()}`)
            return
          }
          if (reviewerState.inbound[markers.handoff] !== undefined) {
            reviewerState.handoffObserved = true
          }
          if (reviewerState.handoffObserved && !reviewerState.sentAcceptance) {
            reviewerState.sentAcceptance = true
            yield* toolCallChunks('session_send_message', {
              session_id: implementerSessionId,
              message: texts.acceptance,
            }, `local-reviewer-acceptance-${Date.now()}`)
            return
          }
          if (reviewerState.sentAcceptance && reviewerState.acceptanceReceipt !== null) {
            reviewerState.completed = true
          }
          yield* finalTextChunks('reviewer local acceptance turn complete')
          return
        }
        if (sessionId === implementerSessionId) {
          implementerState.modelCalls += 1
          recordInbound('implementer', options.messages, [
            { marker: markers.instruction, senderId: reviewerSessionId },
            { marker: markers.acceptance, senderId: reviewerSessionId },
          ])
          recordToolReceipts('implementer', options.messages)
          const hasInstruction = implementerState.inbound[markers.instruction] !== undefined
          if (implementerState.firstCallHadInstruction === null) {
            implementerState.firstCallHadInstruction = hasInstruction
          }
          implementerState.instructionObserved = hasInstruction
          if (implementerState.inbound[markers.acceptance] !== undefined) {
            implementerState.acceptanceObserved = true
          }
          if (hasInstruction && !implementerState.sentHandoff) {
            implementerState.sentHandoff = true
            yield* toolCallChunks('session_send_message', {
              session_id: reviewerSessionId,
              message: texts.handoff,
            }, `local-implementer-handoff-${Date.now()}`)
            return
          }
          if (implementerState.acceptanceObserved && implementerState.handoffReceipt !== null) {
            implementerState.completed = true
          }
          yield* finalTextChunks('implementer local acceptance turn complete')
          return
        }
        yield* finalTextChunks('acceptance: unrelated Session')
      } catch (error) {
        recordError('model-stream', error)
        yield* finalTextChunks('acceptance: model error')
      }
    })()
  }

  const adapter = {
    providerInfo(provider) {
      return { id: provider, name: 'Local acceptance deterministic model' }
    },
    providerRetryPolicy() {
      return undefined
    },
    async listModels(provider) {
      return [{ provider, id: MODEL, name: 'Local acceptance deterministic model' }]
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

  async function createAgent(sessionId) {
    const started = Date.now()
    let lastError
    while (Date.now() - started < 30_000) {
      try {
        return await ctx.agents.create({
          sessionId,
          agentOptions: { provider: PROVIDER, model: MODEL },
        })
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
      reviewer = await createAgent(reviewerSessionId)
      implementer = await createAgent(implementerSessionId)
      reviewerState.origin = reviewer.agent.session.header.origin ?? null
      implementerState.origin = implementer.agent.session.header.origin ?? null
      const readinessDeadline = Date.now() + 10_000
      let ready = false
      while (Date.now() < readinessDeadline && status.error === null) {
        status.sessionSendMessageVisible = ctx.tools.getAll().some(tool => tool.name === 'session_send_message')
        status.sessionSendMessageForReviewer = ctx.tools.get('session_send_message', reviewer.agent) !== undefined
        status.sessionSendMessageForImplementer = ctx.tools.get('session_send_message', implementer.agent) !== undefined
        try {
          const skills = await ctx.skills.list({})
          status.skillVisible = skills.some(skill => skill.name === SKILL_NAME)
          if (status.skillVisible) {
            const skill = await ctx.skills.get(SKILL_NAME)
            status.skillBodyVisible = skill?.content?.includes('session_send_message') === true
          }
        } catch {
          status.skillVisible = false
          status.skillBodyVisible = false
        }
        ready = status.sessionSendMessageVisible && status.sessionSendMessageForReviewer
          && status.sessionSendMessageForImplementer && status.skillVisible && status.skillBodyVisible
        if (ready) break
        await delay(50)
      }
      if (!ready) writeStatus()
      if (status.error !== null) return
      if (!ready) {
        throw new Error(`isolated host capabilities were not ready before timeout: sessionSendMessage(global/reviewer/implementer)=${status.sessionSendMessageVisible}/${status.sessionSendMessageForReviewer}/${status.sessionSendMessageForImplementer} skillVisible=${status.skillVisible} skillBodyVisible=${status.skillBodyVisible}`)
      }
      writeStatus()
      reviewer.agent.followup({
        id: `local-reviewer-initial-${Date.now()}`,
        role: 'user',
        content: [{ type: 'text', text: 'Begin the local review-execution collaboration and send the instruction.' }],
        source: { kind: 'user' },
      })
      const started = Date.now()
      while (Date.now() - started < 40_000 && status.error === null) {
        if (reviewerState.completed && implementerState.completed) break
        await delay(100)
      }
      if (status.error !== null) return
      if (!reviewerState.completed || !implementerState.completed) {
        throw new Error(`local review-execution flow did not complete before timeout: reviewer=${JSON.stringify({
          modelCalls: reviewerState.modelCalls,
          sentInstruction: reviewerState.sentInstruction,
          inbound: Object.keys(reviewerState.inbound),
          handoffObserved: reviewerState.handoffObserved,
          sentAcceptance: reviewerState.sentAcceptance,
          completed: reviewerState.completed,
          toolResultIds: reviewerState.toolResultIds,
          lastToolText: reviewerState.lastToolText,
          visibleForReviewer: status.sessionSendMessageForReviewer,
          visibleForImplementer: status.sessionSendMessageForImplementer,
        })} implementer=${JSON.stringify({
          modelCalls: implementerState.modelCalls,
          sentHandoff: implementerState.sentHandoff,
          inbound: Object.keys(implementerState.inbound),
          completed: implementerState.completed,
          toolResultIds: implementerState.toolResultIds,
        })}`)
      }
      await Promise.all([reviewer.agent.whenIdle(), implementer.agent.whenIdle()])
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
  }, 'review-collab-local-acceptance lifecycle')
  void drive()
}
