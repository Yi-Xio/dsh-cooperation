import { createConnection } from 'node:net';
/**
 * Open one plain TCP socket to a configured loopback dial target.
 *
 * Authentication and framing start only after this resolves. The caller owns
 * the returned socket and must close it if it is not handed to a peer connection.
 * @param target - local loopback endpoint forwarded to the peer listener.
 * @param options - connect timeout and owning transport cancellation.
 * @returns a connected, unauthenticated socket.
 */
export function connectLoopbackSocket(target, options) {
    if (options.signal.aborted)
        return Promise.reject(new Error('collaboration transport is stopped'));
    return new Promise((resolve, reject) => {
        const socket = createConnection({ host: target.host, port: target.port });
        let settled = false;
        const finish = (error) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            options.signal.removeEventListener('abort', onAbort);
            socket.off('error', onError);
            socket.off('connect', onConnect);
            if (error !== undefined) {
                socket.destroy();
                reject(error);
            }
            else {
                resolve(socket);
            }
        };
        const onAbort = () => finish(new Error('collaboration transport is stopped'));
        const onError = () => finish(new Error('connection failed'));
        const onConnect = () => finish();
        socket.once('error', onError);
        socket.once('connect', onConnect);
        const timer = setTimeout(() => finish(new Error('connection timed out')), options.timeoutMs);
        timer.unref();
        options.signal.addEventListener('abort', onAbort, { once: true });
    });
}
//# sourceMappingURL=dialer.js.map