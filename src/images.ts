import type { EncodedImage } from './core';

/** Formats, mirrored from crates/termen-core/src/graphics.rs. */
const RGB = 1, DEFLATED = 2, FILES = 4;
const TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export type Picture = OffscreenCanvas | ImageBitmap;

/** Decoded pictures by id. The core says when to add and drop them. */
export class ImageStore {
  /** Undefined while decoding. */
  private readonly pictures = new Map<number, Picture | undefined>();

  /** `onReady` runs when a picture is decoded that was not at once. */
  constructor(private readonly onReady: () => void) {}

  get(id: number): Picture | undefined { return this.pictures.get(id); }

  add(image: EncodedImage): void {
    const { id, width, height, format, data } = image;
    // Plain pixels are ready at once, so that animations do not flicker.
    if (format < DEFLATED) { this.pictures.set(id, draw(data, width, height, format === RGB)); return; }
    this.pictures.set(id, undefined);
    const decoded = format < FILES
      ? inflate(data, width * height * (format - DEFLATED === RGB ? 3 : 4)).then(pixels => draw(pixels, width, height, format - DEFLATED === RGB))
      : createImageBitmap(new Blob([data], { type: TYPES[format - FILES] }));
    decoded.then(picture => {
      if (!this.pictures.has(id)) { free(picture); return; }
      this.pictures.set(id, picture);
      this.onReady();
    }).catch(() => { /* Damaged data: its cells stay empty. */ });
  }

  delete(id: number): void {
    free(this.pictures.get(id));
    this.pictures.delete(id);
  }

  clear(): void { for (const id of [...this.pictures.keys()]) this.delete(id); }
}

/** Release the pixels now rather than at the next garbage collection. */
function free(picture: Picture | undefined): void {
  if (!picture) return;
  if ('close' in picture) picture.close();
  else picture.width = picture.height = 0;
}

function draw(data: Uint8Array, width: number, height: number, rgb: boolean): OffscreenCanvas {
  const pixels = new ImageData(width, height), to = pixels.data;
  if (rgb) for (let from = 0, at = 0; at < to.length; at += 4) {
    to[at] = data[from++]; to[at + 1] = data[from++]; to[at + 2] = data[from++]; to[at + 3] = 255;
  } else to.set(data.subarray(0, to.length));
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext('2d')!.putImageData(pixels, 0, 0);
  return canvas;
}

/** Inflate zlib data that must hold at least `size` bytes, and read no more than needed. */
async function inflate(data: Uint8Array<ArrayBuffer>, size: number): Promise<Uint8Array> {
  const out = new Uint8Array(size);
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  for (let at = 0; at < size;) {
    const { value, done } = await reader.read();
    if (done) throw new Error('not enough picture data');
    out.set(value.subarray(0, size - at), at);
    at += value.length;
  }
  await reader.cancel();
  return out;
}
