import type { Agent } from '@deepseek-ai/dsh-agent';
import type { SendResult } from '../protocol/types.js';
import type { CollaborationStatus, RetryInput, SendInput } from '../runtime/collaboration.js';
import type { JsonValue } from '../shared/json.js';
/** Narrow runtime contract consumed by generic remote Session tools. */
export interface CollaborationOperations {
    send(input: SendInput): Promise<SendResult>;
    retry(input: RetryInput): Promise<SendResult>;
    statusFor(senderSessionId: string): CollaborationStatus;
}
/** JSON-ready canonical result for send and retry tools. */
export interface SendResultForModel {
    status: string;
    link_id: string;
    message_id: string;
    duplicate?: boolean;
    receipt?: {
        link_id: string;
        message_id: string;
        target_session_id: string;
        delivered_message_id: string;
    };
    error?: {
        code: string;
        message: string;
    };
}
/**
 * Read the calling ordinary Agent Session id, rejecting agentless and subagent calls.
 * @param exec - tool execution context.
 * @returns calling Session id.
 */
export declare function requireCallerSession(exec: {
    agent?: Agent;
}): string;
/** Serialize a send/retry result for model consumption without internal envelope fields. */
export declare function sendResultForModel(value: SendResult): SendResultForModel;
/** Serialize runtime status as a bounded snake_case document. */
export declare function statusForModel(status: CollaborationStatus): JsonValue;
