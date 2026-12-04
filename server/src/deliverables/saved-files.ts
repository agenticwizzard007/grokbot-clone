import type { RowBody, SavedFile } from '../types.js';
import { readArtifact, uniqueSavedArtifact } from './artifacts.js';
import { imageInfo, type ImageInfo } from './images.js';
import type { Artifact } from './types.js';

// Artifacts are immutable (content is hash checked on every read), so their image facts never change.
const known = new Map<string, ImageInfo | null>();
const remember = (id: string, info: ImageInfo | null) => {
  known.set(id, info);
  if (known.size > 2000) known.delete(known.keys().next().value!);
  return info;
};

/** The transcript record of a save: the artifact id, its type and, for an inline image, its pixel size. */
export function savedFileFor(artifact: Artifact, content: Buffer, href: string): SavedFile {
  const image = remember(artifact.id, imageInfo(content, artifact.filename, artifact.mimeType));
  return { filename: artifact.filename, href, artifactId: artifact.id, mimeType: image?.mimeType ?? artifact.mimeType,
    ...(image?.width && image.height ? { width: image.width, height: image.height } : {}) };
}

/**
 * Rows saved before transcript records carried the artifact id: find the artifact by owner, Bot,
 * job and filename when exactly one matches, so older images also show inline. Any doubt (no
 * match, several, or a file that fails its integrity check) leaves the row as it was stored.
 */
export function withSavedArtifact(userId: string | undefined, botId: string, body: RowBody): RowBody {
  if (!userId || body.type !== 'tool-call' || body.status !== 'done' || !body.savedFile || body.savedFile.artifactId) return body;
  try {
    const artifact = uniqueSavedArtifact(userId, botId, body.jobId, body.savedFile.filename);
    if (!artifact) return body;
    let image = known.get(artifact.id);
    if (image === undefined) image = remember(artifact.id, imageInfo(readArtifact(userId, artifact.id).content, artifact.filename, artifact.mimeType));
    return { ...body, savedFile: { ...body.savedFile, artifactId: artifact.id, mimeType: image?.mimeType ?? artifact.mimeType,
      ...(image?.width && image.height ? { width: image.width, height: image.height } : {}) } };
  } catch { return body; }
}
