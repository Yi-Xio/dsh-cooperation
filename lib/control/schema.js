import { isPlainObject, isSafeIdentifier } from '../shared/validation.js';
const STAGE_STATUSES = [
    'not_requested', 'not_run', 'not_applicable', 'pending', 'succeeded', 'accepted', 'rejected', 'unknown',
];
const MAX_TITLE_LENGTH = 32_768;
const MAX_STAGE_CODE_LENGTH = 64;
const MAX_STAGE_MESSAGE_LENGTH = 1000;
function hasOnlyKeys(value, allowed) {
    return Object.keys(value).every(key => allowed.includes(key));
}
function optionalString(value) {
    return value === undefined || typeof value === 'string';
}
function isNonNegativeInteger(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function isSeqCursor(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= -1;
}
/**
 * Validate and normalize one persisted or remote stage report.
 * @param value - untrusted candidate.
 * @returns a fresh report containing only contract fields, or undefined when invalid.
 */
export function parseStageReport(value) {
    if (!isPlainObject(value)
        || !hasOnlyKeys(value, ['status', 'code', 'message', 'title', 'seq', 'link_id', 'message_id'])) {
        return undefined;
    }
    if (typeof value.status !== 'string' || !STAGE_STATUSES.includes(value.status))
        return undefined;
    if (!optionalString(value.code) || !optionalString(value.message) || !optionalString(value.title)
        || !optionalString(value.link_id) || !optionalString(value.message_id)) {
        return undefined;
    }
    if (value.seq !== undefined && !isNonNegativeInteger(value.seq))
        return undefined;
    if (value.code !== undefined
        && (value.code.length === 0 || value.code.length > MAX_STAGE_CODE_LENGTH))
        return undefined;
    if (value.message !== undefined && value.message.length > MAX_STAGE_MESSAGE_LENGTH)
        return undefined;
    if (value.title !== undefined && value.title.length > MAX_TITLE_LENGTH)
        return undefined;
    return {
        status: value.status,
        ...(value.code === undefined ? {} : { code: value.code }),
        ...(value.message === undefined ? {} : { message: value.message }),
        ...(value.title === undefined ? {} : { title: value.title }),
        ...(value.seq === undefined ? {} : { seq: value.seq }),
        ...(value.link_id === undefined ? {} : { link_id: value.link_id }),
        ...(value.message_id === undefined ? {} : { message_id: value.message_id }),
    };
}
function parseQueue(value) {
    if (!isPlainObject(value)
        || !hasOnlyKeys(value, ['readable', 'queued', 'steering', 'context', 'total'])
        || typeof value.readable !== 'boolean') {
        return undefined;
    }
    const values = [value.queued, value.steering, value.context, value.total];
    if (!value.readable) {
        return values.every(item => item === null)
            ? { readable: false, queued: null, steering: null, context: null, total: null }
            : undefined;
    }
    if (!values.every(isNonNegativeInteger))
        return undefined;
    const queued = value.queued;
    const steering = value.steering;
    const context = value.context;
    const total = value.total;
    if (total !== queued + steering + context)
        return undefined;
    return { readable: true, queued, steering, context, total };
}
function parseFieldsAvailability(value, allowed) {
    if (!isPlainObject(value) || !hasOnlyKeys(value, allowed)
        || (value.availability !== 'present' && value.availability !== 'absent' && value.availability !== 'unavailable')) {
        return undefined;
    }
    return value.availability;
}
function parseTitle(value) {
    const availability = parseFieldsAvailability(value, ['availability', 'value']);
    if (availability === undefined || !isPlainObject(value))
        return undefined;
    if (availability === 'present') {
        return typeof value.value === 'string' && value.value.trim().length > 0
            && value.value.length <= MAX_TITLE_LENGTH
            ? { availability: 'present', value: value.value }
            : undefined;
    }
    if (value.value !== undefined)
        return undefined;
    return { availability };
}
function parseTodos(value) {
    const availability = parseFieldsAvailability(value, ['availability', 'items', 'truncated']);
    if (availability === undefined || !isPlainObject(value))
        return undefined;
    if (availability !== 'present') {
        return value.items === undefined && value.truncated === undefined
            ? { availability }
            : undefined;
    }
    if (!Array.isArray(value.items) || value.items.length > 100)
        return undefined;
    if (value.truncated !== undefined && value.truncated !== true)
        return undefined;
    const items = [];
    for (const entry of value.items) {
        if (!isPlainObject(entry) || !hasOnlyKeys(entry, ['content', 'status'])
            || typeof entry.content !== 'string' || entry.content.length > 500
            || (entry.status !== 'pending' && entry.status !== 'in_progress' && entry.status !== 'completed')) {
            return undefined;
        }
        items.push({ content: entry.content, status: entry.status });
    }
    return { availability: 'present', items, ...(value.truncated === true ? { truncated: true } : {}) };
}
export function parseGoalSnapshot(value) {
    const allowed = [
        'id', 'objective', 'phase', 'revision', 'max_goal_rounds', 'rounds_started',
        'blocked_code', 'blocked_message',
    ];
    if (!isPlainObject(value) || !hasOnlyKeys(value, allowed)
        || typeof value.objective !== 'string' || value.objective.length === 0 || value.objective.length > 2000
        || (value.phase !== 'active' && value.phase !== 'paused' && value.phase !== 'blocked' && value.phase !== 'complete')) {
        return undefined;
    }
    if ((value.id !== undefined && (typeof value.id !== 'string' || value.id.length === 0))
        || (value.blocked_code !== undefined && (typeof value.blocked_code !== 'string'
            || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value.blocked_code)))
        || (value.blocked_message !== undefined && (typeof value.blocked_message !== 'string'
            || value.blocked_message.length === 0 || value.blocked_message.length > 500))
        || (value.blocked_code === undefined) !== (value.blocked_message === undefined)
        || (value.phase === 'blocked') !== (value.blocked_code !== undefined)) {
        return undefined;
    }
    const positiveInteger = (candidate) => isNonNegativeInteger(candidate) && candidate >= 1;
    const revision = positiveInteger(value.revision) ? value.revision : undefined;
    const maxGoalRounds = positiveInteger(value.max_goal_rounds) ? value.max_goal_rounds : undefined;
    const roundsStarted = isNonNegativeInteger(value.rounds_started) ? value.rounds_started : undefined;
    if ((value.revision !== undefined && revision === undefined)
        || (value.max_goal_rounds !== undefined && maxGoalRounds === undefined)
        || (value.rounds_started !== undefined && roundsStarted === undefined)
        || (maxGoalRounds !== undefined && roundsStarted !== undefined && roundsStarted > maxGoalRounds))
        return undefined;
    return {
        objective: value.objective,
        phase: value.phase,
        ...(value.id === undefined ? {} : { id: value.id }),
        ...(revision === undefined ? {} : { revision }),
        ...(maxGoalRounds === undefined ? {} : { max_goal_rounds: maxGoalRounds }),
        ...(roundsStarted === undefined ? {} : { rounds_started: roundsStarted }),
        ...(value.blocked_code === undefined ? {} : { blocked_code: value.blocked_code }),
        ...(value.blocked_message === undefined ? {} : { blocked_message: value.blocked_message }),
    };
}
function parseGoal(value) {
    const availability = parseFieldsAvailability(value, ['availability', 'value', 'truncated']);
    if (availability === undefined || !isPlainObject(value))
        return undefined;
    if (availability !== 'present') {
        return value.value === undefined && value.truncated === undefined
            ? { availability }
            : undefined;
    }
    if (value.truncated !== undefined && value.truncated !== true)
        return undefined;
    const parsed = parseGoalSnapshot(value.value);
    if (parsed === undefined)
        return undefined;
    return { availability: 'present', value: parsed, ...(value.truncated === true ? { truncated: true } : {}) };
}
function parseProjectionStatus(value) {
    if (!isPlainObject(value) || typeof value.availability !== 'string')
        return undefined;
    if (value.availability === 'sequenced') {
        if (!hasOnlyKeys(value, ['availability', 'as_of_seq']) || !isSeqCursor(value.as_of_seq))
            return undefined;
        return { availability: 'sequenced', as_of_seq: value.as_of_seq };
    }
    if ((value.availability === 'migration_required' || value.availability === 'unavailable')
        && hasOnlyKeys(value, ['availability'])) {
        return { availability: value.availability };
    }
    return undefined;
}
/**
 * Validate one remote inspection result and rebuild only its public whitelist.
 * @param value - untrusted decoded response from the SSH relay.
 * @param expectedSessionId - exact Session requested by the caller.
 * @returns a fresh snapshot without location fields, or undefined when invalid.
 */
export function parseRemoteInspection(value, expectedSessionId) {
    if (!isPlainObject(value) || value.session_id !== expectedSessionId
        || !isSafeIdentifier(value.node_id) || typeof value.observed_at !== 'string'
        || !Number.isFinite(Date.parse(value.observed_at))
        || !(value.cursor === null || isSeqCursor(value.cursor))
        || typeof value.loaded !== 'boolean' || typeof value.running !== 'boolean'
        || !(value.cwd === null || typeof value.cwd === 'string')
        || !(value.agent_preset === null || typeof value.agent_preset === 'string')
        || typeof value.meaning !== 'string' || value.meaning.length === 0) {
        return undefined;
    }
    const loaded = value.loaded;
    const running = value.running;
    const activity = value.activity;
    if (activity !== (loaded ? (running ? 'running' : 'loaded_idle') : 'unloaded'))
        return undefined;
    const checkedActivity = activity;
    if (running && !loaded)
        return undefined;
    if (!Array.isArray(value.pending_input))
        return undefined;
    const pending = [];
    for (const item of value.pending_input) {
        if ((item !== 'approval' && item !== 'question' && item !== 'other') || pending.includes(item))
            return undefined;
        pending.push(item);
    }
    const queue = parseQueue(value.queue);
    if (queue === undefined)
        return undefined;
    // A loaded target always has a live inbox; an unloaded target has no readable queue.
    if (queue.readable !== loaded)
        return undefined;
    const projections = parseProjectionStatus(value.projections);
    if (projections === undefined)
        return undefined;
    const title = parseTitle(value.title);
    const todos = parseTodos(value.todos);
    const goal = parseGoal(value.goal);
    if (title === undefined || todos === undefined || goal === undefined)
        return undefined;
    return {
        session_id: expectedSessionId,
        node_id: value.node_id,
        observed_at: value.observed_at,
        cursor: value.cursor,
        loaded,
        activity: checkedActivity,
        running,
        pending_input: pending,
        queue,
        cwd: value.cwd,
        agent_preset: value.agent_preset,
        projections,
        title,
        todos,
        goal,
        meaning: value.meaning,
    };
}
function parseTargetCreateStage(value) {
    const stage = parseStageReport(value);
    if (stage === undefined)
        return undefined;
    if (stage.status === 'succeeded') {
        return stage.code === undefined && stage.message === undefined && stage.title === undefined
            && stage.seq === undefined && stage.link_id === undefined && stage.message_id === undefined
            ? { status: 'succeeded' }
            : undefined;
    }
    if ((stage.status !== 'rejected' && stage.status !== 'unknown') || stage.code === undefined)
        return undefined;
    if (stage.title !== undefined || stage.seq !== undefined || stage.link_id !== undefined || stage.message_id !== undefined) {
        return undefined;
    }
    return {
        status: stage.status,
        code: stage.code,
        ...(stage.message === undefined ? {} : { message: stage.message }),
    };
}
function parseTargetTitleStage(value) {
    const stage = parseStageReport(value);
    if (stage === undefined)
        return undefined;
    if (stage.status === 'not_requested' || stage.status === 'not_run') {
        return stage.code === undefined && stage.message === undefined && stage.title === undefined
            && stage.seq === undefined && stage.link_id === undefined && stage.message_id === undefined
            ? { status: stage.status }
            : undefined;
    }
    if (stage.status === 'succeeded') {
        if (typeof stage.title !== 'string' || stage.title.trim().length === 0
            || stage.title.length > MAX_TITLE_LENGTH || stage.seq === undefined
            || stage.code !== undefined || stage.message !== undefined
            || stage.link_id !== undefined || stage.message_id !== undefined) {
            return undefined;
        }
        return { status: 'succeeded', title: stage.title, seq: stage.seq };
    }
    if (stage.status === 'rejected' || stage.status === 'unknown') {
        if (stage.code === undefined || stage.title !== undefined || stage.seq !== undefined
            || stage.link_id !== undefined || stage.message_id !== undefined) {
            return undefined;
        }
        return {
            status: stage.status,
            code: stage.code,
            ...(stage.message === undefined ? {} : { message: stage.message }),
        };
    }
    return undefined;
}
/**
 * Validate one target-side creation response before its stages are persisted.
 * @param value - untrusted decoded response from the SSH relay.
 * @param expected - the planned identity and whether a title was requested.
 * @returns normalized target result, or undefined when schema or invariants fail.
 */
export function parseTargetCreateResult(value, expected) {
    if (!isPlainObject(value)
        || !hasOnlyKeys(value, ['node_id', 'session_id', 'cwd', 'agent_preset', 'create', 'title'])
        || !isSafeIdentifier(value.node_id)) {
        return undefined;
    }
    const create = parseTargetCreateStage(value.create);
    const title = parseTargetTitleStage(value.title);
    if (create === undefined || title === undefined)
        return undefined;
    if (create.status === 'succeeded') {
        const sessionId = value.session_id;
        const titleValid = expected.titleRequested
            ? title.status === 'succeeded' || title.status === 'rejected' || title.status === 'unknown'
            : title.status === 'not_requested';
        if (sessionId !== expected.plannedSessionId || !titleValid
            || !(value.cwd === undefined || value.cwd === null || typeof value.cwd === 'string')
            || !(value.agent_preset === undefined || value.agent_preset === null || typeof value.agent_preset === 'string')) {
            return undefined;
        }
        return {
            node_id: value.node_id,
            session_id: sessionId,
            cwd: typeof value.cwd === 'string' ? value.cwd : null,
            agent_preset: typeof value.agent_preset === 'string' ? value.agent_preset : null,
            create: { status: 'succeeded' },
            title,
        };
    }
    if (value.session_id !== undefined || value.cwd !== undefined || value.agent_preset !== undefined
        || title.status !== (expected.titleRequested ? 'not_run' : 'not_requested')) {
        return undefined;
    }
    return { node_id: value.node_id, create, title };
}
//# sourceMappingURL=schema.js.map