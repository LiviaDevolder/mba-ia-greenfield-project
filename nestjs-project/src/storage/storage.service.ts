import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Readable } from 'stream';
import storageConfig from '../config/storage.config';
import {
  StorageInvalidPartsError,
  StorageInvalidRangeError,
  StorageNoSuchUploadError,
} from './storage.errors';

export interface UploadedPart {
  partNumber: number;
  size: number;
  etag: string;
}

export interface CompletedPart {
  partNumber: number;
  etag: string;
}

export interface StoredObject {
  body: Readable;
  contentLength: number;
  contentRange?: string;
  contentType?: string;
  etag?: string;
  statusCode: 200 | 206;
}

export interface ObjectHead {
  contentLength: number;
  contentType?: string;
}

const BUCKET_READY_ATTEMPTS = 15;
const BUCKET_READY_DELAY_MS = 1000;

function errorName(err: unknown): string {
  return (err as { name?: string })?.name ?? '';
}

function httpStatus(err: unknown): number | undefined {
  return (err as { $metadata?: { httpStatusCode?: number } })?.$metadata
    ?.httpStatusCode;
}

/**
 * Single entry point for every S3 operation (TD-03).
 *
 * Two clients are kept on purpose: `client` talks to the internal endpoint (the
 * Compose service name) for server-side I/O, while `presignClient` signs URLs
 * for the endpoint the *client* can reach. Presigning is a local computation,
 * so the public endpoint never needs to be reachable from this container.
 */
@Injectable()
export class StorageService implements OnModuleInit {
  private readonly logger = new Logger(StorageService.name);
  private readonly client: S3Client;
  private readonly presignClient: S3Client;
  private readonly bucket: string;

  constructor(
    @Inject(storageConfig.KEY)
    private readonly config: ConfigType<typeof storageConfig>,
  ) {
    const common = {
      region: config.region,
      forcePathStyle: true,
      credentials: {
        accessKeyId: config.accessKey,
        secretAccessKey: config.secretKey,
      },
    };
    this.client = new S3Client({ ...common, endpoint: config.endpoint });
    this.presignClient = new S3Client({
      ...common,
      endpoint: config.publicEndpoint,
    });
    this.bucket = config.bucket;
  }

  async onModuleInit(): Promise<void> {
    await this.ensureBucket();
  }

  /** Creates the bucket when missing; retries while the storage service boots. */
  async ensureBucket(): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= BUCKET_READY_ATTEMPTS; attempt++) {
      try {
        await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
        return;
      } catch (headErr) {
        lastError = headErr;
        if (httpStatus(headErr) === 404 || errorName(headErr) === 'NotFound') {
          try {
            await this.client.send(
              new CreateBucketCommand({ Bucket: this.bucket }),
            );
            this.logger.log(`Bucket "${this.bucket}" created`);
            return;
          } catch (createErr) {
            const name = errorName(createErr);
            if (
              name === 'BucketAlreadyOwnedByYou' ||
              name === 'BucketAlreadyExists'
            ) {
              return;
            }
            lastError = createErr;
          }
        }
      }
      await new Promise((resolve) =>
        setTimeout(resolve, BUCKET_READY_DELAY_MS),
      );
    }
    throw lastError;
  }

  async createMultipartUpload(
    key: string,
    contentType: string,
  ): Promise<string> {
    const out = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: contentType,
      }),
    );
    return out.UploadId as string;
  }

  presignUploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    expiresInSeconds: number,
    contentLength?: number,
  ): Promise<string> {
    // ContentLength is a signed header: storage rejects a part of another size.
    return getSignedUrl(
      this.presignClient,
      new UploadPartCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        ContentLength: contentLength,
      }),
      { expiresIn: expiresInSeconds },
    );
  }

  async listParts(key: string, uploadId: string): Promise<UploadedPart[]> {
    const parts: UploadedPart[] = [];
    let marker: string | undefined;
    try {
      for (;;) {
        const out = await this.client.send(
          new ListPartsCommand({
            Bucket: this.bucket,
            Key: key,
            UploadId: uploadId,
            PartNumberMarker: marker,
          }),
        );
        for (const p of out.Parts ?? []) {
          parts.push({
            partNumber: p.PartNumber as number,
            size: Number(p.Size ?? 0),
            etag: p.ETag as string,
          });
        }
        if (!out.IsTruncated) return parts;
        marker = out.NextPartNumberMarker;
      }
    } catch (err) {
      if (errorName(err) === 'NoSuchUpload')
        throw new StorageNoSuchUploadError();
      throw err;
    }
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: CompletedPart[],
  ): Promise<void> {
    const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    try {
      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: {
            Parts: ordered.map((p) => ({
              PartNumber: p.partNumber,
              ETag: p.etag,
            })),
          },
        }),
      );
    } catch (err) {
      const name = errorName(err);
      if (name === 'NoSuchUpload') throw new StorageNoSuchUploadError();
      if (
        name === 'InvalidPart' ||
        name === 'InvalidPartOrder' ||
        name === 'EntityTooSmall' ||
        name === 'MalformedXML'
      ) {
        throw new StorageInvalidPartsError(name);
      }
      throw err;
    }
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    try {
      await this.client.send(
        new AbortMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
        }),
      );
    } catch (err) {
      if (errorName(err) === 'NoSuchUpload') return;
      throw err;
    }
  }

  /** Returns `null` when the object does not exist. */
  async headObject(key: string): Promise<ObjectHead | null> {
    try {
      const out = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return {
        contentLength: Number(out.ContentLength ?? 0),
        contentType: out.ContentType,
      };
    } catch (err) {
      if (httpStatus(err) === 404 || errorName(err) === 'NotFound') return null;
      throw err;
    }
  }

  async getObject(key: string, range?: string): Promise<StoredObject> {
    try {
      const out = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: range }),
      );
      return {
        body: out.Body as Readable,
        contentLength: Number(out.ContentLength ?? 0),
        contentRange: out.ContentRange,
        contentType: out.ContentType,
        etag: out.ETag,
        statusCode: out.$metadata.httpStatusCode === 206 ? 206 : 200,
      };
    } catch (err) {
      if (errorName(err) === 'InvalidRange' || httpStatus(err) === 416) {
        throw new StorageInvalidRangeError();
      }
      throw err;
    }
  }

  async putObject(
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  async deleteObject(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
  }

  /**
   * Presigned GET for the *worker*: signed for the internal endpoint so FFmpeg
   * inside the Compose network can read it with HTTP range requests.
   */
  presignInternalGetObject(
    key: string,
    expiresInSeconds: number,
  ): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: expiresInSeconds },
    );
  }
}
