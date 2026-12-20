/** Validation failure raised while framing the wire stream. */
export declare class FrameCodecError extends Error {
    readonly code: 'FRAME_INVALID' | 'FRAME_TOO_LARGE';
    constructor(message: string, code: 'FRAME_INVALID' | 'FRAME_TOO_LARGE');
}
/**
 * Length-prefixed JSON frame decoder with a hard per-frame bound.
 * One socket chunk may contain several frames or only part of one frame.
 */
export declare class FrameDecoder {
    private readonly maxFrameBytes;
    private buffer;
    /**
     * @param maxFrameBytes - largest payload accepted for one JSON frame.
     */
    constructor(maxFrameBytes: number);
    /**
     * Consume one socket chunk and return every complete frame payload it contains.
     * @param chunk - bytes read from the socket.
     * @returns complete JSON payloads in stream order.
     * @throws FrameCodecError when the stream exceeds its frame bound or carries an impossible length.
     */
    push(chunk: Buffer): Buffer[];
}
/**
 * Serialize one JSON value as a length-prefixed frame.
 * @param payload - trusted outbound frame object.
 * @param maxFrameBytes - largest accepted payload size.
 * @returns bytes ready for the socket.
 * @throws FrameCodecError when the encoded payload exceeds the configured bound.
 */
export declare function encodeFrame(payload: unknown, maxFrameBytes: number): Buffer;
