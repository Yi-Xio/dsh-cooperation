import { defineTool } from '@deepseek-ai/dsh-tools';
import { requireCallerSession, sendResultForModel, withVisibleFailureCode } from './shared.js';
import { SEND_OUTPUT, SEND_OUTPUT_RENDER } from './send-output.js';
/**
 * Build the explicit retry tool for an outbound message whose result is unknown.
 * @param runtime - link-authorized communication runtime.
 * @returns a DSH tool definition.
 */
export function createRetryTool(runtime) {
    return defineTool({
        name: 'session_remote_retry',
        host: 'independent',
        description: 'Retry an outbound message whose delivery outcome is unknown. The same message ID and envelope are reused so '
            + 'a peer that already delivered it can deduplicate. If the peer connection was lost, retry automatically dials '
            + 'the configured loopback target before reusing the message. Check status first and do not use this for a rejected message.',
        parameters: {
            link_id: {
                type: 'string',
                required: true,
                description: 'Link containing the uncertain outbound message.',
            },
            message_id: {
                type: 'string',
                required: true,
                description: 'Original message ID reported by send or status.',
            },
        },
        output: {
            schema: SEND_OUTPUT,
            render: SEND_OUTPUT_RENDER,
        },
        async execute(args, exec) {
            return withVisibleFailureCode(async () => {
                const senderSessionId = requireCallerSession(exec);
                const input = {
                    linkId: args.link_id,
                    messageId: args.message_id,
                    senderSessionId,
                    signal: exec.signal,
                };
                return sendResultForModel(await runtime.retry(input));
            });
        },
    });
}
//# sourceMappingURL=retry.js.map