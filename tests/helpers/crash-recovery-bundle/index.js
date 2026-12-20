// Isolated crash-recovery driver. Real DSH agents call the generic automatic
// transport tools through a keyless deterministic model route. The initiator
// first connects, then sends plain text while the test drops the reply after
// target delivery and force-kills the host. A restarted host must recover the
// in-flight record as unknown and only deduplicate on explicit retry.
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const name = 'review-collab-crash-recovery'
export const inject = ['llm', 'agents', 'tools']

const PROVIDER = 'review-crash-recovery'
const MODEL = 'deterministic-v1'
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

function stringsOf(value, output = []) {
  if (typeof value === 'string') output.push(value)
  else if (Array.isArray(value)) for (const item of value) stringsOf(item, output)
  else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) stringsOf(item, output)
  return output
}

function parseObject(message) {
  for (const text of stringsOf(message?.content)) {
    try {
      const parsed = JSON.parse(text.trim())
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      // Continue searching other rendered text segments.
    }
  }
  return null
}

function parseToolResult(message) {
  for (const text of stringsOf(message?.content)) {
    try {
      const parsed = JSON.parse(text.trim())
      if (parsed !== null && typeof parsed === 'object' && typeof parsed.status === 'string') return parsed
    } catch {
      // Continue searching other rendered text segments.
    }
  }
  return null
}

function writeJsonAtomic(path, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temp, text)
  try {
    renameSync(temp, path)
  } catch {
    writeFileSync(path, text)
    try { unlinkSync(temp) } catch { /* fallback already wrote destination */ }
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
  const configPath = process.env.REVIEW_CRASH_RECOVERY_CONFIG
  if (typeof configPath !== 'string' || configPath.length === 0) {
    throw new Error('REVIEW_CRASH_RECOVERY_CONFIG is required for the crash-recovery driver')
  }
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const { lane, phase, sessionId, statusPath, marker } = config
  mkdirSync(dirname(statusPath), { recursive: true })

  let disposed = false
  const status = {
    lane,
    phase,
    sessionId,
    agentCreated: false,
    origin: null,
    modelCalls: 0,
    followupStarted: false,
    connectIssued: false,
    linkId: null,
    sendIssued: false,
    retryIssued: false,
    triggerObserved: false,
    done: false,
    error: null,
    received: [],
    toolResult: null,
    lastToolText: null,
  }

  function writeStatus() {
    if (disposed) return
    try { writeJsonAtomic(statusPath, status) } catch { /* periodic refresh may succeed */ }
  }

  function recordError(stage, error) {
    status.error = `${stage}: ${error instanceof Error ? error.message : String(error)}`
    writeStatus()
  }

  function adapterStream(options) {
    return (async function* () {
      try {
        if (options.purpose !== undefined) {
          yield* finalTextChunks('crash helper: auxiliary model request')
          return
        }
        if (options.sessionId !== sessionId) {
          yield* finalTextChunks('crash helper: unrelated Session')
          return
        }
        status.modelCalls += 1
        const messages = Array.isArray(options.messages) ? options.messages : []
        const toolMessages = messages.filter(message => message.role === 'tool')
        const lastTool = toolMessages.at(-1)
        if (lane === 'responder') {
          for (const message of messages.filter(item => item.role === 'user')) {
            const text = textOf(message.content)
            if (!text.includes(marker) || status.received.some(item => item.text === text)) continue
            status.received.push({ text, source: message.source ?? null })
          }
          writeStatus()
          yield* finalTextChunks('crash helper: responder observed delivery')
          return
        }
        if (phase === 'send') {
          if (!status.connectIssued) {
            status.connectIssued = true
            writeStatus()
            yield* toolCallChunks('session_remote_connect', {
              host: config.host,
              target_session: config.targetSession,
              allow_resume: true,
            }, `crash-connect-${Date.now()}`)
            return
          }
          if (lastTool !== undefined) status.lastToolText = stringsOf(lastTool.content).join('\n').slice(0, 1000)
          if (status.linkId === null && lastTool !== undefined) {
            const result = parseObject(lastTool)
            if (typeof result?.link_id === 'string') {
              status.linkId = result.link_id
              writeStatus()
            }
          }
          if (status.linkId !== null && !status.sendIssued) {
            status.sendIssued = true
            writeStatus()
            yield* toolCallChunks('session_remote_send', {
              link_id: status.linkId,
              message: config.messageText,
            }, `crash-send-${Date.now()}`)
            return
          }
          writeStatus()
          yield* finalTextChunks('crash helper: send turn settled')
          return
        }
        if (phase === 'retry') {
          if (!status.retryIssued) {
            status.retryIssued = true
            writeStatus()
            yield* toolCallChunks('session_remote_retry', {
              link_id: config.linkId,
              message_id: config.originalMessageId,
            }, `crash-retry-${Date.now()}`)
            return
          }
          if (lastTool !== undefined) {
            status.lastToolText = stringsOf(lastTool.content).join('\n').slice(0, 1000)
            const result = parseToolResult(lastTool)
            if (result !== null) status.toolResult = result
          }
          writeStatus()
          yield* finalTextChunks('crash helper: retry tool result observed')
          return
        }
        yield* finalTextChunks('crash helper: no configured phase work')
      } catch (error) {
        recordError('model-stream', error)
        yield* finalTextChunks('crash helper: model error')
      }
    })()
  }

  const adapter = {
    providerInfo(provider) { return { id: provider, name: 'Crash recovery deterministic model' } },
    providerRetryPolicy() { return undefined },
    async listModels(provider) { return [{ provider, id: MODEL, name: 'Crash recovery deterministic model' }] },
    async resolveModel(provider, model) { return { provider, id: model, name: model } },
    async prepareCall(provider, model) {
      return { model: { provider, id: model, name: model }, stream: options => adapterStream(options) }
    },
  }
  try { ctx.llm.registerAdapter([PROVIDER], adapter) } catch (error) { recordError('register-adapter', error) }

  async function createOrResumeAgent() {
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
      const toolStarted = Date.now()
      while (Date.now() - toolStarted < 15_000) {
        const visible = TOOL_NAMES.every(name => ctx.tools.getAll().some(tool => tool.name === name))
        if (visible) break
        await delay(100)
      }
      const handle = await createOrResumeAgent()
      status.agentCreated = true
      status.origin = handle.agent.session.header.origin ?? null
      writeStatus()
      if (lane === 'responder') return
      if (phase === 'retry' && typeof config.triggerPath === 'string' && config.triggerPath.length > 0) {
        const started = Date.now()
        while (!existsSync(config.triggerPath) && Date.now() - started < 30_000) await delay(100)
        if (!existsSync(config.triggerPath)) throw new Error('retry trigger was not provided before timeout')
        status.triggerObserved = true
        writeStatus()
      }
      handle.agent.followup({
        id: `crash-${phase}-followup-${Date.now()}`,
        role: 'user',
        content: [{ type: 'text', text: phase === 'retry' ? 'Retry the uncertain text now.' : 'Connect and send the plain text now.' }],
        source: { kind: 'user' },
      })
      status.followupStarted = true
      writeStatus()
      if (phase === 'send') return
      const started = Date.now()
      while (status.toolResult === null && Date.now() - started < 20_000) await delay(100)
      if (status.toolResult === null) {
        throw new Error(`retry tool did not return a structured result (modelCalls=${status.modelCalls}, lastTool=${status.lastToolText})`)
      }
      await handle.agent.whenIdle()
      status.done = true
      writeStatus()
    } catch (error) {
      recordError('drive', error)
    }
  }

  const timer = setInterval(writeStatus, 200)
  timer.unref?.()
  ctx.effect(() => () => {
    disposed = true
    clearInterval(timer)
  }, 'review-collab-crash-recovery lifecycle')
  void drive()
}
