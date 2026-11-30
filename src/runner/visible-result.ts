import type { Observation } from '../contracts/index.ts';

/** Executed in the game page. Read rendered result labels alongside a visible replay control. */
export function readVisibleResult(): Observation['result'] {
  function visible(el: Element, rect = el.getBoundingClientRect()) {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || !rect.width || !rect.height) return false;
    const x = (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2;
    const y = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2;
    const hit = document.elementFromPoint(x, y);
    return !!hit && (el.contains(hit) || (getComputedStyle(el).pointerEvents === 'none' && hit.contains(el)));
  }
  const replay = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"], a[href], input[type="button"]'))
    .find(el => /^(?:run again|try again|play again|replay|retry|restart(?: game)?)$/i.test(
      (el instanceof HTMLInputElement ? el.value : el.innerText).trim()) && visible(el));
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
    if (!(loss || win || /\b(?:final score|your score|game results|score breakdown)\b/i.test(summary))) continue;
    const number = summary.match(/\b(?:final score|your score|total score)\s*[:·]?\s*([−-]?[\d][\d,]*)/i)?.[1]
      ?? summary.match(/(?:^|\s)([−-]?[\d][\d,]*)\s+points\b/i)?.[1];
    const score = number === undefined ? undefined : Number(number.replaceAll(',', '').replace('−', '-'));
    return { kind: loss ? 'loss' : win ? 'completed' : 'game-ended', summary,
      ...(Number.isSafeInteger(score) ? { score } : {}) };
  }
}

/** A visible start or intro button can recover play after repeated ineffective input. */
export function readStartControl(): { x: number; y: number } | undefined {
  for (const el of document.querySelectorAll<HTMLElement>('button, [role="button"]')) {
    if (!/^(?:start(?: game| run| playing)?|play(?: game| now)?|skip (?:intro|tutorial))$/i.test(el.innerText.trim())) continue;
    if (el.matches(':disabled, [aria-disabled="true"]') || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    if (x <= 0 || x >= innerWidth || y <= 0 || y >= innerHeight || !el.contains(document.elementFromPoint(x, y))) continue;
    return { x: x / innerWidth, y: y / innerHeight };
  }
}
