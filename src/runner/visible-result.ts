import type { Observation, VisibleControl } from '../contracts/index.ts';

/** Executed in the game page. Read visible ending announcements and replay-backed result panels. */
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
  const shown = buttons.filter(el => visible(el));
  const replays = shown.filter(el => /^(?:run again|try again|play again|replay|retry|restart(?: game)?)$/i.test(label(el)));
  const replay = replays[0];
  const reset = replay ?? shown.find(el => /^reset(?: game| round)?$/i.test(label(el)));
  const next = shown.some(el => /^(?:continue to )?next (?:level|stage|chapter|round)$/i.test(label(el)));
  const continuation = next || shown.some(el => /^(?:next|continue)$/i.test(label(el)));

  function ending(line: string) {
    // Match an announcement. An instruction such as "you win if..." describes a possible future state.
    if (/\b(?:if|when|means?|message|example|screen (?:appears|is shown))\b/i.test(line)) return;
    if (/^(?:game over|you (?:lose|lost|died|snapped)|defeat(?:ed)?|out of lives|time(?: is|['’]s) up)(?=$|[!.,:;…—–-]|\s[—–-])/i.test(line)) return 'loss';
    if (/^(?:victory|you (?:win|(?:have )?won)|goal reached|(?:level|stage|chapter|round|game) complete(?:d)?|mission accomplished)(?=$|[!.,:;…—–-]|\s[—–-])/i.test(line)) return 'completed';
  }
  function textLines(panel: Element) {
    const walker = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
    const lines: string[] = [];
    for (let i = 0, node = walker.nextNode(); node && i < 500; node = walker.nextNode(), i++) {
      const text = node.textContent?.trim().replace(/\s+/g, ' ');
      const el = node.parentElement;
      if (!text || !el || el.closest('script,style,noscript,canvas,pre,code') ||
          getComputedStyle(el).color === 'rgba(0, 0, 0, 0)') continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      if (visible(el, range.getBoundingClientRect())) lines.push(text.slice(0, 160));
    }
    return lines;
  }
  // Prefer a complete rendered status/heading, including text split across styled spans.
  // Also recognize plain status blocks used by games without accessible roles.
  const markers = new Set<HTMLElement>();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!parent || !/^\s*(?:game|you|defeat(?:ed)?|out|time|victory|goal|level|stage|chapter|round|mission)\b/i.test(node.textContent ?? '') ||
        parent.closest('button,a,details,nav,aside,pre,code,script,style,noscript,canvas')) continue;
    const block = parent.closest<HTMLElement>('h1,h2,h3,h4,h5,h6,[role="status"],[role="alert"],[aria-live],p,div,section,article,main,body');
    if (!block) continue;
    markers.add(block);
    // Result cards can arrange a subtitle and status in sibling spans. Never treat an inline
    // quotation inside instructions as its own announcement.
    if (replay && parent !== block && !parent.closest('p,li,label') &&
        ![parent.previousSibling, parent.nextSibling].some(n => n?.nodeType === Node.TEXT_NODE && n.textContent?.trim())) {
      markers.add(parent);
    }
  }
  let banner: { el: HTMLElement; text: string; kind: 'loss' | 'completed' } | undefined;
  for (const el of markers) {
    const raw = el.textContent?.trim();
    if (!raw || raw.length > 220 || !ending(raw)) continue;
    // A container's center can be visible even when the child containing the declaration is obscured.
    // Read the hit-tested text ranges and require a complete visible line of the rendered announcement.
    const text = textLines(el).join(' ').trim();
    const kind = ending(text);
    if (!kind || !visible(el) || (!reset && !el.matches('h1,h2,h3,h4,h5,h6,[role="alert"],[role="status"],[aria-live]') &&
        !/^(?:game over|you (?:lose|lost|died|win|won)|victory|defeat(?:ed)?|out of lives|mission accomplished)[!.…]*$/i.test(text))) continue;
    if (kind === 'completed' && (next || (continuation && /\b(?:goal reached|level|stage|chapter|round)\b/i.test(text)))) return;
    // Prefer the smallest containing block so unrelated HUD text cannot supply an ending or win marker.
    if (!banner || banner.el.contains(el)) banner = { el, text, kind };
  }
  const scoreLabel = /\b(?:final score|your score|total score)\s*[:=·]?\s*([−-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(?!\w|[.,:]\d)/i;
  function scoreOf(summary: string, allowPoints: boolean) {
    // Flattened adjacent counters can put a signed adjustment right before
    // “points”. Only an explicit score label resolves that ambiguity.
    const adjacent = /\d\s+[+−-]?[\d,]+(?:\.\d+)?\s+points\b/i.test(summary);
    const number = summary.match(scoreLabel)?.[1]
      ?? (allowPoints && !adjacent ? summary.match(/(?:^|\s)([−-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s+points\b/i)?.[1] : undefined);
    const score = number === undefined ? undefined : Number(number.replaceAll(',', '').replace('−', '-'));
    return score !== undefined && Math.abs(score) <= Number.MAX_SAFE_INTEGER ? { score } : {};
  }
  if (banner) {
    let summary = banner.text;
    if (replay) {
      // Preserve the full result panel for awards and scores that animate after the banner.
      for (let panel: HTMLElement | null = banner.el; panel; panel = panel.parentElement) {
        if (!replays.some(button => panel!.contains(button))) continue;
        summary = [banner.text, ...textLines(panel).filter(line => line !== banner.text)].join(' ').slice(0, 700);
        break;
      }
    } else {
      const panel = banner.el.parentElement;
      if (panel && /(?:final score|your score|total score)/i.test(panel.textContent ?? '')) {
        const scoreText = textLines(panel).join(' ').match(scoreLabel)?.[0];
        if (scoreText && !summary.includes(scoreText)) summary += ' ' + scoreText;
      }
    }
    const roundWon = !!reset && !continuation && /^goal reached[!.…]*$/i.test(banner.text);
    return { kind: banner.kind, summary, ...scoreOf(summary, !!replay), ...(roundWon ? { roundWon: true as const } : {}) };
  }
  // Some result panels contain a labelled score and a replay button without declaring a winner.
  if (!replay || continuation) return;
  for (let panel = replay.parentElement; panel; panel = panel.parentElement) {
    const lines = textLines(panel);
    if (!lines.some(line => /^(?:final score|your score|game results|score breakdown)(?:$|\s*[:·]|\s+\d)/i.test(line))) continue;
    const summary = lines.join(' ').slice(0, 700);
    return { kind: 'game-ended', summary, ...scoreOf(summary, true) };
  }
}

/** Local OCR has no DOM roles: require a standalone announcement and a second result cue on the same screenshot. */
export function resultFromCanvas(captions: readonly VisibleControl[]): Observation['result'] {
  const lines = captions.map(c => c.label.trim());
  if (lines.some(text => /^(?:how to play|instructions|rules|tutorial)[!:]?$|^(?:(?:continue to )?next (?:level|stage|chapter|round)|continue|next)$/i.test(text))) return;
  const loss = lines.find(text => /^(?:game over(?:\s*[-–—:]\s*(?:no moves left|out of (?:time|lives|moves)))?|you (?:lose|lost|died|snapped)|defeat(?:ed)?|out of lives|time(?: is|['’]s) up)[!.…]*$/i.test(text));
  const win = lines.find(text => /^(?:victory|you (?:win|(?:have )?won)|goal reached|game complete(?:d)?|mission accomplished)[!.…]*$/i.test(text));
  if ((!loss && !win) || (loss && win)) return;
  const replay = lines.some(text => /^(?:reset(?: game| round)?|restart(?: game)?|run again|try again|play again|retry|replay)[!.]?$/i.test(text));
  const scored = lines.map(text => text.match(/^(?:final|total|your) score\s*[:=·]?\s*([−-]?\d[\d,]*(?:\.\d+)?)[!.]?$/i)).find(match => !!match);
  if (!replay && !scored) return;
  const score = scored && Number(scored[1]!.replaceAll(',', '').replace('−', '-'));
  const banner = loss ?? win!;
  return { kind: loss ? 'loss' : 'completed', summary: scored ? banner + ' ' + scored[0] : banner,
    ...(score !== undefined && Number.isFinite(score) ? { score } : {}),
    ...(replay && /^goal reached[!.…]*$/i.test(banner) ? { roundWon: true } : {}) };
}

/** Executed in the game page. Only expose captions rendered at reachable points. */
export function readGameInterface() {
  // Sample on the page's clock in the same task as the visible text. Screenshot
  // encoding and the return trip to the runner can vary between frames.
  const renderedAtMs = performance.timeOrigin + performance.now();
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
    if (controls.length === 48) break;
  }
  // A grid of options can crowd the confirmation button out of the
  // player's first twelve choices. Preserve its actual point and label.
  if (controls.length > 12) {
    const confirm = controls.findIndex(c => /\b(?:enter|return|confirm|continue|proceed|ready|start|play|next)\b/i.test(c.label));
    if (confirm >= 12) controls.splice(11, 0, ...controls.splice(confirm, 1));
    controls.length = Math.min(controls.length, 16);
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
  return { controls, hasCanvas, text, renderedAtMs };
}
