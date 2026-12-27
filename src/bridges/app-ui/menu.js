// menu.js — where a menu opened beside something stands: all of it inside its pane.

export const rectOf = (el) => el?.getBoundingClientRect?.() ?? { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };

// anchor: { left, right, top, bottom } and menu, pane: { width, height }, all in the pane's coordinates. Below the anchor,
// else above it, else as low as fits; to its right, else to its left. maxHeight: past it the menu scrolls inside.
export function placeMenu(anchor, menu, pane, { margin = 8, gap = 4 } = {}) {
  const maxHeight = Math.max(0, pane.height - 2 * margin), height = Math.min(menu.height, maxHeight);
  const clamp = (v, length, room) => Math.max(margin, Math.min(v, room - length - margin));
  const below = anchor.bottom + gap, above = anchor.top - gap - height;
  const top = below + height <= pane.height - margin || above < margin ? below : above;
  const left = anchor.left + menu.width <= pane.width - margin ? anchor.left : anchor.right - menu.width;
  return { left: clamp(left, menu.width, pane.width), top: clamp(top, height, pane.height), maxHeight };
}
