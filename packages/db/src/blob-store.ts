import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface StoredBlobResult {
  sha256: string;
  sizeBytes: number;
  relativePath: string;
  absolutePath: string;
  deduplicated: boolean;
}

const SHA256_REGEX = /^[0-9a-f]{64}$/;

export function assertValidSha256(sha256: string): void {
  if (!SHA256_REGEX.test(sha256)) {
    throw new Error(`Invalid SHA-256 digest: ${sha256}`);
  }
}

/**
 * Content-addressed blob storage under `<dataDir>/blobs/<first2>/<sha256>` (no extension).
 * Uses same-volume atomic temp-file write + rename to prevent partial artifacts.
 */
export class BlobStore {
  private readonly blobsRoot: string;
  private readonly tmpRoot: string;

  constructor(dataDir: string) {
    this.blobsRoot = resolve(dataDir, 'blobs');
    this.tmpRoot = resolve(dataDir, 'blobs', '.tmp');
    mkdirSync(this.blobsRoot, { recursive: true });
    mkdirSync(this.tmpRoot, { recursive: true });
  }

  public getRelativePath(sha256: string): string {
    assertValidSha256(sha256);
    return `blobs/${sha256.slice(0, 2)}/${sha256}`;
  }

  public getAbsolutePath(sha256: string): string {
    assertValidSha256(sha256);
    return join(this.blobsRoot, sha256.slice(0, 2), sha256);
  }

  public has(sha256: string): boolean {
    assertValidSha256(sha256);
    return existsSync(this.getAbsolutePath(sha256));
  }

  public putBuffer(buffer: Uint8Array, maxBytes: number = 300 * 1024 * 1024): StoredBlobResult {
    if (buffer.byteLength > maxBytes) {
      throw new Error(`Blob size ${buffer.byteLength} exceeds limit ${maxBytes}`);
    }
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const targetDir = join(this.blobsRoot, sha256.slice(0, 2));
    const targetPath = join(targetDir, sha256);
    const relativePath = this.getRelativePath(sha256);

    if (existsSync(targetPath)) {
      const sizeBytes = statSync(targetPath).size;
      return {
        sha256,
        sizeBytes,
        relativePath,
        absolutePath: targetPath,
        deduplicated: true,
      };
    }

    mkdirSync(targetDir, { recursive: true });
    const tmpPath = join(this.tmpRoot, `${sha256}.${randomBytes(6).toString('hex')}.part`);
    try {
      writeFileSync(tmpPath, buffer);
      renameSync(tmpPath, targetPath);
    } catch (err) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      throw err;
    }

    return {
      sha256,
      sizeBytes: buffer.byteLength,
      relativePath,
      absolutePath: targetPath,
      deduplicated: false,
    };
  }
}
