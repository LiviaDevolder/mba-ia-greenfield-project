import { generatePublicId, PUBLIC_ID_LENGTH } from './public-id.util';

describe('generatePublicId', () => {
  it('should return 11 URL-safe characters', () => {
    const id = generatePublicId();
    expect(id).toHaveLength(PUBLIC_ID_LENGTH);
    expect(id).toMatch(/^[A-Za-z0-9_-]{11}$/);
  });

  it('should not repeat across 10 000 generated ids', () => {
    const ids = new Set(Array.from({ length: 10_000 }, generatePublicId));
    expect(ids.size).toBe(10_000);
  });
});
