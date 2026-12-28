import type { Context } from '@deepseek-ai/cordis';
import type { SessionSnapshot } from './types.js';
/** Snapshot fields supplied by a target Host before source-side location metadata is attached. */
export type SessionInspection = Omit<SessionSnapshot, 'via' | 'node_id' | 'host'>;
/** Passive metadata for one planned or existing Session. */
export interface SessionTargetInfo {
    exists: boolean;
    ordinary: boolean;
    archived: boolean;
    cwd: string | null;
    agentPreset: string | null;
}
/**
 * DSH Host adapter shared by local operations and the target side of SSH
 * control requests. Inspection never resolves an Agent; rename and prompt use
 * the native public paths that own their documented activation semantics.
 */
export declare class DshSessionControlAdapter {
    private readonly ctx;
    private readonly now;
    /**
     * @param ctx - Host context carrying Session, Session query, controller, and workspace services.
     * @param now - clock used for observation timestamps.
     */
    constructor(ctx: Context, now?: () => Date);
    private isArchived;
    private mapTargetFailure;
    /**
     * Read passively whether a Session exists and what its header records.
     * @param sessionId - ordinary Session candidate.
     * @returns metadata without activating the Session.
     */
    targetInfo(sessionId: string, signal: AbortSignal): Promise<SessionTargetInfo>;
    private requireOrdinary;
    /**
     * Read one passive Session snapshot, using only non-activating Host APIs.
     * @param sessionId - target ordinary Session identity.
     * @param signal - read cancellation.
     * @returns target-local fields of the snapshot.
     */
    inspect(sessionId: string, signal: AbortSignal): Promise<SessionInspection>;
    /**
     * Rename an ordinary Session through the native controller, preserving its
     * normalization and explicit-title pinning.
     * @param sessionId - ordinary unarchived Session id.
     * @param title - raw requested title.
     * @param signal - caller cancellation before native admission.
     * @returns actual normalized title and committed sequence.
     */
    rename(sessionId: string, title: string, signal: AbortSignal): Promise<{
        title: string;
        seq: number;
    }>;
    /**
     * Create one new top-level ordinary Session under a pre-generated identity.
     * @param sessionId - plugin-generated target Session identity.
     * @param signal - cancellation checked only before admission.
     * @returns identity actually reported by the target Host.
     */
    createNamed(sessionId: string, signal: AbortSignal): Promise<{
        sessionId: string;
        agentPreset: string | null;
    }>;
    /**
     * Inject a trusted Agent-authored initial prompt into a fresh ordinary Session.
     * @param input - real creator identity, operation id, prompt text, and cancellation.
     * @returns accepted native message id.
     */
    injectInitialPrompt(input: {
        operationId: string;
        senderNodeId: string;
        senderSessionId: string;
        targetSessionId: string;
        prompt: string;
        signal: AbortSignal;
    }): Promise<{
        messageId: string;
    }>;
    /**
     * Passively look for the plugin-generated marker of an interrupted local
     * injection. Finding it proves acceptance without resending the prompt.
     * @param input - original creator identity, operation id, target, and cancellation.
     * @returns the accepted native message id when present.
     */
    findInitialPromptReceipt(input: {
        operationId: string;
        senderNodeId: string;
        senderSessionId: string;
        targetSessionId: string;
        signal: AbortSignal;
    }): Promise<string | undefined>;
}
