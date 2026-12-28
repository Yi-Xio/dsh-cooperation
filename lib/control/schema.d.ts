import type { GoalSnapshot, SessionSnapshot, StageReport, TargetCreateResult } from './types.js';
/**
 * Validate and normalize one persisted or remote stage report.
 * @param value - untrusted candidate.
 * @returns a fresh report containing only contract fields, or undefined when invalid.
 */
export declare function parseStageReport(value: unknown): StageReport | undefined;
export declare function parseGoalSnapshot(value: unknown): GoalSnapshot | undefined;
/**
 * Validate one remote inspection result and rebuild only its public whitelist.
 * @param value - untrusted decoded response from the SSH relay.
 * @param expectedSessionId - exact Session requested by the caller.
 * @returns a fresh snapshot without location fields, or undefined when invalid.
 */
export declare function parseRemoteInspection(value: unknown, expectedSessionId: string): Omit<SessionSnapshot, 'via' | 'host'> | undefined;
/**
 * Validate one target-side creation response before its stages are persisted.
 * @param value - untrusted decoded response from the SSH relay.
 * @param expected - the planned identity and whether a title was requested.
 * @returns normalized target result, or undefined when schema or invariants fail.
 */
export declare function parseTargetCreateResult(value: unknown, expected: {
    plannedSessionId: string;
    titleRequested: boolean;
}): TargetCreateResult | undefined;
