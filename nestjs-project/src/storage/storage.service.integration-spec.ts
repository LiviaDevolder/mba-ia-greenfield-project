import { randomBytes } from 'crypto';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import storageConfig from '../config/storage.config';
import {
  StorageInvalidPartsError,
  StorageInvalidRangeError,
} from './storage.errors';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

const MIB = 1024 * 1024;

async function putPart(url: string, body: Buffer): Promise<string> {
  const res = await fetch(url, { method: 'PUT', body: new Uint8Array(body) });
  expect(res.status).toBe(200);
  return res.headers.get('etag') as string;
}

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks);
}

describe('StorageService (integration, real MinIO)', () => {
  let storage: StorageService;
  const keysToClean: string[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
        StorageModule,
      ],
    }).compile();
    await moduleRef.init();
    storage = moduleRef.get(StorageService);
  });

  afterAll(async () => {
    for (const key of keysToClean) await storage.deleteObject(key);
  });

  it('should complete a presigned multipart upload and serve exact byte ranges', async () => {
    const key = `tests/${randomBytes(6).toString('hex')}/multipart.bin`;
    keysToClean.push(key);
    const part1 = randomBytes(5 * MIB);
    const part2 = randomBytes(1 * MIB);

    const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
    const url1 = await storage.presignUploadPart(key, uploadId, 1, 600);
    const url2 = await storage.presignUploadPart(key, uploadId, 2, 600);
    const etag1 = await putPart(url1, part1);
    const etag2 = await putPart(url2, part2);

    const listed = await storage.listParts(key, uploadId);
    expect(listed.map((p) => p.partNumber)).toEqual([1, 2]);
    expect(listed[0].size).toBe(5 * MIB);

    await storage.completeMultipartUpload(key, uploadId, [
      { partNumber: 2, etag: etag2 },
      { partNumber: 1, etag: etag1 },
    ]);

    const head = await storage.headObject(key);
    expect(head?.contentLength).toBe(6 * MIB);
    expect(head?.contentType).toBe('video/mp4');

    const whole = Buffer.concat([part1, part2]);
    const ranged = await storage.getObject(key, 'bytes=10-109');
    expect(ranged.statusCode).toBe(206);
    expect(ranged.contentRange).toBe(`bytes 10-109/${6 * MIB}`);
    expect((await readAll(ranged.body)).equals(whole.subarray(10, 110))).toBe(
      true,
    );

    const full = await storage.getObject(key);
    expect(full.statusCode).toBe(200);
    expect(full.contentLength).toBe(6 * MIB);
    full.body.destroy();
  });

  it('should reject an out-of-bounds range', async () => {
    const key = `tests/${randomBytes(6).toString('hex')}/small.txt`;
    keysToClean.push(key);
    await storage.putObject(key, Buffer.from('hello'), 'text/plain');
    await expect(
      storage.getObject(key, 'bytes=100-200'),
    ).rejects.toBeInstanceOf(StorageInvalidRangeError);
  });

  it('should reject completion with a wrong ETag', async () => {
    const key = `tests/${randomBytes(6).toString('hex')}/bad.bin`;
    const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
    const url = await storage.presignUploadPart(key, uploadId, 1, 600);
    await putPart(url, randomBytes(1 * MIB));
    await expect(
      storage.completeMultipartUpload(key, uploadId, [
        { partNumber: 1, etag: '"deadbeef"' },
      ]),
    ).rejects.toBeInstanceOf(StorageInvalidPartsError);
    await storage.abortMultipartUpload(key, uploadId);
  });

  it('should abort a multipart upload and return null for a missing object', async () => {
    const key = `tests/${randomBytes(6).toString('hex')}/aborted.bin`;
    const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
    await storage.abortMultipartUpload(key, uploadId);
    await expect(storage.listParts(key, uploadId)).rejects.toThrow();
    expect(await storage.headObject(key)).toBeNull();
  });
});
