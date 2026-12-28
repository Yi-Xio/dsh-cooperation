import type { InspectInput } from '../control/types.js';
/** Operations required by the passive Session inspection tool. */
export interface SessionInspectionOperations {
    inspect(input: InspectInput): Promise<unknown>;
}
/**
 * Build the local-or-SSH passive Session inspection tool.
 * @param operations - Session control domain.
 * @returns a DSH tool definition.
 */
export declare function createInspectTool(operations: SessionInspectionOperations): import("@deepseek-ai/dsh-tools").ToolDefinition;
