// Isolated plugin-manager lifecycle acceptance driver. It uses a deterministic
// Agent to call the real plugin_manager tool; an external harness checks ports
// at the two gated checkpoints.
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const name = 'review-collab-pm-acceptance'
export const inject = ['llm', 'agents', 'tools', 'skills']

const PROVIDER = 'review-pm-acceptance'
const MODEL = 'deterministic-v1'
const SKILL = 'review-execution-collaboration'
const COLLAB_TOOLS = [
  'session_remote_connect', 'session_remote_send', 'session_remote_retry',
  'session_remote_status', 'session_remote_remove',
]

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const textOf = content => Array.isArray(content)
  ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
  : ''

function stringsOf(value, output = []) {
  if (typeof value === 'string') output.push(value)
  else if (Array.isArray(value)) for (const item of value) stringsOf(item, output)
  else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) stringsOf(item, output)
  return output
}

function parseJsonFromMessage(message) {
  for (const text of stringsOf(message?.content)) {
    const trimmed = text.trim()
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object') return parsed
    } catch {
      // Try the other rendered text segments.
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
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: toolName, arguments: argumentsText } }
    yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  })()
}

export async function apply(ctx) {
  const configPath = process.env.REVIEW_PM_ACCEPTANCE_CONFIG
  if (typeof configPath !== 'string' || configPath.length === 0) {
    throw new Error('REVIEW_PM_ACCEPTANCE_CONFIG is required for the plugin-manager acceptance driver')
  }
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const { sessionId, statusPath, targetBundle, gates } = config
  mkdirSync(dirname(statusPath), { recursive: true })

  let disposed = false
  let agent
  let stage = 0
  const status = {
    done: false,
    error: null,
    agentCreated: false,
    checkpoint: null,
    bundleListed: false,
    disableResult: null,
    disabledToolsAbsent: false,
    disabledSkillAbsent: false,
    disabledNativeMessageAbsent: false,
    enableResult: null,
    enabledToolsVisible: false,
    enabledSkillVisible: false,
    enabledNativeMessageVisible: false,
    removeResult: null,
    removedToolsAbsent: false,
    removedSkillAbsent: false,
    removedNativeMessageAbsent: false,
  }
  const writeStatus = () => {
    if (!disposed) {
      try { writeJsonAtomic(statusPath, status) } catch { /* next write */ }
    }
  }
  const recordError = (stageName, error) => {
    status.error = `${stageName}: ${error instanceof Error ? error.message : String(error)}`
    writeStatus()
  }
  const collabToolsVisible = () => COLLAB_TOOLS.every(name => ctx.tools.getAll().some(tool => tool.name === name))
  const nativeMessageVisible = () => agent !== undefined && ctx.tools.get('session_send_message', agent) !== undefined
  const skillVisible = async () => {
    try {
      const skills = await ctx.skills.list({})
      if (!skills.some(skill => skill.name === SKILL)) return false
      const skill = await ctx.skills.get(SKILL)
      return skill?.content?.includes('session_send_message') === true
    } catch {
      return false
    }
  }
  async function waitFor(predicate, timeoutMs, label) {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      if (await predicate()) return true
      await delay(100)
    }
    throw new Error(`timed out waiting for ${label}`)
  }
  async function waitForGate(path) {
    await waitFor(() => existsSync(path), 25_000, `external gate ${path.slice(path.lastIndexOf('/') + 1)}`)
  }
  function summarizeResult(result) {
    if (result === null || typeof result !== 'object') return null
    return {
      application: result.application ?? null,
      restartReason: result.restartReason ?? null,
      code: result.error?.code ?? null,
    }
  }

  function adapterStream(options) {
    return (async function* () {
      try {
        if (options.purpose !== undefined) {
          yield* finalTextChunks('pm helper: auxiliary model request')
          return
        }
        if (options.sessionId !== sessionId) {
          yield* finalTextChunks('pm helper: unrelated Session')
          return
        }
        const messages = Array.isArray(options.messages) ? options.messages : []
        const toolMessages = messages.filter(message => message.role === 'tool')
        const lastResult = parseJsonFromMessage(toolMessages.at(-1))
        if (stage === 0) {
          stage = 1
          yield* toolCallChunks('plugin_manager', { action: 'list_bundles', limit: 100 }, `pm-${stage}-${Date.now()}`)
          return
        }
        if (stage === 1) {
          status.bundleListed = JSON.stringify(lastResult ?? {}).includes(targetBundle)
          writeStatus()
          stage = 2
          yield* toolCallChunks('plugin_manager', { action: 'set_bundle', target: targetBundle, enabled: false }, `pm-${stage}-${Date.now()}`)
          return
        }
        if (stage === 2) {
          status.disableResult = summarizeResult(lastResult)
          await waitFor(async () => !collabToolsVisible() && !nativeMessageVisible() && !(await skillVisible()), 15_000, 'collaboration tools, native messaging and skill disappearance')
          status.disabledToolsAbsent = !collabToolsVisible()
          status.disabledSkillAbsent = !(await skillVisible())
          status.disabledNativeMessageAbsent = !nativeMessageVisible()
          status.checkpoint = 'disabled'
          writeStatus()
          await waitForGate(gates.disabled)
          status.checkpoint = null
          stage = 3
          yield* toolCallChunks('plugin_manager', { action: 'set_bundle', target: targetBundle, enabled: true }, `pm-${stage}-${Date.now()}`)
          return
        }
        if (stage === 3) {
          status.enableResult = summarizeResult(lastResult)
          await waitFor(async () => collabToolsVisible() && nativeMessageVisible() && await skillVisible(), 15_000, 'collaboration tools, native messaging and skill restoration')
          status.enabledToolsVisible = collabToolsVisible()
          status.enabledSkillVisible = await skillVisible()
          status.enabledNativeMessageVisible = nativeMessageVisible()
          status.checkpoint = 'enabled'
          writeStatus()
          await waitForGate(gates.enabled)
          status.checkpoint = null
          stage = 5
          yield* toolCallChunks('plugin_manager', { action: 'remove_bundle', target: targetBundle }, `pm-${stage}-${Date.now()}`)
          return
        }
        if (stage === 5) {
          status.removeResult = summarizeResult(lastResult)
          await waitFor(async () => !collabToolsVisible() && !nativeMessageVisible() && !(await skillVisible()), 15_000, 'collaboration tools, native messaging and skill removal')
          status.removedToolsAbsent = !collabToolsVisible()
          status.removedSkillAbsent = !(await skillVisible())
          status.removedNativeMessageAbsent = !nativeMessageVisible()
          status.done = true
          writeStatus()
          stage = 6
          yield* finalTextChunks('plugin-manager acceptance complete')
          return
        }
        yield* finalTextChunks('plugin-manager acceptance idle')
      } catch (error) {
        recordError('model-stream', error)
        yield* finalTextChunks('plugin-manager acceptance error')
      }
    })()
  }

  const adapter = {
    providerInfo(provider) { return { id: provider, name: 'Plugin-manager acceptance deterministic model' } },
    providerRetryPolicy() { return undefined },
    async listModels(provider) { return [{ provider, id: MODEL, name: 'Plugin-manager acceptance deterministic model' }] },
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

  async function drive() {
    try {
      const started = Date.now()
      let lastError
      while (Date.now() - started < 30_000) {
        try {
          agent = (await ctx.agents.create({ sessionId, agentOptions: { provider: PROVIDER, model: MODEL } })).agent
          break
        } catch (error) {
          lastError = error
          if (!(error instanceof Error && error.message.includes('no agent factory registered'))) throw error
          await delay(200)
        }
      }
      if (agent === undefined) throw lastError ?? new Error('agent factory did not become available')
      status.agentCreated = true
      writeStatus()
      await waitFor(async () => ctx.tools.get('plugin_manager', agent) !== undefined
        && ctx.tools.get('session_remote_send', agent) !== undefined
        && await skillVisible(), 20_000, 'plugin_manager, collaboration tools and skill readiness')
      agent.followup({
        id: `pm-acceptance-start-${Date.now()}`,
        role: 'user',
        content: [{ type: 'text', text: 'Run the isolated plugin-manager lifecycle acceptance now.' }],
        source: { kind: 'user' },
      })
    } catch (error) {
      recordError('drive', error)
    }
  }

  const timer = setInterval(writeStatus, 300)
  timer.unref?.()
  ctx.effect(() => () => {
    disposed = true
    clearInterval(timer)
  }, 'review-collab-pm-acceptance lifecycle')
  void drive()
}
