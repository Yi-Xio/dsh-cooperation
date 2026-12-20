import test from 'node:test'
import assert from 'node:assert/strict'
import {
  FrameCodecError,
  FrameDecoder,
  encodeFrame,
} from '../../lib/transport/frame-codec.js'

test('frame codec round-trips multiple frames across split chunks', () => {
  const max = 4096
  const decoder = new FrameDecoder(max)
  const first = encodeFrame({ frame: 'ping', v: 1 }, max)
  const second = encodeFrame({ frame: 'message', v: 1, envelope: { content: '你好' } }, max)
  const firstPayload = decoder.push(first.subarray(0, 2))
  assert.deepEqual(firstPayload, [])
  const secondPayload = decoder.push(Buffer.concat([
    first.subarray(2),
    second.subarray(0, 5),
  ]))
  assert.equal(secondPayload.length, 1)
  assert.deepEqual(JSON.parse(secondPayload[0].toString('utf8')), JSON.parse(first.subarray(4).toString('utf8')))
  const lastPayload = decoder.push(second.subarray(5))
  assert.equal(lastPayload.length, 1)
  assert.deepEqual(JSON.parse(lastPayload[0].toString('utf8')), {
    frame: 'message',
    v: 1,
    envelope: { content: '你好' },
  })
})

test('empty chunks are ignored', () => {
  const decoder = new FrameDecoder(4096)
  assert.deepEqual(decoder.push(Buffer.alloc(0)), [])
})

test('oversized outbound and inbound frames fail loudly', () => {
  assert.throws(
    () => encodeFrame({ content: 'x'.repeat(100) }, 10),
    error => error instanceof FrameCodecError && error.code === 'FRAME_TOO_LARGE',
  )

  const decoder = new FrameDecoder(10)
  const header = Buffer.alloc(4)
  header.writeUInt32BE(11, 0)
  assert.throws(
    () => decoder.push(Buffer.concat([header, Buffer.from('x'.repeat(11))])),
    error => error instanceof FrameCodecError && error.code === 'FRAME_TOO_LARGE',
  )
})

test('frames shorter than two bytes are rejected as invalid', () => {
  const decoder = new FrameDecoder(10)
  const header = Buffer.alloc(4)
  header.writeUInt32BE(1, 0)
  assert.throws(
    () => decoder.push(header),
    error => error instanceof FrameCodecError && error.code === 'FRAME_INVALID',
  )
})
