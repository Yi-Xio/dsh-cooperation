/** Canonical output schema shared by send and retry tools. */
export const SEND_OUTPUT = {
    type: 'object',
    additionalProperties: false,
    properties: {
        status: {
            type: 'string',
            required: true,
            enum: ['accepted', 'unknown', 'rejected'],
            description: 'accepted means the target inbox accepted the message; it does not mean the target processed or finished it.',
        },
        link_id: { type: 'string', required: true },
        message_id: { type: 'string', required: true },
        duplicate: { type: 'boolean' },
        receipt: {
            type: 'object',
            additionalProperties: false,
            properties: {
                link_id: { type: 'string', required: true },
                message_id: { type: 'string', required: true },
                target_session_id: { type: 'string', required: true },
                delivered_message_id: { type: 'string', required: true },
            },
        },
        error: {
            type: 'object',
            additionalProperties: false,
            properties: {
                code: { type: 'string', required: true },
                message: { type: 'string', required: true },
            },
        },
    },
};
/** Render a send/retry canonical result as compact JSON text. */
export const SEND_OUTPUT_RENDER = (_args, value) => [
    { type: 'text', text: JSON.stringify(value) },
];
//# sourceMappingURL=send-output.js.map