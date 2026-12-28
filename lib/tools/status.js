import { defineTool } from '@deepseek-ai/dsh-tools';
import { requireCallerSession, statusForModel, withVisibleFailureCode } from './shared.js';
/**
 * Build the status tool for the calling Session's generic remote links.
 * @param runtime - generic Session communication runtime.
 * @returns a DSH tool definition.
 */
export function createStatusTool(runtime) {
    return defineTool({
        name: 'session_remote_status',
        host: 'independent',
        description: 'Show transport and link status for the calling Session, including message delivery states that need attention. '
            + 'Returns no message bodies or credentials. Returns an error when the calling Session has no remote link. '
            + 'Use it before explicitly retrying an unknown result.',
        parameters: {},
        output: {
            schema: { type: 'json' },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        execute(_args, exec) {
            return withVisibleFailureCode(() => {
                const senderSessionId = requireCallerSession(exec);
                return statusForModel(runtime.statusFor(senderSessionId));
            });
        },
    });
}
//# sourceMappingURL=status.js.map