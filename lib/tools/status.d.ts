import { type CollaborationOperations } from './shared.js';
/**
 * Build the status tool for the calling Session's generic remote links.
 * @param runtime - generic Session communication runtime.
 * @returns a DSH tool definition.
 */
export declare function createStatusTool(runtime: CollaborationOperations): import("@deepseek-ai/dsh-tools").ToolDefinition;
