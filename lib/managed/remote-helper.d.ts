import type { ManagedControlResponse, RemoteHelperRequest } from './types.js';
/**
 * Relay one invitation to the already running remote plugin.
 * @param request - action and invitation relayed over the encrypted SSH command channel.
 * @returns the remote plugin's structured response.
 */
export declare function run(request: RemoteHelperRequest): Promise<ManagedControlResponse>;
