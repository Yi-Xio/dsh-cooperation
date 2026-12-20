import { HarnessError } from '@deepseek-ai/dsh-error';
/**
 * Stable failure raised by the collaboration runtime before a message is handed to transport.
 */
export declare class CollaborationError extends HarnessError {
    readonly name = "CollaborationError";
}
