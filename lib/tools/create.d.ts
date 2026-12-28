import type { CreateInput } from '../control/types.js';
/** Operations required by the Session creation tool. */
export interface SessionCreateOperations {
    create(input: CreateInput): Promise<unknown>;
}
/**
 * Build the idempotent local-or-SSH Session creation tool.
 * @param operations - Session control domain.
 * @returns a DSH tool definition.
 */
export declare function createSessionTool(operations: SessionCreateOperations): import("@deepseek-ai/dsh-tools").ToolDefinition;
