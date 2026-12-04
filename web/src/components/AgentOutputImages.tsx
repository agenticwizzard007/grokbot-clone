import { Fragment, memo, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Download } from 'lucide-react';
import { ImageViewer } from './MessageAttachments';
import { artifactDownloadUrl, artifactPreviewUrl, type OutputImage } from '../lib/savedFiles';
import { captionPieces, nameTokens } from '../lib/captionText';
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

let canvas: HTMLCanvasElement | undefined;
function measurer(font: string) {
  canvas ??= document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) return undefined;
  context.font = font;
  const cache = new Map<string, number>();
  return (text: string) => { let w = cache.get(text); if (w === undefined) { w = context.measureText(text).width; cache.set(text, w); } return w; };
}

/**
 * A file name in at most two lines. It breaks only after _ - and . (never inside a word) and, when
 * the name is too long, keeps the start, the part that differs from the other images in the run
 * and the extension. The caption row has a fixed height, so fitting the text never moves anything.
 */
export function ImageCaption({ name, others }: { name: string; others: readonly string[] }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [pieces, setPieces] = useState(() => nameTokens(name));
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    let width = -1, cancelled = false;
    const fit = (force = false) => {
      if (cancelled || (!force && element.clientWidth === width)) return;
      width = element.clientWidth;
      const measure = width > 0 ? measurer(getComputedStyle(element).font) : undefined;
      // A pixel of slack for sub-pixel text widths.
      const next = measure && captionPieces(name, others, width - 1, measure);
      setPieces(next ?? nameTokens(name));
    };
    fit();
    const observer = new ResizeObserver(() => fit());
    observer.observe(element);
    void document.fonts?.ready.then(() => fit(true));
    return () => { cancelled = true; observer.disconnect(); };
  }, [name, others]);
  return <span ref={ref} className="output-image__name" title={name}>
    {pieces.map((piece, i) => <Fragment key={i}>{i > 0 && <wbr />}{piece}</Fragment>)}
  </span>;
}

/**
 * Images an agent produced in a run, inline in its reply. Every frame has its final size before
 * the image loads (CSS aspect-ratio from the saved pixel size), so nothing moves when it arrives.
 * SVG is only ever drawn through <img>, where scripts never run and animation still plays.
 */
export const AgentOutputImages = memo(function AgentOutputImages({ images }: { images: OutputImage[] }) {
  const [open, setOpen] = useState<OutputImage | null>(null);
  const [all, setAll] = useState(false);
  const names = useMemo(() => images.map(image => image.filename), [images]);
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
                <ImageCaption name={image.filename} others={names} />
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
