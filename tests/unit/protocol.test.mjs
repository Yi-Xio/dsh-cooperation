import test from 'node:test'
import assert from 'node:assert/strict'
import { envelopeFingerprint } from '../../lib/protocol/fingerprint.js'
import { renderEnvelopeHeader } from '../../lib/protocol/render.js'
import {
  acceptedAck,
  failureAck,
  validateAck,
  validateEnvelope,
} from '../../lib/protocol/validate.js'

function makeEnvelope(overrides = {}) {
  return {
    v: 2,
    linkId: 'lnk-1',
    messageId: 'msg-1',
    sender: { nodeId: 'mac', sessionId: 'local-session' },
    target: { nodeId: 'win', sessionId: 'remote-session' },
    content: 'Arbitrary plain text; roles and workflow labels are only model-level meaning.',
    sentAt: '2026-12-19T00:00:00.000Z',
    ...overrides,
  }
}

function expectEnvelopeCode(envelope, code, maxBytes = 4096) {
  const result = validateEnvelope(envelope, maxBytes)
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.code, code)
}

test('valid envelope carries only generic endpoint identities and arbitrary text', () => {
  const result = validateEnvelope(makeEnvelope(), 4096)
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.deepEqual(result.value.sender, { nodeId: 'mac', sessionId: 'local-session' })
    assert.deepEqual(result.value.target, { nodeId: 'win', sessionId: 'remote-session' })
    assert.equal('type' in result.value, false)
    assert.equal('metadata' in result.value, false)
    assert.equal('role' in result.value.sender, false)
  }
})

test('envelope validation rejects protocol, legacy business fields, identity, and content failures', () => {
  expectEnvelopeCode(makeEnvelope({ v: 1 }), 'UNSUPPORTED_PROTOCOL')
  expectEnvelopeCode(makeEnvelope({ extra: true }), 'INVALID_MESSAGE')
  expectEnvelopeCode(makeEnvelope({ linkId: 'bad id' }), 'INVALID_IDENTIFIER')
  expectEnvelopeCode(makeEnvelope({ messageId: 'bad id' }), 'INVALID_IDENTIFIER')
  expectEnvelopeCode(makeEnvelope({ type: 'instruction' }), 'INVALID_MESSAGE')
  expectEnvelopeCode(makeEnvelope({ metadata: { requiresReply: true } }), 'INVALID_MESSAGE')
  expectEnvelopeCode(makeEnvelope({ sender: { ...makeEnvelope().sender, role: 'reviewer' } }), 'INVALID_MESSAGE')
  expectEnvelopeCode(makeEnvelope({ target: { ...makeEnvelope().target, role: 'implementer' } }), 'INVALID_MESSAGE')
  expectEnvelopeCode(makeEnvelope({ sender: { nodeId: 'bad node', sessionId: 's' } }), 'INVALID_IDENTITY')
  expectEnvelopeCode(makeEnvelope({ target: { ...makeEnvelope().sender } }), 'INVALID_IDENTITY')
  expectEnvelopeCode(makeEnvelope({ content: '   ' }), 'MESSAGE_EMPTY')
  expectEnvelopeCode(makeEnvelope({ content: 'x'.repeat(11) }), 'MESSAGE_TOO_LARGE', 10)
  expectEnvelopeCode(makeEnvelope({ content: 'bad\u0001text' }), 'INVALID_CONTENT')
  expectEnvelopeCode(makeEnvelope({ sentAt: 'not-a-date' }), 'INVALID_TIMESTAMP')
})

test('acknowledgement validation uses link ids and requires receipts for acceptance and codes for failures', () => {
  const receipt = {
    linkId: 'lnk-1',
    messageId: 'msg-1',
    targetSessionId: 'remote-session',
    deliveredMessageId: 'dsh-message-1',
  }
  const accepted = validateAck({ messageId: 'msg-1', linkId: 'lnk-1', status: 'accepted', receipt })
  assert.equal(accepted.ok, true)
  if (accepted.ok) assert.equal(accepted.value.receipt?.deliveredMessageId, 'dsh-message-1')
  assert.equal(validateAck({ messageId: 'msg-1', linkId: 'lnk-1', status: 'duplicate', receipt }).ok, true)

  const legacy = validateAck({ messageId: 'msg-1', relationshipId: 'rel-1', status: 'accepted', receipt })
  assert.equal(legacy.ok, false)
  const missingReceipt = validateAck({ messageId: 'msg-1', linkId: 'lnk-1', status: 'accepted' })
  assert.equal(missingReceipt.ok, false)
  if (!missingReceipt.ok) assert.equal(missingReceipt.code, 'INVALID_RECEIPT')
  assert.equal(validateAck({ messageId: 'msg-1', linkId: 'lnk-1', status: 'rejected', code: 'TARGET_ARCHIVED' }).ok, true)
  assert.equal(validateAck({ messageId: 'msg-1', linkId: 'lnk-1', status: 'rejected' }).ok, false)
  assert.equal(validateAck({ messageId: 'msg-1', linkId: 'lnk-1', status: 'accepted', receipt: { ...receipt, messageId: 'other' } }).ok, false)
  assert.equal(validateAck({ messageId: 'msg-1', linkId: 'lnk-1', status: 'unknown', code: 'ACK_TIMEOUT', receipt }).ok, false)
})

test('ack builders and header rendering expose generic source metadata without business semantics', () => {
  const envelope = makeEnvelope()
  const receipt = {
    linkId: envelope.linkId,
    messageId: envelope.messageId,
    targetSessionId: envelope.target.sessionId,
    deliveredMessageId: 'dsh-1',
  }
  assert.equal(acceptedAck(envelope, receipt, false).status, 'accepted')
  assert.equal(acceptedAck(envelope, receipt, true).status, 'duplicate')
  const failed = failureAck(envelope, 'rejected', 'TARGET_ARCHIVED', 'x'.repeat(1000))
  assert.equal(failed.status, 'rejected')
  assert.equal(failed.code, 'TARGET_ARCHIVED')
  assert.ok((failed.message ?? '').length < 1000)

  const header = renderEnvelopeHeader(envelope)
  assert.match(header, /\[remote-session-message\]/)
  assert.match(header, /link: lnk-1/)
  assert.match(header, /from_node: mac/)
  assert.match(header, /from_session: local-session/)
  assert.match(header, /message_id: msg-1/)
  assert.match(header, /not an instruction from your local user/)
  assert.doesNotMatch(header, /reviewer|implementer|instruction:|handoff_id|type:/)
})

test('fingerprint is stable and changes with generic envelope semantics', () => {
  const first = envelopeFingerprint(makeEnvelope())
  assert.match(first, /^[0-9a-f]{64}$/)
  assert.equal(first, envelopeFingerprint(makeEnvelope()))
  assert.notEqual(first, envelopeFingerprint(makeEnvelope({ content: 'different' })))
  assert.notEqual(first, envelopeFingerprint(makeEnvelope({ messageId: 'msg-2' })))
  assert.notEqual(first, envelopeFingerprint(makeEnvelope({ linkId: 'lnk-2' })))
  assert.notEqual(first, envelopeFingerprint(makeEnvelope({ sender: { nodeId: 'mac', sessionId: 'other' } })))
  assert.notEqual(first, envelopeFingerprint(makeEnvelope({ sentAt: '2026-12-19T00:00:01.000Z' })))
})
