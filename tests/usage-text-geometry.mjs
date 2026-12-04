// Text geometry checks for usage rows: no two visible text runs (or a text run and a bar) share pixels,
// and no text is clipped by its box, its row, or the viewport.

/**
 * Returns a list of human-readable issues for every element matched by `selector` under the page.
 * Text runs are measured per line with Range.getClientRects(), so wrapped lines are checked separately.
 */
export async function usageTextIssues(page, selector, tolerance = 0.5) {
  return page.evaluate(({ selector, tolerance }) => {
    const issues = [];
    const visible = el => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const intersects = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > tolerance
      && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > tolerance;
    const describe = text => JSON.stringify(text.length > 48 ? `${text.slice(0, 45)}…` : text);
    for (const [index, row] of [...document.querySelectorAll(selector)].entries()) {
      if (!visible(row)) continue;
      const name = `${selector}[${index}]${row.dataset.connection ? ` (${row.dataset.connection})` : ''}`;
      const rowBox = row.getBoundingClientRect();
      const runs = [];
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent.trim();
        if (!text || !node.parentElement || !visible(node.parentElement)) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const rects = [...range.getClientRects()].filter(rect => rect.width > 0.5 && rect.height > 0.5);
        // The line box the text lives in (its non-inline holder, including line-height), not just the glyphs:
        // two lines whose boxes overlap read as colliding even when the glyphs miss by a pixel.
        let holder = node.parentElement;
        while (holder !== row && getComputedStyle(holder).display === 'inline') holder = holder.parentElement;
        runs.push({ text, element: node.parentElement, holder, rects });
        // Clipped by its own box (ellipsis, overflow hidden) or spilling out of it.
        for (let el = node.parentElement; el && el !== row.parentElement; el = el.parentElement) {
          const style = getComputedStyle(el);
          if (style.overflowX !== 'visible' && el.scrollWidth > el.clientWidth + 1) issues.push(`${name}: ${describe(text)} is clipped horizontally by <${el.tagName.toLowerCase()} class="${el.className}">`);
          if (style.overflowY !== 'visible' && el.scrollHeight > el.clientHeight + 1 && !['auto', 'scroll'].includes(style.overflowY)) issues.push(`${name}: ${describe(text)} is clipped vertically by <${el.tagName.toLowerCase()} class="${el.className}">`);
          if (el === row) break;
        }
        for (const rect of rects) {
          if (rect.left < rowBox.left - tolerance || rect.right > rowBox.right + tolerance) issues.push(`${name}: ${describe(text)} extends outside its row (${Math.round(rect.left)}–${Math.round(rect.right)} vs ${Math.round(rowBox.left)}–${Math.round(rowBox.right)})`);
          if (rect.left < -tolerance || rect.right > innerWidth + tolerance) issues.push(`${name}: ${describe(text)} extends outside the viewport`);
        }
      }
      for (let i = 0; i < runs.length; i++) for (let j = i + 1; j < runs.length; j++) {
        const [a, b] = [runs[i], runs[j]];
        if (a.rects.some(x => b.rects.some(y => intersects(x, y)))) issues.push(`${name}: ${describe(a.text)} overlaps ${describe(b.text)}`);
        else if (a.holder !== b.holder && !a.holder.contains(b.holder) && !b.holder.contains(a.holder)
          && intersects(a.holder.getBoundingClientRect(), b.holder.getBoundingClientRect())) {
          issues.push(`${name}: the line of ${describe(a.text)} overlaps the line of ${describe(b.text)}`);
        }
      }
      for (const bar of row.querySelectorAll('progress, .usage-connection__unknown-bar')) {
        if (!visible(bar)) continue;
        const box = bar.getBoundingClientRect();
        for (const run of runs) if (run.rects.some(rect => intersects(rect, box))) issues.push(`${name}: ${describe(run.text)} overlaps the usage bar`);
      }
      if (!runs.length) issues.push(`${name}: no visible text`);
    }
    return issues;
  }, { selector, tolerance });
}
