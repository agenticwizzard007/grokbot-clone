import { memo, useState, type CSSProperties } from 'react';
import { Download } from 'lucide-react';
import { ImageViewer } from './MessageAttachments';
import { artifactDownloadUrl, artifactPreviewUrl, type OutputImage } from '../lib/savedFiles';
import './agent-output-images.css';

/** Images shown before "Show all": enough for a set of variants without turning the reply into a wall. */
export const GALLERY_LIMIT = 6;
/** Frame shape when an image's size is unknown (for example an svg with only percentage sizes). */
const FALLBACK = 4 / 3;
const ratioOf = (image: OutputImage) => image.width && image.height ? image.width / image.height : undefined;
const ratioText = (image: OutputImage) => image.width && image.height ? `${image.width} / ${image.height}` : String(FALLBACK);

/**
 * A gallery uses one frame shape so rows line up: the images' own shape when they all share it
 * (a set of banners), otherwise 4:3. Kept between portrait 3:4 and wide 2.4:1 so no cell is a sliver.
 */
export function galleryRatio(images: OutputImage[]): number {
  const ratios = images.map(ratioOf);
  const first = ratios[0];
  const shared = first && ratios.every(ratio => ratio && Math.abs(ratio / first - 1) < 0.02) ? first : FALLBACK;
  return Math.min(2.4, Math.max(0.75, shared));
}

/**
 * Images an agent produced in a run, inline in its reply. Every frame has its final size before
 * the image loads (CSS aspect-ratio from the saved pixel size), so nothing moves when it arrives.
 * SVG is only ever drawn through <img>, where scripts never run and animation still plays.
 */
export const AgentOutputImages = memo(function AgentOutputImages({ images }: { images: OutputImage[] }) {
  const [open, setOpen] = useState<OutputImage | null>(null);
  const [all, setAll] = useState(false);
  if (!images.length) return null;
  const gallery = images.length > 1;
  const cell = gallery ? galleryRatio(images) : undefined;
  const shown = all ? images : images.slice(0, GALLERY_LIMIT);
  return (
    <div className={`output-images${gallery ? ' is-gallery' : ''}`} data-count={images.length}>
      <div className="output-images__grid">
        {shown.map(image => {
          // A small image (an icon or logo) keeps its own width instead of being blown up to the column.
          const figure: CSSProperties | undefined = !gallery && image.width ? { width: `min(100%, max(${image.width}px, 240px))` } : undefined;
          return (
            <figure key={image.artifactId} className="output-image" style={figure} data-artifact-id={image.artifactId}>
              <button type="button" className="output-image__frame" style={{ aspectRatio: cell ? String(cell) : ratioText(image) }}
                aria-label={`Open image ${image.filename}`} title={image.filename} onClick={() => setOpen(image)}>
                <img src={artifactPreviewUrl(image.artifactId)} alt={image.filename} width={image.width} height={image.height}
                  loading="lazy" decoding="async" draggable={false} />
              </button>
              <figcaption className="output-image__caption">
                <span className="output-image__name" title={image.filename}>{image.filename}</span>
                <a className="output-image__download" href={artifactDownloadUrl(image.artifactId)} download={image.filename}
                  aria-label={`Download ${image.filename}`} title="Download">
                  <Download size={18} aria-hidden />
                </a>
              </figcaption>
            </figure>
          );
        })}
      </div>
      {images.length > GALLERY_LIMIT && <button type="button" className="output-images__more" aria-expanded={all} onClick={() => setAll(!all)}>
        {all ? 'Show fewer images' : `Show all ${images.length} images`}
      </button>}
      {open && <ImageViewer name={open.filename} src={artifactPreviewUrl(open.artifactId)} download={artifactDownloadUrl(open.artifactId)} onClose={() => setOpen(null)} />}
    </div>
  );
});
