import { PROTOCOL_VERSION } from '../protocol/types.js'
import type { CollaborationEnvelope, MessageAck } from '../protocol/types.js'

/** Wire handshake messages. Every frame carries the protocol version. */
export interface HelloFrame {
  v: typeof PROTOCOL_VERSION
  frame: 'hello'
  nodeId: string
  nonce: string
  proof: string
}

/** Server challenge carrying the server nonce and its own proof. */
export interface ChallengeFrame {
  v: typeof PROTOCOL_VERSION
  frame: 'challenge'
  nodeId: string
  nonce: string
  proof: string
}

/** Client's final proof of possession of the token and both nonces. */
export interface ReadyFrame {
  v: typeof PROTOCOL_VERSION
  frame: 'ready'
  proof: string
}

/** Authenticated envelope transfer. */
export interface OutboundMessageFrame {
  v: typeof PROTOCOL_VERSION
  frame: 'message'
  envelope: CollaborationEnvelope
}

/** Authenticated acknowledgement transfer. */
export interface OutboundAckFrame {
  v: typeof PROTOCOL_VERSION
  frame: 'ack'
  ack: MessageAck
}

/** Keepalive request. */
export interface PingFrame {
  v: typeof PROTOCOL_VERSION
  frame: 'ping'
}

/** Keepalive response. */
export interface PongFrame {
  v: typeof PROTOCOL_VERSION
  frame: 'pong'
}

/** Authenticated outbound frame accepted by the connection write queue. */
export type OutboundAppFrame = OutboundMessageFrame | OutboundAckFrame

/** Authenticated inbound frames forwarded to the collaboration runtime. */
export type InboundAppFrame =
  | { v: typeof PROTOCOL_VERSION; frame: 'message'; envelope: unknown }
  | { v: typeof PROTOCOL_VERSION; frame: 'ack'; ack: unknown }

/** Build a message frame for an already validated and authorized envelope. */
export function messageFrame(envelope: CollaborationEnvelope): OutboundMessageFrame {
  return { v: PROTOCOL_VERSION, frame: 'message', envelope }
}

/** Build an acknowledgement frame. */
export function ackFrame(ack: MessageAck): OutboundAckFrame {
  return { v: PROTOCOL_VERSION, frame: 'ack', ack }
}

/** Build a keepalive request. */
export function pingFrame(): PingFrame {
  return { v: PROTOCOL_VERSION, frame: 'ping' }
}

/** Build a keepalive response. */
export function pongFrame(): PongFrame {
  return { v: PROTOCOL_VERSION, frame: 'pong' }
}
