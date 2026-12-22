import {
  IsInt,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateVideoDto {
  /** Original file name, used for the storage key extension and downloads. */
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  filename: string;

  /** Declared MIME type; must be a `video/*` type. */
  @IsString()
  @Matches(/^video\/[\w.+-]+$/, {
    message: 'contentType must be a video/* type',
  })
  contentType: string;

  /** Declared file size in bytes (validated against the 10 GiB limit). */
  @IsInt()
  @Min(1)
  sizeBytes: number;

  /** Optional title; defaults to the file name without extension. */
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  title?: string;
}
