import type { RemoteSessionControlRequest } from '../control/types.js';
import type { ManagedControlResponse, ManagedInviteRequest, ManagedInviteResult, ManagedRemoveRequest, ManagedRemoveResult } from './types.js';
export interface ManagedSshOptions {
    command?: string;
    timeoutMs?: number;
    /** Internal isolated-acceptance override for the remote plugin data directory. */
    remoteStateDir?: string;
    /** Internal isolated-acceptance override for the remote discovery directory. */
    remoteLocatorDir?: string;
}
/**
 * Relay one invite to a peer through existing OpenSSH trust.
 * @param host - existing SSH alias or user@host.
 * @param invite - pairing request.
 * @param signal - caller cancellation.
 * @param options - test timing/command overrides.
 */
export declare function relayInvite(host: string, invite: ManagedInviteRequest, signal: AbortSignal, options?: ManagedSshOptions): Promise<ManagedControlResponse<ManagedInviteResult>>;
/**
 * Ask a paired plugin to revoke one generic Session link over the same trusted SSH path.
 * @param host - existing SSH alias or user@host.
 * @param remove - authenticated local control request.
 * @param signal - caller cancellation.
 * @param options - test timing/command overrides.
 */
export declare function relayRemove(host: string, remove: ManagedRemoveRequest, signal: AbortSignal, options?: ManagedSshOptions): Promise<ManagedControlResponse<ManagedRemoveResult>>;
/**
 * Relay one restricted Session-control action through existing OpenSSH trust.
 * The request never contains an initial prompt body or a plugin secret.
 * @param host - existing SSH alias or user@host.
 * @param request - inspect, rename, or target-side create action.
 * @param signal - caller cancellation.
 * @param options - test timing/command overrides.
 * @returns validated structured result from the remote plugin.
 */
export declare function relaySessionControl<Result>(host: string, request: RemoteSessionControlRequest, signal: AbortSignal, options?: ManagedSshOptions): Promise<ManagedControlResponse<Result>>;
