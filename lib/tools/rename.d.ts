import type { RenameInput } from '../control/types.js';
/** Operations required by the Session rename tool. */
export interface SessionRenameOperations {
    rename(input: RenameInput): Promise<unknown>;
}
/**
 * Build the local-or-SSH native Session rename tool.
 * @param operations - Session control domain.
 * @returns a DSH tool definition.
 */
export declare function createRenameTool(operations: SessionRenameOperations): import("@deepseek-ai/dsh-tools").ToolDefinition;
