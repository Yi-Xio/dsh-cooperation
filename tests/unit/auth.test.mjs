import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createNonce,
  createProof,
  isUsableToken,
  verifyProof,
} from '../../lib/auth/proof.js'

const token = 'a'.repeat(32)

test('nonces are unique and tokens have a minimum strength', () => {
  assert.notEqual(createNonce(), createNonce())
  assert.equal(isUsableToken(undefined), false)
  assert.equal(isUsableToken('short'), false)
  assert.equal(isUsableToken('x'.repeat(16)), true)
  assert.equal(isUsableToken(token), true)
})

test('handshake proofs bind kind, identities, nonces, and the token', () => {
  const fields = {
    clientNodeId: 'mac',
    serverNodeId: 'win',
    clientNonce: createNonce(),
  }
  const hello = createProof(token, 'hello', fields)
  assert.match(hello, /^[0-9a-f]{64}$/)
  assert.equal(hello, createProof(token, 'hello', fields))
  assert.equal(verifyProof(token, 'hello', fields, hello), true)
  assert.equal(verifyProof('b'.repeat(32), 'hello', fields, hello), false)
  assert.equal(verifyProof(token, 'hello', { ...fields, clientNonce: createNonce() }, hello), false)
  assert.equal(verifyProof(token, 'challenge', fields, hello), false)
  assert.equal(verifyProof(token, 'hello', fields, 'not-a-proof'), false)
  assert.equal(verifyProof(token, 'hello', fields, hello.toUpperCase()), false)

  const challengeFields = { ...fields, serverNonce: createNonce() }
  const challenge = createProof(token, 'challenge', challengeFields)
  assert.equal(verifyProof(token, 'challenge', challengeFields, challenge), true)
  assert.equal(verifyProof(token, 'challenge', fields, challenge), false)
  assert.equal(verifyProof(token, 'challenge', {
    ...challengeFields,
    serverNodeId: 'other',
  }, challenge), false)
})
