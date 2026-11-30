import { ulid } from 'ulid';

export type ClientLeaseKind = 'desktop' | 'mcp' | 'tray' | 'cli';

export interface ActiveLease {
  leaseId: string;
  clientKind: ClientLeaseKind;
  acquiredAt: number;
  expiresAt: number;
}

export class LeaseManager {
  private readonly leases = new Map<string, ActiveLease>();
  private readonly defaultTtlMs: number;
  private idleTimer: NodeJS.Timeout | null = null;
  private inFlightWrites = 0;

  constructor(
    private readonly idleExitMs: number,
    private readonly onIdleExit: () => void,
    defaultTtlMs: number = 30_000,
  ) {
    this.defaultTtlMs = defaultTtlMs;
  }

  public acquire(clientKind: ClientLeaseKind, ttlMs?: number): ActiveLease {
    this.cancelIdleTimer();
    const now = Date.now();
    const ttl = Math.max(5_000, Math.min(ttlMs ?? this.defaultTtlMs, 300_000));
    const lease: ActiveLease = {
      leaseId: ulid(),
      clientKind,
      acquiredAt: now,
      expiresAt: now + ttl,
    };
    this.leases.set(lease.leaseId, lease);
    return lease;
  }

  public heartbeat(leaseId: string, ttlMs?: number): ActiveLease | null {
    const existing = this.leases.get(leaseId);
    if (!existing) return null;
    this.cancelIdleTimer();
    const now = Date.now();
    const ttl = Math.max(5_000, Math.min(ttlMs ?? this.defaultTtlMs, 300_000));
    existing.expiresAt = now + ttl;
    return existing;
  }

  public release(leaseId: string): boolean {
    const existed = this.leases.delete(leaseId);
    this.scheduleIdleExitIfNeeded();
    return existed;
  }

  public beginWrite(): void {
    this.inFlightWrites += 1;
    this.cancelIdleTimer();
  }

  public endWrite(): void {
    this.inFlightWrites = Math.max(0, this.inFlightWrites - 1);
    this.scheduleIdleExitIfNeeded();
  }

  public sweepExpired(now: number = Date.now()): number {
    let removed = 0;
    for (const [id, lease] of this.leases.entries()) {
      if (lease.expiresAt <= now) {
        this.leases.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.scheduleIdleExitIfNeeded();
    }
    return removed;
  }

  public countActive(now: number = Date.now()): number {
    this.sweepExpired(now);
    return this.leases.size;
  }

  public stop(): void {
    this.cancelIdleTimer();
  }

  private cancelIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleExitIfNeeded(): void {
    if (this.idleExitMs <= 0) return;
    if (this.leases.size > 0 || this.inFlightWrites > 0) return;
    if (this.idleTimer) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.sweepExpired();
      if (this.leases.size === 0 && this.inFlightWrites === 0) {
        this.onIdleExit();
      }
    }, this.idleExitMs);
    this.idleTimer.unref();
  }
}
