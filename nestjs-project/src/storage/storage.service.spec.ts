import { StorageService } from './storage.service';

describe('StorageService presigning hosts (unit, no network)', () => {
  const base = {
    region: 'us-east-1',
    accessKey: 'k',
    secretKey: 's',
    bucket: 'b',
  };
  const service = new StorageService({
    ...base,
    endpoint: 'http://minio:9000',
    publicEndpoint: 'http://localhost:9000',
  });

  it('should sign upload parts for the public endpoint', async () => {
    const url = await service.presignUploadPart(
      'videos/x/original.mp4',
      'up',
      3,
      600,
    );
    expect(new URL(url).origin).toBe('http://localhost:9000');
    expect(url).toContain('partNumber=3');
    expect(url).toContain('uploadId=up');
  });

  it('should sign worker reads for the internal endpoint', async () => {
    const url = await service.presignInternalGetObject(
      'videos/x/original.mp4',
      600,
    );
    expect(new URL(url).origin).toBe('http://minio:9000');
  });
});
