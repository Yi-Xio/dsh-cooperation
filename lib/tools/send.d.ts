import { type CollaborationOperations } from './shared.js';
/**
 * Build the generic plain-text send tool bound to one runtime.
 * @param runtime - link-authorized communication runtime.
 * @returns a DSH tool definition.
 */
export declare function createSendTool(runtime: CollaborationOperations): import("@deepseek-ai/dsh-tools").ToolDefinition;
