import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  JsonStateStore,
  MemoryStateStore,
  StateRepository,
} from '../../lib/state/store.js'
import { emptyState, messageKey } from '../../lib/state/types.js'
import { resolveRuntimeConfig } from '../../lib/config.js'
import { withTempDir } from '../helpers/common.mjs'

const NOW = new Date('2026-12-19T00:00:00.000Z')
const LINK_ID = 'lnk-1'

function makeEnvelope(messageId) {
  return {
    v: 2,
    linkId: LINK_ID,
    messageId,
    sender: { nodeId: 'mac', sessionId: 'local-session' },
    target: { nodeId: 'win', sessionId: 'remote-session' },
    content: 'state test message',
    sentAt: '2026-12-18T00:00:00.000Z',
  }
}

function outboxRecord(messageId, state, updatedAt) {
  return {
    messageId,
    linkId: LINK_ID,
    peerNodeId: 'win',
    state,
    attempts: 1,
    createdAt: updatedAt,
    updatedAt,
    envelope: makeEnvelope(messageId),
    ...(state === 'accepted' ? {
      receipt: {
        linkId: LINK_ID,
        messageId,
        targetSessionId: 'remote-session',
        deliveredMessageId: `dsh-${messageId}`,
      },
    } : {}),
  }
}

function inboxRecord(messageId, state, updatedAt) {
  return {
    messageId,
    linkId: LINK_ID,
    peerNodeId: 'mac',
    state,
    fingerprint: 'a'.repeat(64),
    senderSessionId: 'local-session',
    receivedAt: updatedAt,
    updatedAt,
    ...(state === 'delivered' ? {
      receipt: {
        linkId: LINK_ID,
        messageId,
        targetSessionId: 'remote-session',
        deliveredMessageId: `dsh-${messageId}`,
      },
    } : {}),
  }
}

function stateWith(records) {
  return {
    version: 2,
    outbox: Object.fromEntries(records.outbox.map(record => [
      messageKey(record.linkId, record.messageId),
      record,
    ])),
    inbox: Object.fromEntries(records.inbox.map(record => [
      messageKey(record.linkId, record.messageId),
      record,
    ])),
  }
}

test('state records use a collision-free link separator and generic schema version', () => {
  assert.equal(messageKey('a\0b', 'c'), `a\0b\0c`)
  assert.notEqual(messageKey('a', 'bc'), messageKey('ab', 'c'))
  assert.deepEqual(emptyState(), { version: 2, outbox: {}, inbox: {} })
})

test('JSON store round-trips generic records without workflow fields and writes a private file', async () => {
  await withTempDir('dsh-review-collab-state-', async (directory) => {
    const state = stateWith({
      outbox: [outboxRecord('out-1', 'accepted', '2026-12-18T00:00:00.000Z')],
      inbox: [inboxRecord('in-1', 'delivered', '2026-12-18T00:00:00.000Z')],
    })
    const store = new JsonStateStore(directory)
    await store.save(state)
    assert.deepEqual(await store.load(), state)
    const raw = await readFile(join(directory, 'state.json'), 'utf8')
    assert.equal(raw.includes('instruction'), false)
    assert.equal(raw.includes('reviewer'), false)
    assert.equal(raw.includes('senderRole'), false)
    if (process.platform !== 'win32') {
      assert.equal((await stat(join(directory, 'state.json'))).mode & 0o777, 0o600)
      assert.equal((await stat(directory)).mode & 0o777, 0o700)
    }
  })
})

test('JSON store treats a missing file as empty and rejects corrupt or legacy-version state', async () => {
  await withTempDir('dsh-review-collab-state-', async (directory) => {
    const store = new JsonStateStore(directory)
    assert.deepEqual(await store.load(), emptyState())
    await writeFile(join(directory, 'state.json'), '{not json', 'utf8')
    await assert.rejects(() => store.load(), /not valid JSON/)
    await writeFile(join(directory, 'state.json'), JSON.stringify({ version: 1, outbox: {}, inbox: {} }), 'utf8')
    await assert.rejects(() => store.load(), /version is not supported/)
  })
})

test('JSON store rejects legacy business fields, wrong link keys, and terminal records without receipts', async () => {
  await withTempDir('dsh-review-collab-state-', async (directory) => {
    const missing = outboxRecord('out-missing-receipt', 'accepted', '2026-12-18T00:00:00.000Z')
    delete missing.receipt
    await writeFile(join(directory, 'state.json'), JSON.stringify(stateWith({ outbox: [missing], inbox: [] })), 'utf8')
    await assert.rejects(() => new JsonStateStore(directory).load(), /accepted without a receipt/)

    const legacy = inboxRecord('in-old-field', 'delivered', '2026-12-18T00:00:00.000Z')
    legacy.type = 'handoff'
    await writeFile(join(directory, 'state.json'), JSON.stringify(stateWith({ outbox: [], inbox: [legacy] })), 'utf8')
    await assert.rejects(() => new JsonStateStore(directory).load(), /unexpected fields/)

    const wrongLink = outboxRecord('out-wrong-key', 'unknown', '2026-12-18T00:00:00.000Z')
    const state = { version: 2, outbox: { 'lnk-other\0out-wrong-key': wrongLink }, inbox: {} }
    await writeFile(join(directory, 'state.json'), JSON.stringify(state), 'utf8')
    await assert.rejects(() => new JsonStateStore(directory).load(), /stored under the wrong key/)
  })
})

test('opening state converts interrupted deliveries to unknown and prunes only old terminal records', async () => {
  const store = new MemoryStateStore(stateWith({
    outbox: [
      outboxRecord('out-sending', 'sending', '2026-12-18T00:00:00.000Z'),
      outboxRecord('out-old', 'accepted', '2026-11-01T00:00:00.000Z'),
      outboxRecord('out-recent', 'accepted', '2026-12-18T00:00:00.000Z'),
      outboxRecord('out-old-unknown', 'unknown', '2026-11-01T00:00:00.000Z'),
    ],
    inbox: [
      inboxRecord('in-delivering', 'delivering', '2026-12-18T00:00:00.000Z'),
      inboxRecord('in-old', 'delivered', '2026-11-01T00:00:00.000Z'),
      inboxRecord('in-recent', 'delivered', '2026-12-18T00:00:00.000Z'),
    ],
  }))
  const repository = await StateRepository.open(store, { now: () => NOW, retentionDays: 30 })
  const state = repository.snapshot()
  assert.equal(state.outbox[messageKey(LINK_ID, 'out-sending')].state, 'unknown')
  assert.equal(state.outbox[messageKey(LINK_ID, 'out-sending')].error?.code, 'INTERRUPTED')
  assert.equal(state.outbox[messageKey(LINK_ID, 'out-old')], undefined)
  assert.ok(state.outbox[messageKey(LINK_ID, 'out-recent')])
  assert.ok(state.outbox[messageKey(LINK_ID, 'out-old-unknown')])
  assert.equal(state.inbox[messageKey(LINK_ID, 'in-delivering')].state, 'unknown')
  assert.equal(state.inbox[messageKey(LINK_ID, 'in-delivering')].error?.code, 'INTERRUPTED')
  assert.equal(state.inbox[messageKey(LINK_ID, 'in-old')], undefined)
  assert.ok(state.inbox[messageKey(LINK_ID, 'in-recent')])
  assert.deepEqual(await store.load(), state)
})

test('repository keeps memory unchanged when a write fails, then accepts a later update', async () => {
  class FlakyStore extends MemoryStateStore {
    failing = false
    async save(value) {
      if (this.failing) throw new Error('disk full')
      return super.save(value)
    }
  }
  const store = new FlakyStore()
  const repository = await StateRepository.open(store, { now: () => NOW })
  const key = messageKey(LINK_ID, 'out-1')
  store.failing = true
  await assert.rejects(() => repository.update((draft) => {
    draft.outbox[key] = outboxRecord('out-1', 'accepted', '2026-12-18T00:00:00.000Z')
  }), /disk full/)
  assert.deepEqual(repository.snapshot().outbox, {})
  store.failing = false
  await repository.update((draft) => {
    draft.outbox[key] = outboxRecord('out-1', 'accepted', '2026-12-18T00:00:00.000Z')
  })
  assert.equal(repository.snapshot().outbox[key].state, 'accepted')
})

test('state writes do not depend on a production profile', async () => {
  await withTempDir('dsh-review-collab-state-', async (directory) => {
    const resolved = resolveRuntimeConfig({ nodeId: 'mac', stateDir: directory })
    const store = new JsonStateStore(resolved.stateDir)
    await store.save(emptyState())
    const text = await readFile(join(directory, 'state.json'), 'utf8')
    assert.match(text, /"version":2/)
  })
})
