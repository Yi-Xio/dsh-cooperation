import { createServer } from 'node:net';
/**
 * Own one loopback TCP listener and hand raw accepted sockets to the transport.
 *
 * Framing, authentication and peer selection are intentionally outside
 * this class so the server lifecycle stays independent from peer state.
 */
export class LoopbackListener {
    onSocket;
    onError;
    server;
    addressValue;
    /**
     * @param onSocket - receives each accepted socket until the listener closes.
     * @param onError - receives sanitized listener errors after activation.
     */
    constructor(onSocket, onError) {
        this.onSocket = onSocket;
        this.onError = onError;
    }
    /** Bound address, or undefined before start and after close. */
    get address() {
        return this.addressValue === undefined ? undefined : { ...this.addressValue };
    }
    /**
     * Bind the loopback port. A bind failure rejects activation.
     * @param host - literal loopback host.
     * @param port - TCP port, or 0 for an ephemeral test port.
     * @returns the actual bound address.
     */
    async start(host, port) {
        if (this.server !== undefined)
            throw new Error('loopback listener is already started');
        const server = createServer({ allowHalfOpen: false }, socket => this.onSocket(socket));
        this.server = server;
        await new Promise((resolve, reject) => {
            const onError = (error) => {
                server.off('listening', onListening);
                reject(error);
            };
            const onListening = () => {
                server.off('error', onError);
                resolve();
            };
            server.once('error', onError);
            server.once('listening', onListening);
            server.listen({ host, port });
        }).catch((error) => {
            this.server = undefined;
            throw error;
        });
        const address = server.address();
        if (address === null || typeof address === 'string') {
            await this.close();
            throw new Error('loopback listener did not report a TCP address');
        }
        this.addressValue = { host: address.address, port: address.port };
        server.on('error', error => this.onError(error));
        return { ...this.addressValue };
    }
    /** Stop accepting sockets and wait for the listener handle to close. */
    async close() {
        const server = this.server;
        this.server = undefined;
        this.addressValue = undefined;
        if (server === undefined)
            return;
        await new Promise((resolve) => {
            if (!server.listening) {
                resolve();
                return;
            }
            server.close(() => resolve());
        });
    }
}
//# sourceMappingURL=listener.js.map