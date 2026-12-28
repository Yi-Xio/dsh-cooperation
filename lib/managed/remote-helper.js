// Self-contained helper executed by the remote Node runtime over SSH. It reads
// only the plugin-owned private discovery file and sends one authenticated
// loopback control request. It is never sent credentials on its command line.
import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
function failure(code, message) {
    return { ok: false, error: { code, message } };
}
function validSessionControlRequest(request) {
    if ((request.action !== 'inspect' && request.action !== 'rename' && request.action !== 'create')
        || request.request === null || typeof request.request !== 'object')
        return false;
    const payload = request.request;
    if (request.action === 'inspect') {
        return typeof payload.sessionId === 'string' && payload.sessionId.length > 0 && payload.sessionId.length <= 256;
    }
    if (request.action === 'rename') {
        return typeof payload.sessionId === 'string' && payload.sessionId.length > 0 && payload.sessionId.length <= 256
            && typeof payload.title === 'string' && payload.title.length <= 32768;
    }
    return typeof payload.operationId === 'string' && payload.operationId.length > 0 && payload.operationId.length <= 128
        && typeof payload.requesterNodeId === 'string' && payload.requesterNodeId.length > 0 && payload.requesterNodeId.length <= 256
        && typeof payload.requesterSessionId === 'string' && payload.requesterSessionId.length > 0 && payload.requesterSessionId.length <= 256
        && typeof payload.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(payload.fingerprint)
        && typeof payload.plannedSessionId === 'string' && payload.plannedSessionId.length > 0 && payload.plannedSessionId.length <= 256
        && (payload.title === undefined || typeof payload.title === 'string' && payload.title.length <= 32768);
}
async function stateDirFor(request) {
    if (typeof request.stateDir === 'string' && request.stateDir.length > 0) {
        return resolve(request.stateDir);
    }
    // The running plugin publishes a tiny locator under the operating-system
    // home. This makes a custom DSH_HOME discoverable without putting paths or
    // secrets in SSH command arguments.
    const locatorDir = typeof request.locatorDir === 'string' && request.locatorDir.length > 0
        ? resolve(request.locatorDir)
        : join(homedir(), '.dsh', 'dsh-cooperation');
    try {
        const locator = JSON.parse(await readFile(join(locatorDir, 'locator.json'), 'utf8'));
        if (locator !== null && typeof locator === 'object'
            && typeof locator.stateDir === 'string') {
            const stateDir = locator.stateDir;
            if (stateDir.trim().length > 0)
                return resolve(stateDir);
        }
    }
    catch {
        // Older installs and default homes fall back to the DSH home convention.
    }
    const home = process.env.DSH_HOME;
    const root = typeof home === 'string' && home.trim().length > 0 ? resolve(home) : join(homedir(), '.dsh');
    return join(root, 'data', 'dsh-cooperation');
}
async function readDiscovery(request) {
    let parsed;
    try {
        parsed = JSON.parse(await readFile(join(await stateDirFor(request), 'managed.json'), 'utf8'));
    }
    catch {
        return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null)
        return undefined;
    const { controlPort, controlSecret } = parsed;
    if (typeof controlPort !== 'number' || !Number.isInteger(controlPort) || controlPort <= 0
        || controlPort > 65535 || typeof controlSecret !== 'string' || controlSecret.length < 32) {
        return undefined;
    }
    return { controlPort, controlSecret };
}
/**
 * Relay one invitation to the already running remote plugin.
 * @param request - action and invitation relayed over the encrypted SSH command channel.
 * @returns the remote plugin's structured response.
 */
export async function run(request) {
    if (request === null || typeof request !== 'object'
        || (request.action !== 'invite' && request.action !== 'remove'
            && request.action !== 'inspect' && request.action !== 'rename' && request.action !== 'create')) {
        return failure('REMOTE_HELPER_INVALID', 'remote helper received an invalid request');
    }
    if (request.action === 'invite' && (request.invite === undefined || typeof request.invite !== 'object')) {
        return failure('REMOTE_HELPER_INVALID', 'remote helper received an invalid invite');
    }
    if (request.action === 'remove' && (request.remove === undefined || typeof request.remove !== 'object')) {
        return failure('REMOTE_HELPER_INVALID', 'remote helper received an invalid removal request');
    }
    if ((request.action === 'inspect' || request.action === 'rename' || request.action === 'create')
        && !validSessionControlRequest(request)) {
        return failure('REMOTE_HELPER_INVALID', 'remote helper received an invalid Session control request');
    }
    const discovery = await readDiscovery(request);
    if (discovery === undefined) {
        return failure('REMOTE_PLUGIN_NOT_READY', 'the collaboration plugin is not running on the remote host or its private discovery state is unavailable');
    }
    return new Promise((resolveResponse) => {
        const socket = connect({ host: '127.0.0.1', port: discovery.controlPort });
        let buffer = Buffer.alloc(0);
        let settled = false;
        const finish = (value) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            resolveResponse(value);
        };
        const controlTimeoutMs = request.action === 'invite' || request.action === 'remove' ? 20000 : 60000;
        const timer = setTimeout(() => finish(failure('REMOTE_PLUGIN_TIMEOUT', 'remote plugin did not answer in time')), controlTimeoutMs);
        timer.unref();
        socket.once('connect', () => {
            let envelope;
            if (request.action === 'invite') {
                envelope = { action: 'invite', secret: discovery.controlSecret, invite: request.invite };
            }
            else if (request.action === 'remove') {
                envelope = {
                    action: 'remove',
                    secret: discovery.controlSecret,
                    requesterNodeId: request.remove.requesterNodeId,
                    ...(request.remove.linkId === undefined ? {} : { linkId: request.remove.linkId }),
                };
            }
            else {
                envelope = { action: request.action, secret: discovery.controlSecret, request: request.request };
            }
            socket.write(`${JSON.stringify(envelope)}\n`);
        });
        socket.on('data', (chunk) => {
            buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
            if (buffer.length > 262144) {
                finish(failure('REMOTE_PLUGIN_INVALID_RESPONSE', 'remote plugin response was too large'));
                return;
            }
            const newline = buffer.indexOf(10);
            if (newline < 0)
                return;
            try {
                const parsed = JSON.parse(buffer.subarray(0, newline).toString('utf8'));
                if (parsed !== null && typeof parsed === 'object' && 'ok' in parsed
                    && parsed.ok === true && 'result' in parsed) {
                    finish({ ok: true, result: parsed.result });
                    return;
                }
                if (parsed !== null && typeof parsed === 'object' && parsed.ok === false) {
                    const candidate = parsed.error;
                    if (typeof candidate?.code === 'string' && typeof candidate.message === 'string') {
                        finish({ ok: false, error: { code: candidate.code, message: candidate.message } });
                        return;
                    }
                }
            }
            catch {
                // Reported below as an invalid response.
            }
            finish(failure('REMOTE_PLUGIN_INVALID_RESPONSE', 'remote plugin answered with an invalid response'));
        });
        socket.once('error', () => finish(failure('REMOTE_PLUGIN_UNAVAILABLE', 'the collaboration plugin control endpoint on the remote host was not reachable')));
        socket.once('close', () => finish(failure('REMOTE_PLUGIN_UNAVAILABLE', 'the remote plugin closed the control connection without answering')));
    });
}
//# sourceMappingURL=remote-helper.js.map