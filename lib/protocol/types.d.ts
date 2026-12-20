/** Wire and envelope protocol version. */
export declare const PROTOCOL_VERSION = 2;
/** Identity of one endpoint in a generic cross-machine Session link. */
export interface ParticipantIdentity {
    nodeId: string;
    sessionId: string;
}
/** Plain-text message envelope carried between two linked ordinary Sessions. */
export interface CollaborationEnvelope {
    v: typeof PROTOCOL_VERSION;
    linkId: string;
    messageId: string;
    sender: ParticipantIdentity;
    target: ParticipantIdentity;
    content: string;
    sentAt: string;
}
/** Receipt describing accepted inbox insertion, not reading, execution, or completion. */
export interface DeliveryReceipt {
    linkId: string;
    messageId: string;
    targetSessionId: string;
    deliveredMessageId: string;
}
/** Application-level acknowledgement for one envelope. */
export type MessageAckStatus = 'accepted' | 'duplicate' | 'rejected' | 'unknown';
/** Acknowledgement returned by the receiving plugin. */
export interface MessageAck {
    messageId: string;
    linkId: string;
    status: MessageAckStatus;
    /** Stable rejection or unknown-state code, when applicable. */
    code?: string;
    /** Bounded explanation, when applicable. */
    message?: string;
    /** Present for accepted and duplicate acknowledgements. */
    receipt?: DeliveryReceipt;
}
/** Result of a tool-level send attempt. */
export interface SendResult {
    status: 'accepted' | 'unknown' | 'rejected';
    linkId: string;
    messageId: string;
    duplicate?: boolean;
    receipt?: DeliveryReceipt;
    error?: {
        code: string;
        message: string;
    };
}
/** Result of pure protocol validation. */
export type ProtocolResult<Value> = {
    ok: true;
    value: Value;
} | {
    ok: false;
    code: string;
    message: string;
};
