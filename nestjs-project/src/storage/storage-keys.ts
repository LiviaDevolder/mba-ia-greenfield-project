import { extname } from 'path';

export function videoObjectKey(videoId: string, filename: string): string {
  const ext = extname(filename)
    .toLowerCase()
    .replace(/[^a-z0-9.]/g, '');
  return `videos/${videoId}/original${ext}`;
}

export function thumbnailObjectKey(videoId: string): string {
  return `thumbnails/${videoId}.jpg`;
}
