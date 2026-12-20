import { isAbsolute } from 'node:path';
import Schema from '@deepseek-ai/schemastery';
import { dshPath } from '@deepseek-ai/dsh-home-paths';
import { isCredentialRefName, isLoopbackHost, isSafeIdentifier } from './shared/validation.js';
const positiveMs = Schema.natural().min(1).max(2_147_483_647);
const tuningSchema = Schema.object({
    connectTimeoutMs: positiveMs.default(5000),
    handshakeTimeoutMs: positiveMs.default(5000),
    heartbeatIntervalMs: positiveMs.default(15000),
    idleTimeoutMs: positiveMs.default(45000),
    ackTimeoutMs: positiveMs.default(30000),
    maxFrameBytes: Schema.natural().min(1024).max(8 * 1024 * 1024).default(262144),
    maxMessagesPerMinute: Schema.natural().min(1).max(10000).default(60),
});
/** Schemastery schema used by the Cordis loader. */
export const Config = Schema.object({
    stateDir: Schema.string(),
    maxMessageBytes: Schema.natural().min(512).max(1_048_576).default(32768),
    stateRetentionDays: Schema.natural().min(1).max(3650).default(30),
    transport: tuningSchema,
});
function assertIdentifier(value, label) {
    if (!isSafeIdentifier(value))
        throw new Error(`${label} must be a non-empty protocol identifier`);
}
function assertLoopback(host, label) {
    if (!isLoopbackHost(host)) {
        throw new Error(`${label} must be a literal loopback address such as 127.0.0.1 or ::1`);
    }
}
function assertPort(port, label, allowZero) {
    if (!Number.isInteger(port) || port < (allowZero ? 0 : 1) || port > 65535) {
        throw new Error(`${label} must be an integer between ${allowZero ? 0 : 1} and 65535`);
    }
}
function resolvePathAndLimits(raw) {
    const stateDir = raw.stateDir ?? dshPath('data', 'dsh-cooperation');
    if (!isAbsolute(stateDir))
        throw new Error('stateDir must be an absolute path');
    return {
        stateDir,
        maxMessageBytes: raw.maxMessageBytes ?? 32768,
        stateRetentionDays: raw.stateRetentionDays ?? 30,
    };
}
function resolveTuning(raw) {
    const tuning = {
        connectTimeoutMs: raw?.connectTimeoutMs ?? 5000,
        handshakeTimeoutMs: raw?.handshakeTimeoutMs ?? 5000,
        heartbeatIntervalMs: raw?.heartbeatIntervalMs ?? 15000,
        idleTimeoutMs: raw?.idleTimeoutMs ?? 45000,
        ackTimeoutMs: raw?.ackTimeoutMs ?? 30000,
        maxFrameBytes: raw?.maxFrameBytes ?? 262144,
        maxMessagesPerMinute: raw?.maxMessagesPerMinute ?? 60,
    };
    if (tuning.idleTimeoutMs <= tuning.heartbeatIntervalMs) {
        throw new Error('transport.idleTimeoutMs must be greater than transport.heartbeatIntervalMs');
    }
    return tuning;
}
/**
 * Resolve plugin-owned settings for automatic Session communication. The
 * managed runtime supplies identities, links, and peer endpoints separately.
 * @param raw - loader-validated configuration.
 * @returns resolved limits and private state location.
 */
export function resolveConfig(raw = {}) {
    const value = Config(raw);
    const limits = resolvePathAndLimits(value);
    const transport = resolveTuning(value.transport);
    if (transport.maxFrameBytes < limits.maxMessageBytes * 2 + 8192) {
        throw new Error('transport.maxFrameBytes is too small for the configured maxMessageBytes');
    }
    return { ...limits, transport };
}
/**
 * Build and validate the low-level runtime configuration. This is an internal
 * seam used by automatic management and focused tests; it is not user-facing
 * plugin configuration.
 * @param raw - internal endpoints, links, and limits.
 * @returns validated runtime configuration.
 */
export function resolveRuntimeConfig(raw) {
    assertIdentifier(raw.nodeId, 'nodeId');
    const limits = resolvePathAndLimits(raw);
    const transportRaw = raw.transport ?? {};
    const transport = resolveTuning(transportRaw);
    if (transport.maxFrameBytes < limits.maxMessageBytes * 2 + 8192) {
        throw new Error('transport.maxFrameBytes is too small for the configured maxMessageBytes');
    }
    const peers = {};
    for (const [peerId, peer] of Object.entries(transportRaw.peers ?? {})) {
        assertIdentifier(peerId, 'peer id');
        if (peerId === raw.nodeId)
            throw new Error('a node cannot configure itself as a peer');
        if (!isCredentialRefName(peer.tokenRef)) {
            throw new Error(`tokenRef for peer "${peerId}" must be a POSIX environment variable name`);
        }
        if (peer.connect !== undefined) {
            assertLoopback(peer.connect.host, `connect host for peer "${peerId}"`);
            assertPort(peer.connect.port, `connect port for peer "${peerId}"`, false);
            peers[peerId] = { tokenRef: peer.tokenRef, connect: { ...peer.connect } };
        }
        else {
            peers[peerId] = { tokenRef: peer.tokenRef };
        }
    }
    const listen = transportRaw.listen === undefined
        ? undefined
        : { host: transportRaw.listen.host, port: transportRaw.listen.port };
    if (listen !== undefined) {
        assertLoopback(listen.host, 'listen host');
        assertPort(listen.port, 'listen port', true);
    }
    if (listen === undefined && Object.values(peers).some(peer => peer.connect === undefined)) {
        throw new Error('without a listener, every configured peer needs a loopback connect target');
    }
    const links = [];
    const seenIds = new Set();
    const seenEndpoints = new Set();
    for (const link of raw.links ?? []) {
        assertIdentifier(link.id, 'link id');
        if (seenIds.has(link.id))
            throw new Error(`duplicate link id "${link.id}"`);
        seenIds.add(link.id);
        for (const [label, participant] of [['local', link.local], ['remote', link.remote]]) {
            assertIdentifier(participant.nodeId, `${label} nodeId in link "${link.id}"`);
            assertIdentifier(participant.sessionId, `${label} sessionId in link "${link.id}"`);
        }
        if (link.local.nodeId !== raw.nodeId) {
            throw new Error(`link "${link.id}" local participant must belong to node "${raw.nodeId}"`);
        }
        if (link.remote.nodeId === raw.nodeId) {
            throw new Error(`link "${link.id}" remote participant must belong to another node; local messaging uses session_send_message`);
        }
        if (peers[link.remote.nodeId] === undefined) {
            throw new Error(`link "${link.id}" references unconfigured peer node "${link.remote.nodeId}"`);
        }
        const endpoints = `${link.local.sessionId}\u0000${link.remote.nodeId}\u0000${link.remote.sessionId}`;
        if (seenEndpoints.has(endpoints)) {
            throw new Error(`only one link may connect the same pair of Sessions (duplicate endpoints in link "${link.id}")`);
        }
        seenEndpoints.add(endpoints);
        links.push({
            id: link.id,
            local: { ...link.local },
            remote: { ...link.remote },
            allowResume: link.allowResume ?? false,
        });
    }
    return {
        nodeId: raw.nodeId,
        ...limits,
        transport: { ...transport, ...(listen === undefined ? {} : { listen }), peers },
        links,
    };
}
//# sourceMappingURL=config.js.map