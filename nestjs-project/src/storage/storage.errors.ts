/** Errors raised by StorageService, translated from S3 error names. */
export class StorageInvalidRangeError extends Error {
  constructor() {
    super('Requested range not satisfiable');
    this.name = 'StorageInvalidRangeError';
  }
}

export class StorageInvalidPartsError extends Error {
  constructor(detail: string) {
    super(`Invalid multipart upload parts: ${detail}`);
    this.name = 'StorageInvalidPartsError';
  }
}

export class StorageNoSuchUploadError extends Error {
  constructor() {
    super('Multipart upload does not exist');
    this.name = 'StorageNoSuchUploadError';
  }
}
