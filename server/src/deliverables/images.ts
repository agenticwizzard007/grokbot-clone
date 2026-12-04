import path from 'node:path';

/** Image types an agent output may show inline in the chat. Anything else stays a download. */
export const INLINE_IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml',
};
const INLINE_MIME = new Set(Object.values(INLINE_IMAGE_TYPES));

export interface ImageInfo { mimeType: string; width?: number; height?: number }

/** A pixel size worth reserving: positive, finite, and not absurd. */
const size = (width: number, height: number) => Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 && width <= 100_000 && height <= 100_000
  ? { width: Math.round(width * 100) / 100, height: Math.round(height * 100) / 100 } : {};

function pngSize(b: Buffer) {
  return b.length >= 24 && b.toString('ascii', 12, 16) === 'IHDR' ? size(b.readUInt32BE(16), b.readUInt32BE(20)) : {};
}
function gifSize(b: Buffer) { return b.length >= 10 ? size(b.readUInt16LE(6), b.readUInt16LE(8)) : {}; }
function jpegSize(b: Buffer) {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i++; continue; }
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const length = b.readUInt16BE(i + 2);
    // Start of frame markers carry the image size; C4, C8 and CC are tables.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return size(b.readUInt16BE(i + 7), b.readUInt16BE(i + 5));
    if (length < 2) return {};
    i += 2 + length;
  }
  return {};
}
function webpSize(b: Buffer) {
  const chunk = b.toString('ascii', 12, 16);
  if (chunk === 'VP8X' && b.length >= 30) return size(1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3));
  if (chunk === 'VP8L' && b.length >= 25) { const bits = b.readUInt32LE(21); return size((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1); }
  if (chunk === 'VP8 ' && b.length >= 30) return size(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
  return {};
}

/** Length attributes in px (or unitless). Percentages and relative units give no intrinsic size. */
const length = (value: string | undefined) => {
  const match = value?.trim().match(/^(\d+(?:\.\d+)?|\.\d+)(px)?$/);
  return match ? Number(match[1]) : undefined;
};
const attribute = (tag: string, name: string) => tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'))?.slice(1).find(v => v !== undefined);

/** The root svg element, after an optional XML declaration, comments and doctype. Never executes or renders it. */
function svgInfo(b: Buffer): ImageInfo | null {
  const text = b.subarray(0, 64 * 1024).toString('utf8').replace(/^﻿/, '');
  const prolog = text.match(/^\s*(?:<\?xml[\s\S]*?\?>\s*)?(?:(?:<!--[\s\S]*?-->|<!DOCTYPE[^>[]*(?:\[[\s\S]*?\])?\s*>)\s*)*<svg\b([^>]*)>/i);
  if (!prolog) return null;
  const tag = ` ${prolog[1]}`;
  const view = attribute(tag, 'viewBox')?.trim().split(/[\s,]+/).map(Number);
  const viewBox = view?.length === 4 && view.every(Number.isFinite) && view[2] > 0 && view[3] > 0 ? { width: view[2], height: view[3] } : undefined;
  let width = length(attribute(tag, 'width')), height = length(attribute(tag, 'height'));
  // One given length keeps the viewBox proportions, as a browser does.
  if (viewBox && width && !height) height = width * viewBox.height / viewBox.width;
  if (viewBox && height && !width) width = height * viewBox.width / viewBox.height;
  return { mimeType: 'image/svg+xml', ...(width && height ? size(width, height) : viewBox ? size(viewBox.width, viewBox.height) : {}) };
}

/**
 * The inline image type and pixel size of a saved file, or null when it should stay a download.
 * The name or stored type must say image, and the bytes must agree, so a renamed text file
 * never shows as an image and a mislabelled image is served with its real type.
 */
export function imageInfo(content: Buffer, filename: string, mimeType?: string): ImageInfo | null {
  const declared = INLINE_IMAGE_TYPES[path.extname(filename).toLowerCase()] ?? (mimeType && INLINE_MIME.has(mimeType.toLowerCase()) ? mimeType.toLowerCase() : undefined);
  if (!declared || !content.length) return null;
  const b = content;
  if (b.length >= 8 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) return { mimeType: 'image/png', ...pngSize(b) };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mimeType: 'image/jpeg', ...jpegSize(b) };
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.toString('ascii', 0, 6))) return { mimeType: 'image/gif', ...gifSize(b) };
  if (b.length >= 16 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return { mimeType: 'image/webp', ...webpSize(b) };
  // SVG is text, so only a name or type that says svg may be read as one.
  if (declared === 'image/svg+xml') return svgInfo(b);
  return null;
}
