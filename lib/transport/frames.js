import { PROTOCOL_VERSION } from '../protocol/types.js';
/** Build a message frame for an already validated and authorized envelope. */
export function messageFrame(envelope) {
    return { v: PROTOCOL_VERSION, frame: 'message', envelope };
}
/** Build an acknowledgement frame. */
export function ackFrame(ack) {
    return { v: PROTOCOL_VERSION, frame: 'ack', ack };
}
/** Build a keepalive request. */
export function pingFrame() {
    return { v: PROTOCOL_VERSION, frame: 'ping' };
}
/** Build a keepalive response. */
export function pongFrame() {
    return { v: PROTOCOL_VERSION, frame: 'pong' };
}
//# sourceMappingURL=frames.js.map