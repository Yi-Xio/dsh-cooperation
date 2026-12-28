import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { isPlainObject, isSafeIdentifier } from '../shared/validation.js'
import type {
  ControlState,
  OutboundOperationRecord,
  StageReport,
  StageStatus,
  TargetCreationRecord,
} from './types.js'
import { parseStageReport } from './schema.js'

const CONTROL_FILE = 'control.json'
const FINGERPRINT = /^[a-f0-9]{64}$/
const OPERATION_ID = /^op-[a-f0-9]{24}$/
/** Bound the durable explicit-removal ledger carried with control state. */
export const MAX_REVOKED_LINKS = 4096

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key))
}

function cloneState(state: ControlState): ControlState {
  return structuredClone(state)
}

function emptyState(): ControlState {
  return { version: 1, operations: {}, creations: {}, revokedLinks: {} }
}

/**
 * Build the target-side key for one requester operation.
 * @param requesterNodeId - authenticated requester node identity.
 * @param operationId - source operation identity.
 * @returns private state key.
 */
export function creationKey(requesterNodeId: string, operationId: string): string {
  return `${requesterNodeId}\u0000${operationId}`
}

function optionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string'
}

function validateStage(value: unknown, label: string): StageReport {
  const stage = parseStageReport(value)
  if (stage === undefined) throw new Error(`${label} is invalid`)
  return stage
}

function hasStageFields(stage: StageReport, allowed: readonly string[]): boolean {
  return Object.keys(stage).every(key => key === 'status' || allowed.includes(key))
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function validateOperationStages(
  record: Pick<OutboundOperationRecord, 'host' | 'titleRequested' | 'promptRequested' | 'create' | 'title' | 'link' | 'prompt'>,
): void {
  const { create, title, link, prompt, host, titleRequested, promptRequested } = record
  const errorStage = (stage: StageReport, allowMessage = true): boolean =>
    (stage.status === 'unknown' || stage.status === 'rejected' || stage.status === 'not_run')
    && stage.code !== undefined && hasStageFields(stage, allowMessage ? ['code', 'message'] : ['code'])
  if (create.status === 'pending' || create.status === 'succeeded') {
    if (!hasStageFields(create, [])) throw new Error('control operation create stage is inconsistent')
  } else if (create.status === 'rejected' || create.status === 'unknown' || create.status === 'not_run') {
    if (!errorStage(create)) throw new Error('control operation create stage is inconsistent')
  } else {
    throw new Error('control operation create stage is inconsistent')
  }

  if (!titleRequested) {
    if (title.status !== 'not_requested' || !hasStageFields(title, [])) {
      throw new Error('control operation title stage is inconsistent')
    }
  } else if (title.status === 'pending') {
    if (!hasStageFields(title, [])) throw new Error('control operation title stage is inconsistent')
  } else if (title.status === 'not_run') {
    if (!hasStageFields(title, ['code', 'message'])) throw new Error('control operation title stage is inconsistent')
  } else if (title.status === 'succeeded') {
    if (typeof title.title !== 'string' || title.title.trim().length === 0 || title.title.length > 32_768
      || !isSafeNonNegativeInteger(title.seq) || !hasStageFields(title, ['title', 'seq'])) {
      throw new Error('control operation title stage is inconsistent')
    }
  } else if (title.status === 'rejected' || title.status === 'unknown') {
    if (!errorStage(title) || !hasStageFields(title, ['code', 'message'])
      || title.title !== undefined || title.seq !== undefined) {
      throw new Error('control operation title stage is inconsistent')
    }
  } else {
    throw new Error('control operation title stage is inconsistent')
  }

  if (host === null) {
    if (link.status !== 'not_applicable' || !hasStageFields(link, [])) {
      throw new Error('control operation link stage is inconsistent')
    }
  } else if (link.status === 'not_run' || link.status === 'pending') {
    if (!hasStageFields(link, link.status === 'not_run' ? ['code', 'message'] : [])) {
      throw new Error('control operation link stage is inconsistent')
    }
  } else if (link.status === 'succeeded') {
    if (!isSafeIdentifier(link.link_id) || !hasStageFields(link, ['link_id'])) {
      throw new Error('control operation link stage is inconsistent')
    }
  } else if (link.status === 'unknown' || link.status === 'rejected') {
    if (!errorStage(link) || link.link_id !== undefined) throw new Error('control operation link stage is inconsistent')
  } else {
    throw new Error('control operation link stage is inconsistent')
  }

  if (!promptRequested) {
    if (prompt.status !== 'not_requested' || !hasStageFields(prompt, [])) {
      throw new Error('control operation prompt stage is inconsistent')
    }
  } else if (prompt.status === 'not_run') {
    if (!hasStageFields(prompt, ['code', 'message'])) throw new Error('control operation prompt stage is inconsistent')
  } else if (prompt.status === 'pending') {
    if (!hasStageFields(prompt, [])) throw new Error('control operation prompt stage is inconsistent')
  } else if (prompt.status === 'accepted') {
    if (!isSafeIdentifier(prompt.message_id) || !hasStageFields(prompt, ['message_id'])) {
      throw new Error('control operation prompt stage is inconsistent')
    }
  } else if (prompt.status === 'rejected' || prompt.status === 'unknown') {
    if (prompt.code === undefined || !hasStageFields(prompt, ['code', 'message', 'message_id'])
      || (prompt.message_id !== undefined && !isSafeIdentifier(prompt.message_id))) {
      throw new Error('control operation prompt stage is inconsistent')
    }
  } else {
    throw new Error('control operation prompt stage is inconsistent')
  }

  // Stage progress is also ordered: title and prompt can only be committed for
  // a confirmed creation, an automatic link must be created before a prompt,
  // and an unconfirmed link cannot leave a pending/successful operation behind.
  if (create.status !== 'succeeded') {
    if (titleRequested && title.status === 'pending' && create.status !== 'pending') {
      throw new Error('control operation title stage precedes a possible creation')
    }
    if (titleRequested && title.status !== 'pending' && title.status !== 'not_run') {
      throw new Error('control operation title stage precedes creation confirmation')
    }
    if (host !== null && link.status !== 'not_run') {
      throw new Error('control operation link stage precedes creation confirmation')
    }
    if (promptRequested && prompt.status !== 'not_run') {
      throw new Error('control operation prompt stage precedes creation confirmation')
    }
  } else {
    if (titleRequested && title.status === 'not_run') {
      throw new Error('control operation title stage contradicts confirmed creation')
    }
    if (promptRequested && host !== null && link.status !== 'succeeded') {
      const awaitsLink = prompt.status === 'not_run'
      const revokedBeforeSend = link.status === 'rejected' && link.code === 'LINK_REVOKED'
        && prompt.status === 'rejected' && prompt.code === 'LINK_REVOKED'
      if (!awaitsLink && !revokedBeforeSend) {
        throw new Error('control operation prompt stage precedes link confirmation')
      }
    }
  }
}

function validateOperation(value: unknown, key: string): OutboundOperationRecord {
  const allowed = [
    'operationId', 'requesterNodeId', 'requesterSessionId', 'host', 'fingerprint', 'plannedSessionId',
    'promptRequested', 'titleRequested', 'createdAt', 'updatedAt', 'create', 'title', 'link', 'prompt',
    'target', 'linkId', 'promptMessageId',
  ]
  if (!isPlainObject(value) || !hasOnlyKeys(value, allowed)) throw new Error('control operation is invalid')
  const stringFields = [
    'operationId', 'requesterNodeId', 'requesterSessionId', 'fingerprint', 'plannedSessionId', 'createdAt', 'updatedAt',
  ] as const
  for (const field of stringFields) {
    if (typeof value[field] !== 'string' || value[field].length === 0) throw new Error('control operation is invalid')
  }
  if (value.operationId !== key || !OPERATION_ID.test(value.operationId)
    || !FINGERPRINT.test(value.fingerprint as string)
    || !Number.isFinite(Date.parse(value.createdAt as string))
    || !Number.isFinite(Date.parse(value.updatedAt as string))
    || typeof value.requesterNodeId !== 'string' || !isSafeIdentifier(value.requesterNodeId)
    || typeof value.requesterSessionId !== 'string' || !isSafeIdentifier(value.requesterSessionId)
    || typeof value.plannedSessionId !== 'string' || !isSafeIdentifier(value.plannedSessionId)
    || typeof value.host !== 'string' && value.host !== null
    || typeof value.promptRequested !== 'boolean' || typeof value.titleRequested !== 'boolean'
    || (typeof value.host === 'string' && (value.host.length === 0 || value.host.length > 255
      || !/^[A-Za-z0-9](?:[A-Za-z0-9._@:%+-]*[A-Za-z0-9])?$/.test(value.host)))) {
    throw new Error('control operation is invalid')
  }
  if (value.linkId !== undefined && (typeof value.linkId !== 'string' || !isSafeIdentifier(value.linkId))) {
    throw new Error('control operation link is invalid')
  }
  if (value.promptMessageId !== undefined && (typeof value.promptMessageId !== 'string' || !isSafeIdentifier(value.promptMessageId))) {
    throw new Error('control operation prompt reference is invalid')
  }
  let target: OutboundOperationRecord['target']
  if (value.target !== undefined) {
    if (!isPlainObject(value.target) || !hasOnlyKeys(value.target, ['nodeId', 'sessionId', 'cwd', 'agentPreset'])
      || typeof value.target.nodeId !== 'string' || !isSafeIdentifier(value.target.nodeId)
      || typeof value.target.sessionId !== 'string' || !isSafeIdentifier(value.target.sessionId)
      || typeof value.target.cwd !== 'string' && value.target.cwd !== null
      || typeof value.target.agentPreset !== 'string' && value.target.agentPreset !== null) {
      throw new Error('control operation target is invalid')
    }
    target = {
      nodeId: value.target.nodeId,
      sessionId: value.target.sessionId,
      cwd: value.target.cwd,
      agentPreset: value.target.agentPreset,
    }
  }
  const create = validateStage(value.create, 'control operation create stage')
  const title = validateStage(value.title, 'control operation title stage')
  const link = validateStage(value.link, 'control operation link stage')
  const prompt = validateStage(value.prompt, 'control operation prompt stage')
  const record: OutboundOperationRecord = {
    operationId: value.operationId as string,
    requesterNodeId: value.requesterNodeId as string,
    requesterSessionId: value.requesterSessionId as string,
    host: value.host as string | null,
    fingerprint: value.fingerprint as string,
    plannedSessionId: value.plannedSessionId as string,
    promptRequested: value.promptRequested,
    titleRequested: value.titleRequested,
    createdAt: value.createdAt as string,
    updatedAt: value.updatedAt as string,
    create,
    title,
    link,
    prompt,
    ...(target === undefined ? {} : { target }),
    ...(value.linkId === undefined ? {} : { linkId: value.linkId }),
    ...(value.promptMessageId === undefined ? {} : { promptMessageId: value.promptMessageId }),
  }
  validateOperationStages(record)
  if (record.create.status === 'succeeded' ? record.target === undefined : record.target !== undefined) {
    throw new Error('control operation target is inconsistent')
  }
  if (record.link.status === 'succeeded' && record.linkId !== record.link.link_id) {
    throw new Error('control operation link reference is inconsistent')
  }
  if (record.linkId !== undefined && record.host === null) throw new Error('control operation link reference is inconsistent')
  if (record.promptMessageId !== undefined && (record.host === null || !record.promptRequested)) {
    throw new Error('control operation prompt reference is inconsistent')
  }
  if (record.host !== null && record.promptRequested) {
    if (record.prompt.status === 'pending' && record.promptMessageId === undefined) {
      throw new Error('control operation prompt reference is inconsistent')
    }
    if (record.prompt.status === 'accepted') {
      if (record.promptMessageId === undefined || record.prompt.message_id !== record.promptMessageId) {
        throw new Error('control operation prompt reference is inconsistent')
      }
    }
    if (record.prompt.message_id !== undefined && record.prompt.message_id !== record.promptMessageId) {
      throw new Error('control operation prompt reference is inconsistent')
    }
  }
  return record
}

function validateCreation(value: unknown, key: string): TargetCreationRecord {
  const allowed = [
    'requesterNodeId', 'requesterSessionId', 'operationId', 'fingerprint', 'plannedSessionId',
    'createdAt', 'updatedAt', 'createState', 'createCode', 'createMessage', 'sessionId', 'cwd',
    'agentPreset', 'titleRequested', 'titleState', 'titleResult',
  ]
  if (!isPlainObject(value) || !hasOnlyKeys(value, allowed)) throw new Error('control creation record is invalid')
  const strings = ['requesterNodeId', 'requesterSessionId', 'operationId', 'fingerprint', 'plannedSessionId', 'createdAt', 'updatedAt'] as const
  for (const field of strings) {
    if (typeof value[field] !== 'string' || value[field].length === 0) throw new Error('control creation record is invalid')
  }
  if (!isSafeIdentifier(value.requesterNodeId) || !isSafeIdentifier(value.requesterSessionId)
    || typeof value.operationId !== 'string' || !OPERATION_ID.test(value.operationId)
    || typeof value.fingerprint !== 'string' || !FINGERPRINT.test(value.fingerprint)
    || typeof value.plannedSessionId !== 'string' || !isSafeIdentifier(value.plannedSessionId)
    || !Number.isFinite(Date.parse(value.createdAt as string))
    || !Number.isFinite(Date.parse(value.updatedAt as string))
    || key !== creationKey(value.requesterNodeId, value.operationId)
    || !['pending', 'succeeded', 'rejected', 'unknown'].includes(value.createState as string)
    || !['not_requested', 'pending', 'succeeded', 'rejected', 'unknown'].includes(value.titleState as string)
    || typeof value.titleRequested !== 'boolean'
    || !optionalString(value.createCode) || !optionalString(value.createMessage)) {
    throw new Error('control creation record is invalid')
  }
  if (value.sessionId !== undefined && (typeof value.sessionId !== 'string' || !isSafeIdentifier(value.sessionId))) {
    throw new Error('control creation record session is invalid')
  }
  if (value.cwd !== undefined && value.cwd !== null && typeof value.cwd !== 'string') {
    throw new Error('control creation record location is invalid')
  }
  if (value.agentPreset !== undefined && value.agentPreset !== null && typeof value.agentPreset !== 'string') {
    throw new Error('control creation record preset is invalid')
  }
  let titleResult: StageReport | undefined
  if (value.titleResult !== undefined) {
    titleResult = validateStage(value.titleResult, 'control creation title result')
    if (titleResult.status === 'succeeded') {
      if (typeof titleResult.title !== 'string' || titleResult.title.trim().length === 0 || titleResult.title.length > 32_768
        || !isSafeNonNegativeInteger(titleResult.seq) || !hasStageFields(titleResult, ['title', 'seq'])) {
        throw new Error('control creation record title is invalid')
      }
    } else if (titleResult.status === 'rejected' || titleResult.status === 'unknown') {
      if (titleResult.code === undefined || !hasStageFields(titleResult, ['code', 'message'])) {
        throw new Error('control creation record title is invalid')
      }
    } else {
      throw new Error('control creation record title is invalid')
    }
  }
  const creation: TargetCreationRecord = {
    requesterNodeId: value.requesterNodeId as string,
    requesterSessionId: value.requesterSessionId as string,
    operationId: value.operationId as string,
    fingerprint: value.fingerprint as string,
    plannedSessionId: value.plannedSessionId as string,
    createdAt: value.createdAt as string,
    updatedAt: value.updatedAt as string,
    createState: value.createState as TargetCreationRecord['createState'],
    ...(value.createCode === undefined ? {} : { createCode: value.createCode }),
    ...(value.createMessage === undefined ? {} : { createMessage: value.createMessage }),
    ...(value.sessionId === undefined ? {} : { sessionId: value.sessionId }),
    ...(value.cwd === undefined ? {} : { cwd: value.cwd }),
    ...(value.agentPreset === undefined ? {} : { agentPreset: value.agentPreset }),
    titleRequested: value.titleRequested,
    titleState: value.titleState as TargetCreationRecord['titleState'],
    ...(titleResult === undefined ? {} : { titleResult }),
  }
  if (creation.createState === 'succeeded') {
    if (creation.createCode !== undefined || creation.createMessage !== undefined
      || creation.sessionId !== creation.plannedSessionId
      || typeof creation.cwd === 'undefined' || typeof creation.agentPreset === 'undefined') {
      throw new Error('control creation record is inconsistent')
    }
    if (creation.titleRequested) {
      if (creation.titleState === 'not_requested') throw new Error('control creation record title is inconsistent')
      if (creation.titleState === 'pending') {
        if (titleResult !== undefined) throw new Error('control creation record title is inconsistent')
      } else if (titleResult?.status !== creation.titleState) {
        throw new Error('control creation record title is inconsistent')
      }
    } else if (creation.titleState !== 'not_requested' || titleResult !== undefined) {
      throw new Error('control creation record title is inconsistent')
    }
  } else {
    if (creation.sessionId !== undefined || creation.cwd !== undefined || creation.agentPreset !== undefined
      || titleResult !== undefined) {
      throw new Error('control creation record is inconsistent')
    }
    if (creation.createState === 'pending') {
      if (creation.createCode !== undefined || creation.createMessage !== undefined) {
        throw new Error('control creation record is inconsistent')
      }
    } else if (creation.createCode === undefined || creation.createCode.length === 0) {
      throw new Error('control creation record is inconsistent')
    }
    if (creation.titleRequested ? creation.titleState !== 'pending' : creation.titleState !== 'not_requested') {
      throw new Error('control creation record title is inconsistent')
    }
  }
  return creation
}

/**
 * Validate a parsed private control document strictly.
 * @param value - untrusted parsed JSON.
 * @returns normalized state.
 */
export function validateControlState(value: unknown): ControlState {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ['version', 'operations', 'creations', 'revokedLinks'])
    || value.version !== 1 || !isPlainObject(value.operations) || !isPlainObject(value.creations)) {
    throw new Error('session control state is invalid')
  }
  const operations: Record<string, OutboundOperationRecord> = {}
  for (const [key, item] of Object.entries(value.operations)) {
    operations[key] = validateOperation(item, key)
  }
  const creations: Record<string, TargetCreationRecord> = {}
  for (const [key, item] of Object.entries(value.creations)) {
    creations[key] = validateCreation(item, key)
  }
  const revokedLinks: ControlState['revokedLinks'] = {}
  if (value.revokedLinks !== undefined) {
    if (!isPlainObject(value.revokedLinks)) throw new Error('session control revoked link state is invalid')
    const entries = Object.entries(value.revokedLinks)
    if (entries.length > MAX_REVOKED_LINKS) throw new Error('session control revoked link state is invalid')
    for (const [linkId, item] of entries) {
      if (!isSafeIdentifier(linkId) || !isPlainObject(item)
        || !hasOnlyKeys(item, ['localSessionId', 'retiredAt'])
        || !isSafeIdentifier(item.localSessionId)
        || typeof item.retiredAt !== 'string' || !Number.isFinite(Date.parse(item.retiredAt))) {
        throw new Error('session control revoked link state is invalid')
      }
      revokedLinks[linkId] = { localSessionId: item.localSessionId, retiredAt: item.retiredAt }
    }
  }
  return { version: 1, operations, creations, revokedLinks }
}

function isFinal(status: StageStatus): boolean {
  return ['succeeded', 'accepted', 'rejected', 'not_requested', 'not_applicable'].includes(status)
}

function operationTerminal(record: OutboundOperationRecord): boolean {
  if (record.create.status === 'rejected') return true
  if (record.create.status !== 'succeeded') return false
  return isFinal(record.title.status) && isFinal(record.link.status) && isFinal(record.prompt.status)
}

function pruneOperations(state: ControlState, now: Date, retentionDays: number | undefined): void {
  if (retentionDays === undefined) return
  const cutoff = now.getTime() - retentionDays * 86_400_000
  for (const [key, record] of Object.entries(state.operations)) {
    if (operationTerminal(record) && Date.parse(record.updatedAt) < cutoff) delete state.operations[key]
  }
}

/**
 * Serialized, atomically replaced private control state. Target creation
 * mappings are retained as an idempotence ledger; only completed source
 * operations age out.
 */
export class ControlRepository {
  private queue: Promise<void> = Promise.resolve()

  private constructor(
    private readonly stateDir: string,
    private state: ControlState,
    private readonly retentionDays: number | undefined,
    private readonly now: () => Date,
  ) {}

  /**
   * Open or initialize private control state.
   * @param stateDir - plugin private state directory.
   * @param options - terminal source-operation retention and clock.
   * @returns repository ready for serialized updates.
   */
  static async open(
    stateDir: string,
    options: { retentionDays?: number; now?: () => Date } = {},
  ): Promise<ControlRepository> {
    const now = options.now ?? (() => new Date())
    let text: string | undefined
    try {
      text = await readFile(join(stateDir, CONTROL_FILE), 'utf8')
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw new Error('could not read session control state')
      }
    }
    let state: ControlState
    if (text === undefined) {
      state = emptyState()
    } else {
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new Error('session control state is not valid JSON')
      }
      state = validateControlState(parsed)
    }
    const before = JSON.stringify(state)
    pruneOperations(state, now(), options.retentionDays)
    if (JSON.stringify(state) !== before) {
      await saveState(stateDir, state)
    }
    return new ControlRepository(stateDir, state, options.retentionDays, now)
  }

  /** Return an isolated copy of the latest durable state. */
  snapshot(): ControlState {
    return cloneState(this.state)
  }

  /**
   * Apply one synchronous mutation and durably commit it before exposing it.
   * @param mutate - mutation over an isolated draft.
   * @returns completion after atomic replacement.
   */
  update(mutate: (draft: ControlState) => void): Promise<void> {
    const run = this.queue.then(async () => {
      const draft = cloneState(this.state)
      mutate(draft)
      pruneOperations(draft, this.now(), this.retentionDays)
      await saveState(this.stateDir, draft, () => {
        // Publish the committed draft as soon as atomic replacement makes it
        // externally visible, before the optional directory fsync finishes.
        // Otherwise a retry observing the new file can briefly miss its record.
        this.state = draft
      })
    })
    this.queue = run.catch(() => {})
    return run
  }
}

async function saveState(stateDir: string, state: ControlState, onRenamed?: () => void): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  const temp = join(stateDir, `.control-${process.pid}-${randomBytes(8).toString('hex')}.tmp`)
  let wrote = false
  try {
    const handle = await open(temp, 'w', 0o600)
    wrote = true
    try {
      await handle.writeFile(JSON.stringify(state))
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, join(stateDir, CONTROL_FILE))
    wrote = false
    onRenamed?.()
    if (process.platform !== 'win32') {
      try {
        const dir = await open(stateDir, 'r')
        try {
          await dir.sync()
        } finally {
          await dir.close()
        }
      } catch {
        // Atomic replacement already committed; directory fsync only strengthens crash durability.
      }
    }
  } catch {
    if (wrote) await unlink(temp).catch(() => {})
    throw new Error('could not write session control state')
  }
}
