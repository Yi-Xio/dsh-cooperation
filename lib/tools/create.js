import { defineTool } from '@deepseek-ai/dsh-tools';
import { requireCallerSession, withVisibleFailureCode } from './shared.js';
/**
 * Build the idempotent local-or-SSH Session creation tool.
 * @param operations - Session control domain.
 * @returns a DSH tool definition.
 */
export function createSessionTool(operations) {
    return defineTool({
        name: 'session_create',
        host: 'independent',
        description: 'Create one new independent ordinary top-level DSH Session on this machine or another machine reachable through '
            + 'existing SSH trust, optionally set its title and give one initial prompt. Omit host to create locally. The '
            + 'target Host chooses its normal directory, environment, preset, and permissions; no history is copied and no '
            + 'blank or pre-linked Session is required. The initial prompt is presented as a collaboration message from '
            + 'the calling Agent Session, not as local user input, and acceptance does not mean the new Session read, ran, '
            + 'or completed the task. The result reports create, title, link, and prompt stages separately. Retry an '
            + 'unknown or incomplete operation with the same operation_id and the exact same arguments; never invent an '
            + 'operation_id. Passing only operation_id reads the recorded result without starting new work, except that an '
            + 'unresolved local create originally made with no prompt, title, or host is safely resumed under that same '
            + 'operation. Do not use this to wait for completion, copy history, or request deletion/archival/cancellation.',
        parameters: {
            prompt: {
                type: 'string',
                description: 'Optional initial prompt from the calling Agent Session. Acceptance means inbox admission, not completion.',
            },
            title: {
                type: 'string',
                description: 'Optional explicit title, normalized by the target Host native title service.',
            },
            host: {
                type: 'string',
                description: 'Existing SSH alias or user@host. Omit to create locally.',
            },
            operation_id: {
                type: 'string',
                description: 'Reference returned by an earlier call. Supply only this field to inspect it, or retry with the exact original arguments plus this field.',
            },
        },
        output: {
            schema: { type: 'json' },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute(args, exec) {
            return withVisibleFailureCode(async () => {
                const requesterSessionId = requireCallerSession(exec);
                return await operations.create({
                    requesterSessionId,
                    hasRequestFields: args.prompt !== undefined || args.title !== undefined || args.host !== undefined,
                    ...(args.operation_id === undefined ? {} : { operationId: args.operation_id }),
                    ...(args.prompt === undefined ? {} : { prompt: args.prompt }),
                    ...(args.title === undefined ? {} : { title: args.title }),
                    ...(args.host === undefined ? {} : { host: args.host }),
                    signal: exec.signal,
                });
            });
        },
    });
}
//# sourceMappingURL=create.js.map