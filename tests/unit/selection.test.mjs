import test from 'node:test'
import assert from 'node:assert/strict'
import { chooseConnection } from '../../lib/transport/selection.js'

test('connection selection keeps the first connection when no incumbent exists', () => {
  assert.equal(chooseConnection(undefined, 'win'), 'candidate')
})

test('connection selection keeps the connection initiated by the smaller node id', () => {
  assert.equal(chooseConnection('win', 'mac'), 'candidate')
  assert.equal(chooseConnection('mac', 'win'), 'incumbent')
})

test('connection selection does not churn duplicate connections from the same initiator', () => {
  assert.equal(chooseConnection('mac', 'mac'), 'incumbent')
  assert.equal(chooseConnection('win', 'win'), 'incumbent')
})
