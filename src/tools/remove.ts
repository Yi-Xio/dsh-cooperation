import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ManagedRemoveOutcome } from '../managed/types.js'
import type { ManagedCollaboration } from '../managed/service.js'
import { requireCallerSession, withVisibleFailureCode } from './shared.js'

const REMOVE_OUTPUT = {
  type: 'object' as const,
  additionalProperties: false,
  properties: {
    link_id: { type: 'string' as const, required: true as const },
    local_removed: { type: 'boolean' as const, required: true as const },
    local_credential_revoked: { type: 'boolean' as const, required: true as const },
    peer_notified: { type: 'boolean' as const, required: true as const },
    peer_removal_error: { type: 'string' as const },
    peer_credential_revoked: { type: 'boolean' as const, required: true as const },
  },
}

/**
 * Build the generic revocation entry for remote links owned by the caller.
 * @param managed - plugin-managed Session communication service.
 */
export function createRemoveTool(managed: Pick<ManagedCollaboration, 'remove'>) {
  return defineTool({
    name: 'session_remote_remove',
    host: 'independent',
    description:
      'Remove one local generic Session link and its local shared credential when the calling Session no longer has '
      + 'other links with that peer. Use when the user explicitly asks to stop communicating with a linked Session or '
      + 'to revoke its access. Omit link_id when the calling Session has exactly one link; otherwise call '
      + 'session_remote_status first. Local revocation succeeds even if the peer is offline. If this side owns the SSH '
      + 'route it also asks the peer plugin to revoke the same link and credential.',
    parameters: {
      link_id: {
        type: 'string',
        description: 'Link to remove. Optional only when the calling Session has exactly one link.',
      },
    },
    output: {
      schema: REMOVE_OUTPUT,
      render: (_args, value) => [{ type: 'text' as const, text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      return withVisibleFailureCode(async () => {
        const senderSessionId = requireCallerSession(exec)
        const outcome: ManagedRemoveOutcome = await managed.remove({
          senderSessionId,
          ...(args.link_id === undefined ? {} : { linkId: args.link_id }),
          signal: exec.signal,
        })
        return outcome
      })
    },
  })
}
