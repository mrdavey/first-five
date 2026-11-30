import type { Observation, VisibleControl } from '../contracts/index.ts';

/** Executed in the game page. Read rendered result labels alongside a visible replay control. */
export function readVisibleResult(): Observation['result'] {
  function visible(el: Element, rect = el.getBoundingClientRect()) {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || !rect.width || !rect.height) return false;
    const x = (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2;
    const y = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2;
    const hit = document.elementFromPoint(x, y);
    return !!hit && (el.contains(hit) || (getComputedStyle(el).pointerEvents === 'none' && hit.contains(el)));
  }
  const buttons = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"], a[href], input[type="button"]'));
  const label = (el: HTMLElement) => (el instanceof HTMLInputElement ? el.value : el.innerText).trim();
  const replay = buttons.find(el => /^(?:run again|try again|play again|replay|retry|restart(?: game)?)$/i.test(label(el)) && visible(el));
  if (!replay) return;
  for (let panel = replay.parentElement; panel; panel = panel.parentElement) {
    const walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
    const lines: string[] = [];
    for (let i = 0, node = walker.nextNode(); node && i < 500; node = walker.nextNode(), i++) {
      const text = node.textContent?.trim().replace(/\s+/g, ' ');
      if (!text || !node.parentElement) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      if (visible(node.parentElement, range.getBoundingClientRect())) lines.push(text.slice(0, 160));
    }
    const summary = lines.join(' ').slice(0, 700);
    const loss = /\b(?:game over|you (?:lost|died|snapped)|defeat(?:ed)?|out of lives|time(?: is|'s) up)\b/i.test(summary);
    const win = /\b(?:victory|you (?:win|won)|level complete|game complete|mission accomplished)\b/i.test(summary);
    const intermediate = /\b(?:level|stage|chapter|round) (?:complete|cleared|won)\b/i.test(summary);
    if (!loss && buttons.some(el => visible(el) && (/^(?:continue to )?next (?:level|stage|chapter|round)$/i.test(label(el)) ||
        (intermediate && /^(?:next|continue)$/i.test(label(el)))))) return;
    if (!(loss || win || /\b(?:final score|your score|game results|score breakdown)\b/i.test(summary))) continue;
    const number = summary.match(/\b(?:final score|your score|total score)\s*[:·]?\s*([−-]?[\d][\d,]*)/i)?.[1]
      ?? summary.match(/(?:^|\s)([−-]?[\d][\d,]*)\s+points\b/i)?.[1];
    const score = number === undefined ? undefined : Number(number.replaceAll(',', '').replace('−', '-'));
    return { kind: loss ? 'loss' : win ? 'completed' : 'game-ended', summary,
      ...(Number.isSafeInteger(score) ? { score } : {}) };
  }
}

/** Executed in the game page. Only expose captions rendered at reachable points. */
export function readGameInterface() {
  const controls: VisibleControl[] = [];
  function pointInView(rect: DOMRect, element: Element) {
    if (rect.width <= 0 || rect.height <= 0 || rect.right <= 0 || rect.bottom <= 0 ||
        rect.left >= innerWidth || rect.top >= innerHeight) return;
    const x = (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2;
    const y = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2;
    const hit = document.elementFromPoint(x, y);
    if (hit && (element.contains(hit) || (getComputedStyle(element).pointerEvents === 'none' && hit.contains(element)))) return { x: x / innerWidth, y: y / innerHeight };
  }
  const visible = (el: Element) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  for (const el of document.querySelectorAll<HTMLElement>(
    'button, a[href], [role="button"], [role="menuitem"], [role="tab"], input[type="button"], input[type="submit"]',
  )) {
    if (el.closest(':disabled, [aria-disabled="true"], [inert]') || !visible(el)) continue;
    const point = pointInView(el.getBoundingClientRect(), el);
    if (!point || !el.contains(document.elementFromPoint(point.x * innerWidth, point.y * innerHeight))) continue;
    let label = '';
    if (el instanceof HTMLInputElement) label = el.value;
    else {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let node = walker.nextNode(); node && label.length < 80; node = walker.nextNode()) {
        if (!node.textContent?.trim() || !node.parentElement || !visible(node.parentElement)) continue;
        range.selectNodeContents(node);
        const parent = node.parentElement;
        if (getComputedStyle(parent).color === 'rgba(0, 0, 0, 0)') continue;
        if (Array.from(range.getClientRects()).some(rect => pointInView(rect, parent))) label += node.textContent + ' ';
      }
    }
    label = label.trim().replace(/\s+/g, ' ').slice(0, 80);
    if (label) controls.push({ label, ...point });
    if (controls.length === 16) break;
  }
  const hasCanvas = Array.from(document.querySelectorAll('canvas')).some(canvas => {
    const rect = canvas.getBoundingClientRect();
    return visible(canvas) && rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 &&
      rect.top < innerHeight && rect.left < innerWidth;
  });
  const text: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let scanned = 0, node = walker.nextNode(); node && scanned < 800 && text.length < 48; node = walker.nextNode(), scanned++) {
    const value = node.textContent?.trim().replace(/\s+/g, ' ');
    const parent = node.parentElement;
    if (!value || !parent || parent.closest('script,style,noscript,canvas') || !visible(parent) ||
        getComputedStyle(parent).color === 'rgba(0, 0, 0, 0)') continue;
    range.selectNodeContents(node);
    // Keep text from on-screen rectangles only. A long offscreen text node must not expose a hidden level or ending.
    const rects = Array.from(range.getClientRects()).filter(rect => rect.width && rect.height);
    if (rects.length && rects.every(rect => rect.left >= 0 && rect.right <= innerWidth &&
        rect.top >= 0 && rect.bottom <= innerHeight && pointInView(rect, parent))) text.push(value.slice(0, 240));
  }
  return { controls, hasCanvas, text };
}
