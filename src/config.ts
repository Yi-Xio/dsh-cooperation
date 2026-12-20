import { isAbsolute } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { isCredentialRefName, isLoopbackHost, isSafeIdentifier } from './shared/validation.js'

/** One Session endpoint in a generic cross-machine communication link. */
export interface ParticipantConfig {
  /** Machine identity that owns this Session. */
  nodeId: string
  /** Ordinary DSH Session id. */
  sessionId: string
}

/** One internal symmetric link between the local node and a remote node. */
export interface LinkConfig {
  /** Stable link identifier shared by both machines. */
  id: string
  /** Endpoint owned by the local node. */
  local: ParticipantConfig
  /** Endpoint owned by the remote node. */
  remote: ParticipantConfig
  /** Whether an unloaded target Session may be resumed for an incoming message. */
  allowResume?: boolean | undefined
}

/** Loopback listener configuration. */
export interface ListenConfig {
  /** Literal loopback address. */
  host: string
  /** TCP port, or 0 for an ephemeral port in tests. */
  port: number
}

/** Loopback target dialed on demand when this node needs to send to a peer. */
export interface ConnectConfig {
  /** Literal loopback address. */
  host: string
  /** Local TCP port forwarded by SSH to the peer listener. */
  port: number
}

/** Remote node connection configuration. */
export interface PeerConfig {
  /** Credential reference resolving the shared peer token. */
  tokenRef: string
  /** Optional loopback target used for on-demand outbound connections; presence never starts dialing. */
  connect?: ConnectConfig | undefined
}

/** Transport timing and size limits. */
export interface TransportSettings {
  connectTimeoutMs?: number | undefined
  handshakeTimeoutMs?: number | undefined
  heartbeatIntervalMs?: number | undefined
  idleTimeoutMs?: number | undefined
  ackTimeoutMs?: number | undefined
  maxFrameBytes?: number | undefined
  maxMessagesPerMinute?: number | undefined
}

/** Transport settings including internal endpoints, used by runtime construction. */
export interface TransportConfig extends TransportSettings {
  /** Loopback listener; omitted only when this node never accepts incoming connections. */
  listen?: ListenConfig | undefined
  /** Peer configurations keyed by remote node id. */
  peers?: Record<string, PeerConfig> | undefined
}

/** User-facing plugin configuration. Defaults are sufficient for automatic management. */
export interface Config {
  /** Absolute directory for durable message records; defaults under the DSH data directory. */
  stateDir?: string | undefined
  /** Maximum UTF-8 bytes allowed for one message body. */
  maxMessageBytes?: number | undefined
  /** Days to retain terminal message records before pruning them. */
  stateRetentionDays?: number | undefined
  /** Optional transport tuning; endpoints and credentials are managed automatically. */
  transport?: TransportSettings | undefined
}

const positiveMs = Schema.natural().min(1).max(2_147_483_647)

const tuningSchema = Schema.object({
  connectTimeoutMs: positiveMs.default(5000),
  handshakeTimeoutMs: positiveMs.default(5000),
  heartbeatIntervalMs: positiveMs.default(15000),
  idleTimeoutMs: positiveMs.default(45000),
  ackTimeoutMs: positiveMs.default(30000),
  maxFrameBytes: Schema.natural().min(1024).max(8 * 1024 * 1024).default(262144),
  maxMessagesPerMinute: Schema.natural().min(1).max(10000).default(60),
})

/** Schemastery schema used by the Cordis loader. */
export const Config: Schema<Partial<Config>, Config> = Schema.object({
  stateDir: Schema.string(),
  maxMessageBytes: Schema.natural().min(512).max(1_048_576).default(32768),
  stateRetentionDays: Schema.natural().min(1).max(3650).default(30),
  transport: tuningSchema,
})

/** Resolved peer settings. */
export interface ResolvedPeerConfig {
  tokenRef: string
  connect?: ConnectConfig
}

/** Resolved transport timing and size limits without peer endpoints. */
export interface ResolvedTransportSettings {
  connectTimeoutMs: number
  handshakeTimeoutMs: number
  heartbeatIntervalMs: number
  idleTimeoutMs: number
  ackTimeoutMs: number
  maxFrameBytes: number
  maxMessagesPerMinute: number
}

/** Resolved transport settings including endpoints and peer token references. */
export interface ResolvedTransportConfig extends ResolvedTransportSettings {
  listen?: ListenConfig
  peers: Record<string, ResolvedPeerConfig>
}

/** One generic link resolved for this node. */
export interface ResolvedLinkConfig extends LinkConfig {
  allowResume: boolean
}

/** Resolved plugin settings owned by automatic management. */
export interface ResolvedConfig {
  stateDir: string
  maxMessageBytes: number
  stateRetentionDays: number
  transport: ResolvedTransportSettings
}

/** Low-level runtime input used by automatic management and focused runtime tests. */
export interface RuntimeConfigInput {
  nodeId: string
  stateDir?: string | undefined
  maxMessageBytes?: number | undefined
  stateRetentionDays?: number | undefined
  transport?: TransportConfig | undefined
  links?: LinkConfig[] | undefined
}

/** Fully validated configuration consumed by the generic communication runtime. */
export interface RuntimeConfig {
  nodeId: string
  stateDir: string
  maxMessageBytes: number
  stateRetentionDays: number
  transport: ResolvedTransportConfig
  links: ResolvedLinkConfig[]
}

function assertIdentifier(value: string, label: string): void {
  if (!isSafeIdentifier(value)) throw new Error(`${label} must be a non-empty protocol identifier`)
}

function assertLoopback(host: string, label: string): void {
  if (!isLoopbackHost(host)) {
    throw new Error(`${label} must be a literal loopback address such as 127.0.0.1 or ::1`)
  }
}

function assertPort(port: number, label: string, allowZero: boolean): void {
  if (!Number.isInteger(port) || port < (allowZero ? 0 : 1) || port > 65535) {
    throw new Error(`${label} must be an integer between ${allowZero ? 0 : 1} and 65535`)
  }
}

function resolvePathAndLimits(raw: Pick<Config, 'stateDir' | 'maxMessageBytes' | 'stateRetentionDays'>): {
  stateDir: string
  maxMessageBytes: number
  stateRetentionDays: number
} {
  const stateDir = raw.stateDir ?? dshPath('data', 'dsh-cooperation')
  if (!isAbsolute(stateDir)) throw new Error('stateDir must be an absolute path')
  return {
    stateDir,
    maxMessageBytes: raw.maxMessageBytes ?? 32768,
    stateRetentionDays: raw.stateRetentionDays ?? 30,
  }
}

function resolveTuning(raw: TransportSettings | undefined): ResolvedTransportSettings {
  const tuning: ResolvedTransportSettings = {
    connectTimeoutMs: raw?.connectTimeoutMs ?? 5000,
    handshakeTimeoutMs: raw?.handshakeTimeoutMs ?? 5000,
    heartbeatIntervalMs: raw?.heartbeatIntervalMs ?? 15000,
    idleTimeoutMs: raw?.idleTimeoutMs ?? 45000,
    ackTimeoutMs: raw?.ackTimeoutMs ?? 30000,
    maxFrameBytes: raw?.maxFrameBytes ?? 262144,
    maxMessagesPerMinute: raw?.maxMessagesPerMinute ?? 60,
  }
  if (tuning.idleTimeoutMs <= tuning.heartbeatIntervalMs) {
    throw new Error('transport.idleTimeoutMs must be greater than transport.heartbeatIntervalMs')
  }
  return tuning
}

/**
 * Resolve plugin-owned settings for automatic Session communication. The
 * managed runtime supplies identities, links, and peer endpoints separately.
 * @param raw - loader-validated configuration.
 * @returns resolved limits and private state location.
 */
export function resolveConfig(raw: Config = {}): ResolvedConfig {
  const value = Config(raw) as Config
  const limits = resolvePathAndLimits(value)
  const transport = resolveTuning(value.transport)
  if (transport.maxFrameBytes < limits.maxMessageBytes * 2 + 8192) {
    throw new Error('transport.maxFrameBytes is too small for the configured maxMessageBytes')
  }
  return { ...limits, transport }
}

/**
 * Build and validate the low-level runtime configuration. This is an internal
 * seam used by automatic management and focused tests; it is not user-facing
 * plugin configuration.
 * @param raw - internal endpoints, links, and limits.
 * @returns validated runtime configuration.
 */
export function resolveRuntimeConfig(raw: RuntimeConfigInput): RuntimeConfig {
  assertIdentifier(raw.nodeId, 'nodeId')
  const limits = resolvePathAndLimits(raw)
  const transportRaw = raw.transport ?? {}
  const transport = resolveTuning(transportRaw)
  if (transport.maxFrameBytes < limits.maxMessageBytes * 2 + 8192) {
    throw new Error('transport.maxFrameBytes is too small for the configured maxMessageBytes')
  }

  const peers: Record<string, ResolvedPeerConfig> = {}
  for (const [peerId, peer] of Object.entries(transportRaw.peers ?? {})) {
    assertIdentifier(peerId, 'peer id')
    if (peerId === raw.nodeId) throw new Error('a node cannot configure itself as a peer')
    if (!isCredentialRefName(peer.tokenRef)) {
      throw new Error(`tokenRef for peer "${peerId}" must be a POSIX environment variable name`)
    }
    if (peer.connect !== undefined) {
      assertLoopback(peer.connect.host, `connect host for peer "${peerId}"`)
      assertPort(peer.connect.port, `connect port for peer "${peerId}"`, false)
      peers[peerId] = { tokenRef: peer.tokenRef, connect: { ...peer.connect } }
    } else {
      peers[peerId] = { tokenRef: peer.tokenRef }
    }
  }

  const listen = transportRaw.listen === undefined
    ? undefined
    : { host: transportRaw.listen.host, port: transportRaw.listen.port }
  if (listen !== undefined) {
    assertLoopback(listen.host, 'listen host')
    assertPort(listen.port, 'listen port', true)
  }
  if (listen === undefined && Object.values(peers).some(peer => peer.connect === undefined)) {
    throw new Error('without a listener, every configured peer needs a loopback connect target')
  }

  const links: ResolvedLinkConfig[] = []
  const seenIds = new Set<string>()
  const seenEndpoints = new Set<string>()
  for (const link of raw.links ?? []) {
    assertIdentifier(link.id, 'link id')
    if (seenIds.has(link.id)) throw new Error(`duplicate link id "${link.id}"`)
    seenIds.add(link.id)
    for (const [label, participant] of [['local', link.local], ['remote', link.remote]] as const) {
      assertIdentifier(participant.nodeId, `${label} nodeId in link "${link.id}"`)
      assertIdentifier(participant.sessionId, `${label} sessionId in link "${link.id}"`)
    }
    if (link.local.nodeId !== raw.nodeId) {
      throw new Error(`link "${link.id}" local participant must belong to node "${raw.nodeId}"`)
    }
    if (link.remote.nodeId === raw.nodeId) {
      throw new Error(`link "${link.id}" remote participant must belong to another node; local messaging uses session_send_message`)
    }
    if (peers[link.remote.nodeId] === undefined) {
      throw new Error(`link "${link.id}" references unconfigured peer node "${link.remote.nodeId}"`)
    }
    const endpoints = `${link.local.sessionId}\u0000${link.remote.nodeId}\u0000${link.remote.sessionId}`
    if (seenEndpoints.has(endpoints)) {
      throw new Error(`only one link may connect the same pair of Sessions (duplicate endpoints in link "${link.id}")`)
    }
    seenEndpoints.add(endpoints)
    links.push({
      id: link.id,
      local: { ...link.local },
      remote: { ...link.remote },
      allowResume: link.allowResume ?? false,
    })
  }

  return {
    nodeId: raw.nodeId,
    ...limits,
    transport: { ...transport, ...(listen === undefined ? {} : { listen }), peers },
    links,
  }
}
