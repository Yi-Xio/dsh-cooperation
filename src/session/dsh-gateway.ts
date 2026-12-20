import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-workspace'
import { renderEnvelopeHeader } from '../protocol/render.js'
import type { CollaborationEnvelope } from '../protocol/types.js'
import type {
  DeliveryFailureCode,
  DeliveryOutcome,
  DeliveryRequest,
  SessionGateway,
} from './gateway.js'

function rejected(code: DeliveryFailureCode, message: string): DeliveryOutcome {
  return { status: 'rejected', code, message }
}

function isSessionNotFound(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && (error as { code?: unknown }).code === 'SESSION_QUERY_SESSION_NOT_FOUND'
}

async function untilAborted<Value>(operation: Promise<Value>, signal: AbortSignal): Promise<Value> {
  signal.throwIfAborted()
  const aborted = Promise.withResolvers<never>()
  const onAbort = (): void => {
    aborted.reject(signal.reason)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([operation, aborted.promise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * DSH Host adapter that inspects ordinary Sessions without activating them and
 * installs accepted remote text through the native Session controller inbox path.
 */
export class DshSessionGateway implements SessionGateway {
  /** @param ctx - Host context carrying Agent, Session controller, query, and workspace services. */
  constructor(private readonly ctx: Context) {}

  /** Deliver one authenticated collaboration envelope to its configured target. */
  async deliver(request: DeliveryRequest): Promise<DeliveryOutcome> {
    const { envelope, allowResume, signal } = request
    if (signal.aborted) return rejected('PLUGIN_STOPPING', 'delivery was cancelled before target inspection')
    const targetId = envelope.target.sessionId as SessionId

    const live = this.ctx.agents.get(targetId)
    if (live !== undefined) {
      return this.deliverToAgent(live, targetId, envelope, signal)
    }

    let observation: SessionObservation
    try {
      observation = await this.ctx.sessionQuery.observeSession(targetId, {
        projectionMode: 'none',
        signal,
      })
    } catch (error) {
      if (signal.aborted) return rejected('PLUGIN_STOPPING', 'delivery was cancelled during target inspection')
      if (isSessionNotFound(error)) return rejected('TARGET_NOT_FOUND', 'target Session does not exist')
      return rejected('TARGET_UNAVAILABLE', 'target Session could not be inspected')
    }

    try {
      if (observation.header.origin === 'subagent') {
        return rejected('TARGET_SUBAGENT', 'target Session belongs to subagent routing')
      }
      if (this.isArchived(targetId)) {
        return rejected('TARGET_ARCHIVED', 'target Session is archived')
      }
      if (!allowResume) {
        return rejected('RESUME_NOT_ALLOWED', 'target Session is not loaded and resume is not authorized')
      }
    } finally {
      observation[Symbol.dispose]()
    }
    if (signal.aborted) return rejected('PLUGIN_STOPPING', 'delivery was cancelled before target activation')

    let found
    try {
      found = await untilAborted(this.ctx.sessionController.resolveAgent(targetId), signal)
    } catch {
      if (signal.aborted) return rejected('PLUGIN_STOPPING', 'delivery was cancelled during target activation')
      return rejected('TARGET_UNAVAILABLE', 'target Session could not be activated')
    }
    if (signal.aborted) return rejected('PLUGIN_STOPPING', 'delivery was cancelled before target activation')
    if ('error' in found) {
      switch (found.error.code) {
        case 'session/not-found':
          return rejected('TARGET_NOT_FOUND', 'target Session does not exist')
        case 'session/agent-busy':
          return rejected('TARGET_SUBAGENT', 'target Session belongs to subagent routing')
        case 'session/writer-held':
          return rejected('TARGET_WRITER_HELD', 'target Session is owned by another process')
        default:
          return rejected('TARGET_UNAVAILABLE', 'target Session could not be activated')
      }
    }
    return this.deliverToAgent(found.agent, targetId, envelope, signal)
  }

  private isArchived(id: SessionId): boolean {
    return this.ctx.workspaceRegistry.archivedSessionIds.includes(id)
  }

  private deliverToAgent(
    agent: Agent,
    targetId: SessionId,
    envelope: CollaborationEnvelope,
    signal: AbortSignal,
  ): DeliveryOutcome {
    if (signal.aborted) return rejected('PLUGIN_STOPPING', 'delivery was cancelled before inbox insertion')
    if (agent.session.header.origin === 'subagent') {
      return rejected('TARGET_SUBAGENT', 'target Session belongs to subagent routing')
    }
    if (this.isArchived(targetId)) return rejected('TARGET_ARCHIVED', 'target Session is archived')
    const message = createUserMessage({
      content: [
        { type: 'text' as const, text: renderEnvelopeHeader(envelope) },
        { type: 'text' as const, text: envelope.content },
      ],
      source: {
        kind: 'agent-message',
        form: 'relay',
        senderSessionId: envelope.sender.sessionId as SessionId,
      },
    })
    try {
      agent.steer(message)
    } catch {
      return {
        status: 'unknown',
        code: 'DELIVERY_UNKNOWN',
        message: 'target inbox outcome is unknown',
      }
    }
    return { status: 'delivered', deliveredMessageId: message.id }
  }
}
