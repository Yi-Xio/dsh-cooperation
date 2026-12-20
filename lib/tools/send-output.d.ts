/** Canonical output schema shared by send and retry tools. */
export declare const SEND_OUTPUT: {
    type: "object";
    additionalProperties: boolean;
    properties: {
        status: {
            type: "string";
            required: true;
            enum: string[];
            description: string;
        };
        link_id: {
            type: "string";
            required: true;
        };
        message_id: {
            type: "string";
            required: true;
        };
        duplicate: {
            type: "boolean";
        };
        receipt: {
            type: "object";
            additionalProperties: boolean;
            properties: {
                link_id: {
                    type: "string";
                    required: true;
                };
                message_id: {
                    type: "string";
                    required: true;
                };
                target_session_id: {
                    type: "string";
                    required: true;
                };
                delivered_message_id: {
                    type: "string";
                    required: true;
                };
            };
        };
        error: {
            type: "object";
            additionalProperties: boolean;
            properties: {
                code: {
                    type: "string";
                    required: true;
                };
                message: {
                    type: "string";
                    required: true;
                };
            };
        };
    };
};
/** Render a send/retry canonical result as compact JSON text. */
export declare const SEND_OUTPUT_RENDER: (_args: unknown, value: object) => {
    type: "text";
    text: string;
}[];
