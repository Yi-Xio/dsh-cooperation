import Schema from '@deepseek-ai/schemastery';
/** One Session endpoint in a generic cross-machine communication link. */
export interface ParticipantConfig {
    /** Machine identity that owns this Session. */
    nodeId: string;
    /** Ordinary DSH Session id. */
    sessionId: string;
}
/** One internal symmetric link between the local node and a remote node. */
export interface LinkConfig {
    /** Stable link identifier shared by both machines. */
    id: string;
    /** Endpoint owned by the local node. */
    local: ParticipantConfig;
    /** Endpoint owned by the remote node. */
    remote: ParticipantConfig;
    /** Whether an unloaded target Session may be resumed for an incoming message. */
    allowResume?: boolean | undefined;
}
/** Loopback listener configuration. */
export interface ListenConfig {
    /** Literal loopback address. */
    host: string;
    /** TCP port, or 0 for an ephemeral port in tests. */
    port: number;
}
/** Loopback target dialed on demand when this node needs to send to a peer. */
export interface ConnectConfig {
    /** Literal loopback address. */
    host: string;
    /** Local TCP port forwarded by SSH to the peer listener. */
    port: number;
}
/** Remote node connection configuration. */
export interface PeerConfig {
    /** Credential reference resolving the shared peer token. */
    tokenRef: string;
    /** Optional loopback target used for on-demand outbound connections; presence never starts dialing. */
    connect?: ConnectConfig | undefined;
}
/** Transport timing and size limits. */
export interface TransportSettings {
    connectTimeoutMs?: number | undefined;
    handshakeTimeoutMs?: number | undefined;
    heartbeatIntervalMs?: number | undefined;
    idleTimeoutMs?: number | undefined;
    ackTimeoutMs?: number | undefined;
    maxFrameBytes?: number | undefined;
    maxMessagesPerMinute?: number | undefined;
}
/** Transport settings including internal endpoints, used by runtime construction. */
export interface TransportConfig extends TransportSettings {
    /** Loopback listener; omitted only when this node never accepts incoming connections. */
    listen?: ListenConfig | undefined;
    /** Peer configurations keyed by remote node id. */
    peers?: Record<string, PeerConfig> | undefined;
}
/** User-facing plugin configuration. Defaults are sufficient for automatic management. */
export interface Config {
    /** Absolute directory for durable message records; defaults under the DSH data directory. */
    stateDir?: string | undefined;
    /** Maximum UTF-8 bytes allowed for one message body. */
    maxMessageBytes?: number | undefined;
    /** Days to retain terminal message records before pruning them. */
    stateRetentionDays?: number | undefined;
    /** Optional transport tuning; endpoints and credentials are managed automatically. */
    transport?: TransportSettings | undefined;
}
/** Schemastery schema used by the Cordis loader. */
export declare const Config: Schema<Partial<Config>, Config>;
/** Resolved peer settings. */
export interface ResolvedPeerConfig {
    tokenRef: string;
    connect?: ConnectConfig;
}
/** Resolved transport timing and size limits without peer endpoints. */
export interface ResolvedTransportSettings {
    connectTimeoutMs: number;
    handshakeTimeoutMs: number;
    heartbeatIntervalMs: number;
    idleTimeoutMs: number;
    ackTimeoutMs: number;
    maxFrameBytes: number;
    maxMessagesPerMinute: number;
}
/** Resolved transport settings including endpoints and peer token references. */
export interface ResolvedTransportConfig extends ResolvedTransportSettings {
    listen?: ListenConfig;
    peers: Record<string, ResolvedPeerConfig>;
}
/** One generic link resolved for this node. */
export interface ResolvedLinkConfig extends LinkConfig {
    allowResume: boolean;
}
/** Resolved plugin settings owned by automatic management. */
export interface ResolvedConfig {
    stateDir: string;
    maxMessageBytes: number;
    stateRetentionDays: number;
    transport: ResolvedTransportSettings;
}
/** Low-level runtime input used by automatic management and focused runtime tests. */
export interface RuntimeConfigInput {
    nodeId: string;
    stateDir?: string | undefined;
    maxMessageBytes?: number | undefined;
    stateRetentionDays?: number | undefined;
    transport?: TransportConfig | undefined;
    links?: LinkConfig[] | undefined;
}
/** Fully validated configuration consumed by the generic communication runtime. */
export interface RuntimeConfig {
    nodeId: string;
    stateDir: string;
    maxMessageBytes: number;
    stateRetentionDays: number;
    transport: ResolvedTransportConfig;
    links: ResolvedLinkConfig[];
}
/**
 * Resolve plugin-owned settings for automatic Session communication. The
 * managed runtime supplies identities, links, and peer endpoints separately.
 * @param raw - loader-validated configuration.
 * @returns resolved limits and private state location.
 */
export declare function resolveConfig(raw?: Config): ResolvedConfig;
/**
 * Build and validate the low-level runtime configuration. This is an internal
 * seam used by automatic management and focused tests; it is not user-facing
 * plugin configuration.
 * @param raw - internal endpoints, links, and limits.
 * @returns validated runtime configuration.
 */
export declare function resolveRuntimeConfig(raw: RuntimeConfigInput): RuntimeConfig;
