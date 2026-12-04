import './live-activity.css';
/**
 * A small animated pixel grid shown while a Bot works. The cells light in a
 * travelling pattern; with reduced motion the grid is static. Decorative.
 */
export function WorkingGlyph({ size = 12 }: { size?: number }) {
  return <span className="working-glyph" style={{ width: size, height: size }} aria-hidden="true">
    {Array.from({ length: 9 }, (_, i) => <span key={i} className="working-glyph__cell" style={{ animationDelay: `${[0, 1, 2, 7, 8, 3, 6, 5, 4][i] * 110}ms` }} />)}
  </span>;
}
