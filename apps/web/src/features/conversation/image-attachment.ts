/**
 * User message `images[]` may be a full data URL (preserves MIME for UI) or legacy raw base64.
 */
export function attachmentImageSrc(stored: string): string {
  if (stored.startsWith('data:')) return stored;
  return `data:image/png;base64,${stored}`;
}

/** Image MIME types the local vision runners decode. SVG is vector data no
 *  runner accepts and webp is outside the runners' decoder set — sending
 *  either fails the whole generation — so those attachments stay visible
 *  in the transcript but are not sent to the model. */
const VISION_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/bmp']);

/** Well-formed standard base64: alphabet characters with up to two trailing
 *  '=' pads and a length that is a multiple of four, matching the strict
 *  decoder Ollama applies. */
const BASE64_SHAPE = /^[A-Za-z0-9+/]+={0,2}$/;

function toValidBase64(value: string): string | null {
  const compact = value.replace(/\s/g, '');
  if (compact.length === 0 || compact.length % 4 !== 0) return null;
  return BASE64_SHAPE.test(compact) ? compact : null;
}

/**
 * Convert a stored attachment image to the bare base64 bytes Ollama's
 * vision runners expect, or `null` when the value cannot be sent as image
 * bytes: a data URL must carry a `;base64,` payload of a supported raster
 * type (URL-encoded or vector payloads are not decodable) and the payload
 * must be well-formed standard base64 after whitespace removal. Values
 * without a data-URL prefix are treated as legacy raw base64. Callers keep
 * the original value for storage and display.
 */
export function toOllamaBase64Image(stored: string): string | null {
  if (stored.slice(0, 5).toLowerCase() !== 'data:') return toValidBase64(stored);
  // Scheme, MIME type, and the base64 marker are all case-insensitive per
  // RFC 2397; match each accordingly.
  const mi = stored.search(/;base64,/i);
  if (mi === -1) return null;
  const mime = stored.slice(5, stored.indexOf(';')).toLowerCase();
  if (!VISION_IMAGE_MIME.has(mime)) return null;
  return toValidBase64(stored.slice(mi + ';base64,'.length));
}

/**
 * Convert a batch of stored attachment images to the bare base64 values the
 * model accepts, skipping the ones it cannot use. Used to build the chat
 * payload so one unusable attachment degrades to "model sees fewer images"
 * instead of a failed generation.
 */
export function toOllamaPayloadImages(images: readonly string[]): string[] {
  const payload: string[] = [];
  for (const image of images) {
    const base64 = toOllamaBase64Image(image);
    if (base64 !== null) payload.push(base64);
  }
  return payload;
}
