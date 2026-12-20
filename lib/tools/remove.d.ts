import type { ManagedCollaboration } from '../managed/service.js';
/**
 * Build the generic revocation entry for remote links owned by the caller.
 * @param managed - plugin-managed Session communication service.
 */
export declare function createRemoveTool(managed: Pick<ManagedCollaboration, 'remove'>): import("@deepseek-ai/dsh-tools").ToolDefinition;
