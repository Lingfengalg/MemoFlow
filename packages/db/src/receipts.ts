import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export class IdempotencyConflictError extends Error {
  public readonly statusCode = 409;
  constructor(public readonly opId: string) {
    super(`Command op_id '${opId}' was previously committed with a different payload.`);
    this.name = 'IdempotencyConflictError';
  }
}

export class DomainValidationError extends Error {
  public readonly statusCode = 422;
  constructor(message: string, public readonly details?: unknown) {
    super(message);
    this.name = 'DomainValidationError';
  }
}

export class DomainConflictError extends Error {
  public readonly statusCode = 409;
  constructor(message: string, public readonly details?: unknown) {
    super(message);
    this.name = 'DomainConflictError';
  }
}

export class DomainNotFoundError extends Error {
  public readonly statusCode = 404;
  constructor(message: string) {
    super(message);
    this.name = 'DomainNotFoundError';
  }
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) {
      sorted[key] = canonicalize(v);
    }
  }
  return sorted;
}

export function hashCanonicalRequest(actionName: string, payload: unknown): string {
  const raw = JSON.stringify({ action: actionName, payload: canonicalize(payload) });
  return createHash('sha256').update(raw).digest('hex');
}

export interface CommandOutcome<T> {
  opId: string;
  replayed: boolean;
  result: T;
}

/**
 * Executes a state-mutating database command inside a single `BEGIN IMMEDIATE` transaction
 * guarded by `command_receipts(op_id, request_hash, result_json)`.
 */
export function runIdempotentCommand<T>(
  db: DatabaseSync,
  opId: string,
  actionName: string,
  payload: unknown,
  executor: () => T,
): CommandOutcome<T> {
  if (!opId || opId.trim().length === 0) {
    throw new DomainValidationError('Missing required opId for mutating command.');
  }
  const requestHash = hashCanonicalRequest(actionName, payload);

  db.exec('BEGIN IMMEDIATE;');
  try {
    const existing = db
      .prepare('SELECT request_hash, result_json FROM command_receipts WHERE op_id = ?')
      .get(opId) as { request_hash: string; result_json: string } | undefined;

    if (existing) {
      db.exec('COMMIT;');
      if (existing.request_hash !== requestHash) {
        throw new IdempotencyConflictError(opId);
      }
      return {
        opId,
        replayed: true,
        result: JSON.parse(existing.result_json) as T,
      };
    }

    const result = executor();
    const serialized = JSON.stringify(result);
    db.prepare(
      'INSERT INTO command_receipts(op_id, request_hash, result_json) VALUES (?, ?, ?)',
    ).run(opId, requestHash, serialized);
    db.exec('COMMIT;');
    return {
      opId,
      replayed: false,
      result: JSON.parse(serialized) as T,
    };
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore if already rolled back
    }
    throw err;
  }
}
