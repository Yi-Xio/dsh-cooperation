import { defineTool } from '@deepseek-ai/dsh-tools';
import { requireCallerSession, withVisibleFailureCode } from './shared.js';
/**
 * Build the local-or-SSH passive Session inspection tool.
 * @param operations - Session control domain.
 * @returns a DSH tool definition.
 */
export function createInspectTool(operations) {
    return defineTool({
        name: 'session_inspect',
        host: 'independent',
        description: 'Passively inspect one explicitly named ordinary unarchived DSH Session on this machine or on another machine '
            + 'reachable through your existing SSH trust. Omit host for this machine. Returns a point-in-time snapshot: '
            + 'loaded/running state, pending input kinds, queue counts, known title, directory, preset, todos, and goal. '
            + 'It does not send a message, wake the target model, start a turn, or report completion. running=false does '
            + 'not mean finished or successful. Unreachable, missing, archived, subagent, or unsupported targets are '
            + 'errors, never reported as idle. Use only when the user explicitly asks about that Session.',
        parameters: {
            session_id: {
                type: 'string',
                required: true,
                description: 'Exact target ordinary Session identifier.',
            },
            host: {
                type: 'string',
                description: 'Existing SSH alias or user@host. Omit to inspect locally.',
            },
        },
        output: {
            schema: { type: 'json' },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute(args, exec) {
            return withVisibleFailureCode(async () => {
                requireCallerSession(exec);
                return await operations.inspect({
                    sessionId: args.session_id,
                    ...(args.host === undefined ? {} : { host: args.host }),
                    signal: exec.signal,
                });
            });
        },
    });
}
//# sourceMappingURL=inspect.js.map