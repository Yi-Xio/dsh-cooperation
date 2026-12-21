// Isolated acceptance helper. Two ordinary Sessions are created before the
// collaboration bundle is installed; the first Session then calls the real
// plugin_manager install_bundle tool and immediately uses the newly enabled
// built-in session_send_message tool in the same turn.
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const name = 'existing-session-install-acceptance'
export const inject = ['llm', 'agents', 'tools']

const PROVIDER = 'existing-session-install-acceptance'
const MODEL = 'deterministic-v1'
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

function stringsOf(value, output = []) {
  if (typeof value === 'string') output.push(value)
  else if (Array.isArray(value)) for (const item of value) stringsOf(item, output)
  else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) stringsOf(item, output)
  return output
}

function parseJsonFromToolMessage(message) {
  for (const text of stringsOf(message?.content)) {
    const trimmed = text.trim()
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object') return parsed
    } catch {
      // Try another content segment.
    }
  }
  return null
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
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: callId, name: toolName, arguments: argumentsText },
    }
    yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  })()
}

function summarizeInstall(value) {
  return {
    changed: value?.changed ?? null,
    application: value?.application ?? null,
    bundle: value?.bundle ?? null,
    version: value?.version ?? null,
    restartReason: value?.restartReason ?? null,
    nextStep: value?.nextStep ?? null,
    error: value?.error === undefined ? null : {
      code: value.error?.code ?? null,
      message: value.error?.message ?? null,
    },
  }
}

export async function apply(ctx) {
  const configPath = process.env.REVIEW_EXISTING_INSTALL_CONFIG
  if (typeof configPath !== 'string' || configPath.length === 0) {
    throw new Error('REVIEW_EXISTING_INSTALL_CONFIG is required')
  }
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const { sessionA, sessionB, installTarget, statusPath, marker } = config
  mkdirSync(dirname(statusPath), { recursive: true })

  let disposed = false
  let agentA
  let agentB
  let installRequested = false
  let awaitingSendResult = false
  const status = {
    done: false,
    error: null,
    baseline: null,
    installResult: null,
    afterInstall: null,
    aModelRequests: [],
    bModelRequests: [],
    aSendAttempted: false,
    aSendSucceeded: false,
    aSendMessageId: null,
    bReceived: false,
  }
  const writeStatus = () => {
    if (disposed) return
    try { writeJsonAtomic(statusPath, status) } catch { /* a later refresh may succeed */ }
  }
  const recordError = (stage, error) => {
    status.error = `${stage}: ${error instanceof Error ? error.message : String(error)}`
    writeStatus()
  }
  const toolNamesOf = options => (Array.isArray(options.tools) ? options.tools.map(tool => tool?.name).filter(Boolean) : [])
  function visibility() {
    return {
      globalNativeMessage: ctx.tools.getAll().some(tool => tool.name === 'session_send_message'),
      existingANativeMessage: agentA === undefined ? null : ctx.tools.get('session_send_message', agentA) !== undefined,
      existingBNativeMessage: agentB === undefined ? null : ctx.tools.get('session_send_message', agentB) !== undefined,
      existingARemoteSend: agentA === undefined ? null : ctx.tools.get('session_remote_send', agentA) !== undefined,
    }
  }

  function adapterStream(options) {
    return (async function* () {
      try {
        if (options.purpose !== undefined) {
          yield* finalTextChunks('auxiliary model request')
          return
        }
        const names = toolNamesOf(options)
        const messages = Array.isArray(options.messages) ? options.messages : []
        const toolMessages = messages.filter(message => message.role === 'tool')
        const lastTool = toolMessages.at(-1)
        const userTexts = messages.filter(message => message.role === 'user').map(message => stringsOf(message.content).join('\n'))
        if (options.sessionId === sessionA) {
          status.aModelRequests.push({
            at: new Date().toISOString(),
            tools: names,
            includesNativeMessage: names.includes('session_send_message'),
          })
          writeStatus()
          if (!installRequested) {
            installRequested = true
            yield* toolCallChunks('plugin_manager', {
              action: 'install_bundle',
              target: installTarget,
            }, `existing-install-${Date.now()}`)
            return
          }
          if (status.installResult === null && lastTool !== undefined) {
            status.installResultAt = new Date().toISOString()
            status.installResult = summarizeInstall(parseJsonFromToolMessage(lastTool))
            status.afterInstall = {
              at: new Date().toISOString(),
              modelRequestTools: names,
              includesNativeMessageInRequest: names.includes('session_send_message'),
              ...visibility(),
            }
            writeStatus()
            if (names.includes('session_send_message')) {
              status.aSendAttempted = true
              awaitingSendResult = true
              status.awaitingSendResult = true
              writeStatus()
              yield* toolCallChunks('session_send_message', {
                session_id: sessionB,
                message: marker,
              }, `existing-native-send-${Date.now()}`)
              return
            }
            status.missingNativeToolAfterInstall = true
            writeStatus()
            yield* finalTextChunks('native tool was absent from the model request after install')
            return
          }
          if (awaitingSendResult) {
            awaitingSendResult = false
            status.awaitingSendResult = false
            const raw = stringsOf(lastTool?.content).join('\n')
            status.aSendMessageId = /"message_id"\s*:\s*"([^"]+)"/.exec(raw)?.[1] ?? null
            status.aSendSucceeded = status.aSendMessageId !== null
            status.aSendResultAt = new Date().toISOString()
            status.afterSendVisibility = visibility()
            writeStatus()
            yield* finalTextChunks('native send attempt completed')
            return
          }
          yield* finalTextChunks('existing Session A idle')
          return
        }
        if (options.sessionId === sessionB) {
          status.bModelRequests.push({
            at: new Date().toISOString(),
            tools: names,
            includesNativeMessage: names.includes('session_send_message'),
            receivedMarker: userTexts.some(text => text.includes(marker)),
          })
          writeStatus()
          if (userTexts.some(text => text.includes(marker))) {
            status.bReceived = true
            status.bReceivedAt = new Date().toISOString()
            status.bAfterReceiveVisibility = visibility()
            writeStatus()
          }
          yield* finalTextChunks('existing Session B observed the native message')
          return
        }
        yield* finalTextChunks('unrelated Session')
      } catch (error) {
        recordError('model-stream', error)
        yield* finalTextChunks('model error')
      }
    })()
  }

  const adapter = {
    providerInfo(provider) { return { id: provider, name: 'Existing-session install deterministic model' } },
    providerRetryPolicy() { return undefined },
    async listModels(provider) { return [{ provider, id: MODEL, name: 'Existing-session install deterministic model' }] },
    async resolveModel(provider, model) { return { provider, id: model, name: model } },
    async prepareCall(provider, model) {
      return { model: { provider, id: model, name: model }, stream: options => adapterStream(options) }
    },
  }
  try { ctx.llm.registerAdapter([PROVIDER], adapter) } catch (error) { recordError('register-adapter', error) }

  async function createAgent(sessionId) {
    const started = Date.now()
    let lastError
    while (Date.now() - started < 30_000) {
      try {
        return await ctx.agents.create({ sessionId, agentOptions: { provider: PROVIDER, model: MODEL } })
      } catch (error) {
        lastError = error
        if (!(error instanceof Error) || !error.message.includes('no agent factory registered')) throw error
        await delay(200)
      }
    }
    throw lastError ?? new Error('agent factory did not become available')
  }

  async function drive() {
    try {
      agentA = (await createAgent(sessionA)).agent
      agentB = (await createAgent(sessionB)).agent
      const waitStarted = Date.now()
      while (Date.now() - waitStarted < 20_000 && ctx.tools.get('plugin_manager', agentA) === undefined) await delay(100)
      status.agentsCreatedAt = new Date().toISOString()
      status.baseline = visibility()
      writeStatus()
      agentA.followup({
        id: `existing-install-request-${Date.now()}`,
        role: 'user',
        content: [{ type: 'text', text: 'Install the collaboration bundle now.' }],
        source: { kind: 'user' },
      })
      const deadline = Date.now() + 55_000
      while (Date.now() < deadline && status.error === null) {
        if (status.aSendSucceeded && status.bReceived) {
          status.done = true
          status.completedAt = new Date().toISOString()
          status.finalVisibility = visibility()
          break
        }
        if (status.missingNativeToolAfterInstall || (status.aSendAttempted && !status.awaitingSendResult && !status.aSendSucceeded)) break
        await delay(80)
      }
      writeStatus()
    } catch (error) {
      recordError('drive', error)
    }
  }

  const timer = setInterval(writeStatus, 250)
  timer.unref?.()
  ctx.effect(() => () => {
    disposed = true
    clearInterval(timer)
  }, 'existing-session-install acceptance lifecycle')
  void drive()
}
