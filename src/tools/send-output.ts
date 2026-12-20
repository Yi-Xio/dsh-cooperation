/** Canonical output schema shared by send and retry tools. */
export const SEND_OUTPUT = {
  type: 'object' as const,
  additionalProperties: false,
  properties: {
    status: {
      type: 'string' as const,
      required: true as const,
      enum: ['accepted', 'unknown', 'rejected'],
      description: 'accepted means the target inbox accepted the message; it does not mean the target processed or finished it.',
    },
    link_id: { type: 'string' as const, required: true as const },
    message_id: { type: 'string' as const, required: true as const },
    duplicate: { type: 'boolean' as const },
    receipt: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        link_id: { type: 'string' as const, required: true as const },
        message_id: { type: 'string' as const, required: true as const },
        target_session_id: { type: 'string' as const, required: true as const },
        delivered_message_id: { type: 'string' as const, required: true as const },
      },
    },
    error: {
      type: 'object' as const,
      additionalProperties: false,
      properties: {
        code: { type: 'string' as const, required: true as const },
        message: { type: 'string' as const, required: true as const },
      },
    },
  },
}

/** Render a send/retry canonical result as compact JSON text. */
export const SEND_OUTPUT_RENDER = (_args: unknown, value: object) => [
  { type: 'text' as const, text: JSON.stringify(value) },
]
