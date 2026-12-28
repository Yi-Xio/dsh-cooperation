import { defineTool } from '@deepseek-ai/dsh-tools';
import { requireCallerSession, sendResultForModel, withVisibleFailureCode } from './shared.js';
import { SEND_OUTPUT, SEND_OUTPUT_RENDER } from './send-output.js';
/**
 * Build the generic plain-text send tool bound to one runtime.
 * @param runtime - link-authorized communication runtime.
 * @returns a DSH tool definition.
 */
export function createSendTool(runtime) {
    return defineTool({
        name: 'session_remote_send',
        host: 'independent',
        description: 'Send arbitrary plain text to the remote ordinary Session of a generic link. The calling Session must be the '
            + 'link\'s local endpoint; sender and target are fixed by runtime state, not by this call. The plugin does not '
            + 'interpret roles, stages, or message types—all meaning belongs in the text. If no authenticated peer connection '
            + 'exists, it dials the configured loopback target before persisting the message. Returns accepted, unknown, or '
            + 'rejected. Accepted means target inbox insertion, not reading or execution.',
        parameters: {
            link_id: {
                type: 'string',
                required: true,
                description: 'Link whose local endpoint is this Session.',
            },
            message: {
                type: 'string',
                required: true,
                description: 'Nonblank plain text within the configured size limit. Do not include credentials, tokens, or private keys.',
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
                    senderSessionId,
                    message: args.message,
                    signal: exec.signal,
                };
                return sendResultForModel(await runtime.send(input));
            });
        },
    });
}
//# sourceMappingURL=send.js.map