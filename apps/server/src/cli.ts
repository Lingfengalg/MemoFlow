import { EngineAlreadyRunningError } from './lock.js';
import { startLocalEngine } from './engine.js';

function parseArg(prefix: string): string | undefined {
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

async function main(): Promise<void> {
  const mode = parseArg('--mode=') ?? 'local';
  if (mode !== 'local') {
    console.error(`Mode '${mode}' is scheduled for Phase 3.`);
    process.exit(2);
  }

  const dataDir = parseArg('--data-dir=');
  const idleRaw = parseArg('--idle-exit-ms=');
  const idleExitMs = idleRaw !== undefined ? Number(idleRaw) : 15_000;
  const allowDevOrigin = parseArg('--allow-dev-origin=');

  try {
    const engine = await startLocalEngine({
      dataDir,
      idleExitMs: Number.isFinite(idleExitMs) ? idleExitMs : 15_000,
      allowDevOrigin,
    });

    const handleSignal = () => {
      void engine.close().finally(() => process.exit(0));
    };
    process.on('SIGINT', handleSignal);
    process.on('SIGTERM', handleSignal);

    // Emit structured JSON ready line only to stdout (no token!)
    process.stdout.write(
      `${JSON.stringify({
        event: 'engine_ready',
        instanceId: engine.instanceId,
        port: engine.port,
        protocolVersion: engine.discovery.protocolVersion,
        schemaVersion: engine.discovery.schemaVersion,
      })}\n`,
    );
  } catch (err) {
    if (err instanceof EngineAlreadyRunningError) {
      // Another instance legitimately won the OS exclusive lock; exit cleanly with distinct code 20
      process.exit(20);
    }
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
  }
}

void main();
