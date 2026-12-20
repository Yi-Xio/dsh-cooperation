// Supervised OpenSSH child. The IPC channel to the DSH Host is the parent
// lifetime signal: if the Host is killed abruptly the channel closes and this
// guard terminates the owned SSH process instead of leaving an orphan tunnel.
import { spawn } from 'node:child_process';
function decodeArguments() {
    const encoded = process.argv[3];
    if (typeof encoded !== 'string' || encoded.length === 0)
        return [];
    try {
        const value = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
        return Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : [];
    }
    catch {
        return [];
    }
}
const command = process.argv[2];
const args = decodeArguments();
if (typeof command !== 'string' || command.length === 0 || args.length === 0)
    process.exit(64);
let child;
try {
    child = spawn(command, args, { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true });
}
catch {
    process.exit(1);
}
let stopping = false;
let killTimer;
function stop() {
    if (stopping)
        return;
    stopping = true;
    if (child.exitCode !== null || child.signalCode !== null)
        return;
    try {
        child.kill('SIGTERM');
    }
    catch { /* already gone */ }
    // The owning tunnel manager waits longer than this grace period before it
    // escalates the guard itself, so a stubborn SSH child is still reaped here.
    killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
            try {
                child.kill('SIGKILL');
            }
            catch { /* already gone */ }
        }
    }, 1500);
    killTimer.unref();
}
process.on('disconnect', stop);
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
child.once('error', () => process.exit(1));
child.once('exit', (code, signal) => {
    if (killTimer !== undefined)
        clearTimeout(killTimer);
    if (stopping)
        process.exit(0);
    process.exit(code ?? (signal === null ? 1 : 0));
});
//# sourceMappingURL=ssh-guard.js.map