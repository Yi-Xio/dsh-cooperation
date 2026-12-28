import { defineTool } from '@deepseek-ai/dsh-tools';
import { requireCallerSession, withVisibleFailureCode } from './shared.js';
/**
 * Build the local-or-SSH native Session rename tool.
 * @param operations - Session control domain.
 * @returns a DSH tool definition.
 */
export function createRenameTool(operations) {
    return defineTool({
        name: 'session_rename',
        host: 'independent',
        description: 'Rename one explicitly specified ordinary unarchived DSH Session on this machine or another machine reachable '
            + 'through existing SSH trust. Omit host for this machine. Uses the target Host native title normalization and '
            + 'explicit-title pinning; returns the actual accepted title and commit position. Invalid or empty titles are '
            + 'rejected before commit; a definite rejection proves the previous title unchanged only when no earlier rename '
            + 'attempt remains unknown. An earlier unconfirmed attempt stays unknown even if a later retry is rejected. '
            + 'Renaming injects no message and starts no model turn; the native implementation may load a cold Session, '
            + 'which later inspection reports as loaded. Do not use for creating a conversation or sending instructions.',
        parameters: {
            session_id: {
                type: 'string',
                required: true,
                description: 'Exact target ordinary Session identifier.',
            },
            title: {
                type: 'string',
                required: true,
                description: 'Requested title. The target normalizes it and returns the actual accepted title.',
            },
            host: {
                type: 'string',
                description: 'Existing SSH alias or user@host. Omit to rename locally.',
            },
        },
        output: {
            schema: { type: 'json' },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute(args, exec) {
            return withVisibleFailureCode(async () => {
                requireCallerSession(exec);
                return await operations.rename({
                    sessionId: args.session_id,
                    title: args.title,
                    ...(args.host === undefined ? {} : { host: args.host }),
                    signal: exec.signal,
                });
            });
        },
    });
}
//# sourceMappingURL=rename.js.map