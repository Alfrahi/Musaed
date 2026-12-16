// Tests for the attachment-image conversion used by the chat send pipeline:
// stored values (data URLs or legacy raw base64) → bare base64 the vision
// runners decode, with unusable values skipped instead of sent.
import { describe, it, expect } from 'vitest';
import { attachmentImageSrc, toOllamaBase64Image, toOllamaPayloadImages } from './image-attachment';

describe('attachmentImageSrc', () => {
  it('keeps data URLs verbatim for display', () => {
    const stored = 'data:image/jpeg;base64,QUJDRA==';
    expect(attachmentImageSrc(stored)).toBe(stored);
  });

  it('wraps legacy raw base64 in a displayable data URL', () => {
    expect(attachmentImageSrc('QUJDRA==')).toBe('data:image/png;base64,QUJDRA==');
  });
});

describe('toOllamaBase64Image', () => {
  it('strips the data-URL prefix from a raster attachment', () => {
    expect(toOllamaBase64Image('data:image/png;base64,AAECAw==')).toBe('AAECAw==');
  });

  it('passes legacy raw base64 through unchanged', () => {
    expect(toOllamaBase64Image('QUJDRA==')).toBe('QUJDRA==');
  });

  it('removes MIME-style line wrapping from raw base64', () => {
    expect(toOllamaBase64Image('QUJD\nRA==')).toBe('QUJDRA==');
  });

  it('removes whitespace inside a data-URL payload', () => {
    expect(toOllamaBase64Image('data:image/jpeg;base64, BB EC\nDA==')).toBe('BBECDA==');
  });

  it('converts every raster type the vision runners decode', () => {
    const base64 = 'AAECAw==';
    for (const mime of ['image/png', 'image/jpeg', 'image/gif', 'image/bmp']) {
      expect(toOllamaBase64Image(`data:${mime};base64,${base64}`)).toBe(base64);
    }
  });

  it('treats the MIME type as case-insensitive', () => {
    expect(toOllamaBase64Image('data:image/PNG;base64,AAECAw==')).toBe('AAECAw==');
  });

  it('treats the data-URL scheme prefix as case-insensitive', () => {
    expect(toOllamaBase64Image('DATA:image/png;base64,AAECAw==')).toBe('AAECAw==');
  });

  it('treats the base64 marker as case-insensitive', () => {
    expect(toOllamaBase64Image('data:image/png;Base64,AAECAw==')).toBe('AAECAw==');
    expect(toOllamaBase64Image('data:image/png;BASE64,AAECAw==')).toBe('AAECAw==');
  });

  it('rejects SVG attachments — no vision runner decodes vector data', () => {
    expect(toOllamaBase64Image('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')).toBeNull();
  });

  it('rejects webp attachments — outside the runners’ decoder set', () => {
    expect(toOllamaBase64Image('data:image/webp;base64,QUJDRA==')).toBeNull();
  });

  it('rejects unknown image types', () => {
    expect(toOllamaBase64Image('data:image/avif;base64,QUJDRA==')).toBeNull();
  });

  it('rejects a data URL without a base64 payload marker (URL-encoded data)', () => {
    expect(toOllamaBase64Image('data:image/svg+xml,%3Csvg%3E%3C/svg%3E')).toBeNull();
  });

  it('rejects a data URL with no payload at all', () => {
    expect(toOllamaBase64Image('data:image/png')).toBeNull();
  });

  it('rejects malformed base64: invalid characters, bad length, misplaced padding', () => {
    expect(toOllamaBase64Image('ABCD!')).toBeNull();
    expect(toOllamaBase64Image('ABC')).toBeNull();
    expect(toOllamaBase64Image('AB=C=')).toBeNull();
  });

  it('rejects empty and whitespace-only values', () => {
    expect(toOllamaBase64Image('')).toBeNull();
    expect(toOllamaBase64Image('   \n  ')).toBeNull();
  });
});

describe('toOllamaPayloadImages', () => {
  it('converts the sendable images and skips the rest', () => {
    expect(
      toOllamaPayloadImages([
        'data:image/png;base64,AAECAw==',
        'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
        'not base64!',
      ])
    ).toEqual(['AAECAw==']);
  });

  it('returns an empty payload when nothing is usable', () => {
    expect(toOllamaPayloadImages([])).toEqual([]);
    expect(toOllamaPayloadImages([''])).toEqual([]);
  });
});
