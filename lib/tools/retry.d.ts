import { type CollaborationOperations } from './shared.js';
/**
 * Build the explicit retry tool for an outbound message whose result is unknown.
 * @param runtime - link-authorized communication runtime.
 * @returns a DSH tool definition.
 */
export declare function createRetryTool(runtime: CollaborationOperations): import("@deepseek-ai/dsh-tools").ToolDefinition;
