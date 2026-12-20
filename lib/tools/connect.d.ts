import type { ManagedCollaboration } from '../managed/service.js';
/**
 * Build the generic remote-Session link entry.
 * @param managed - plugin-managed Session communication service.
 * @returns a DSH tool definition.
 */
export declare function createConnectTool(managed: Pick<ManagedCollaboration, 'connect'>): import("@deepseek-ai/dsh-tools").ToolDefinition;
