/** Validation failure raised while framing the wire stream. */
export class FrameCodecError extends Error {
  constructor(
    message: string,
    readonly code: 'FRAME_INVALID' | 'FRAME_TOO_LARGE',
  ) {
    super(message)
    this.name = 'FrameCodecError'
  }
}

/**
 * Length-prefixed JSON frame decoder with a hard per-frame bound.
 * One socket chunk may contain several frames or only part of one frame.
 */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0)

  /**
   * @param maxFrameBytes - largest payload accepted for one JSON frame.
   */
  constructor(private readonly maxFrameBytes: number) {}

  /**
   * Consume one socket chunk and return every complete frame payload it contains.
   * @param chunk - bytes read from the socket.
   * @returns complete JSON payloads in stream order.
   * @throws FrameCodecError when the stream exceeds its frame bound or carries an impossible length.
   */
  push(chunk: Buffer): Buffer[] {
    if (chunk.length === 0) return []
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    const payloads: Buffer[] = []
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0)
      if (length < 2) throw new FrameCodecError('frame payload is too short', 'FRAME_INVALID')
      if (length > this.maxFrameBytes) {
        throw new FrameCodecError(`frame exceeds ${this.maxFrameBytes} bytes`, 'FRAME_TOO_LARGE')
      }
      if (this.buffer.length < 4 + length) break
      payloads.push(Buffer.from(this.buffer.subarray(4, 4 + length)))
      this.buffer = this.buffer.subarray(4 + length)
    }
    return payloads
  }
}

/**
 * Serialize one JSON value as a length-prefixed frame.
 * @param payload - trusted outbound frame object.
 * @param maxFrameBytes - largest accepted payload size.
 * @returns bytes ready for the socket.
 * @throws FrameCodecError when the encoded payload exceeds the configured bound.
 */
export function encodeFrame(payload: unknown, maxFrameBytes: number): Buffer {
  let text: string | undefined
  try {
    text = JSON.stringify(payload)
  } catch (error) {
    throw new FrameCodecError(
      `frame could not be serialized: ${error instanceof Error ? error.message : 'unknown error'}`,
      'FRAME_INVALID',
    )
  }
  if (text === undefined) throw new FrameCodecError('frame is not JSON-serializable', 'FRAME_INVALID')
  const body = Buffer.from(text, 'utf8')
  if (body.length > maxFrameBytes) {
    throw new FrameCodecError(`frame exceeds ${maxFrameBytes} bytes`, 'FRAME_TOO_LARGE')
  }
  const header = Buffer.allocUnsafe(4)
  header.writeUInt32BE(body.length, 0)
  return Buffer.concat([header, body])
}
