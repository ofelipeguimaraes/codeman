/**
 * @fileoverview Favicon catalogue: the icons App Settings → Appearance → Icon
 * offers as this install's browser-tab icon, and the colour palettes each one
 * can be drawn in.
 *
 * Every drawing here is ORIGINAL artwork (no brand logos): the repository is
 * public, so nothing proprietary ships. The "Buddy" family is a friendly blob
 * with two capsule eyes looking up and to the right, in many body shapes.
 *
 * An icon is a TEMPLATE string on a 64x64 viewBox with three colour slots,
 * `{bg}` (the tile behind it), `{fg}` (the body) and `{ink}` (eyes and other
 * details), filled from a palette. The same templates are injected into the
 * page (`window.__codemanFavicons`) so the picker previews and the live swap
 * draw exactly what the server renders. Both settings keys are SYNCED
 * (`faviconIcon`, `faviconColor`), since the server renders the icon into the
 * page and `/favicon.svg`.
 *
 * The default pair (`bolt` + `classic`) is the historic Codeman icon; with it
 * (or with neither key stored) the page template is left byte-identical.
 */

export interface FaviconPalette {
  id: string;
  label: string;
  bg: string;
  fg: string;
  ink: string;
}

export interface FaviconIcon {
  id: string;
  label: string;
  group: 'buddy' | 'robot' | 'tech';
  svg: string;
}

export const DEFAULT_FAVICON_ICON = 'bolt';
export const DEFAULT_FAVICON_COLOR = 'classic';

/** The historic Codeman icon exactly as `index.html` ships it (served while the default is chosen). */
export const STOCK_FAVICON_SVG =
  "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><defs><linearGradient id='g' x1='0%' y1='0%' x2='100%' y2='100%'>" +
  "<stop offset='0%' stop-color='#60a5fa'/><stop offset='100%' stop-color='#3b82f6'/></linearGradient></defs>" +
  "<rect width='32' height='32' rx='6' fill='#0a0a0a'/><path d='M18 4L8 18h6l-2 10 10-14h-6z' fill='url(#g)'/></svg>";

export const FAVICON_PALETTES: readonly FaviconPalette[] = [
  { id: 'classic', label: 'Classic', bg: '#0a0a0a', fg: '#3b82f6', ink: '#0a0a0a' },
  { id: 'snow', label: 'Snow', bg: '#111111', fg: '#f2f2f2', ink: '#111111' },
  { id: 'tangerine', label: 'Tangerine', bg: '#1c1206', fg: '#ff9f43', ink: '#2b1600' },
  { id: 'sunshine', label: 'Sunshine', bg: '#1a1700', fg: '#ffd43b', ink: '#2b2400' },
  { id: 'lime', label: 'Lime', bg: '#0e1a05', fg: '#a3e635', ink: '#142100' },
  { id: 'mint', label: 'Mint', bg: '#04150f', fg: '#34d399', ink: '#032018' },
  { id: 'ocean', label: 'Ocean', bg: '#041320', fg: '#38bdf8', ink: '#03192a' },
  { id: 'grape', label: 'Grape', bg: '#140a22', fg: '#a78bfa', ink: '#1b0b33' },
  { id: 'bubblegum', label: 'Bubblegum', bg: '#22091a', fg: '#f472b6', ink: '#2e0a21' },
  { id: 'cherry', label: 'Cherry', bg: '#200808', fg: '#f87171', ink: '#2b0606' },
  { id: 'paper', label: 'Paper', bg: '#f4f1ea', fg: '#1f1f1f', ink: '#f4f1ea' },
  { id: 'sky', label: 'Sky', bg: '#e0f2fe', fg: '#0284c7', ink: '#e0f2fe' },
  { id: 'peach', label: 'Peach', bg: '#ffe8dc', fg: '#e8590c', ink: '#ffe8dc' },
];

const OPEN = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">';
const TILE = '<rect width="64" height="64" rx="14" fill="{bg}"/>';
// Soft light from the top left and shadow at the bottom right, laid over a body
// so a flat colour reads as a rounded object (the look of the reference image).
const SHADE =
  '<radialGradient id="h" cx="34%" cy="26%" r="80%">' +
  '<stop offset="0" stop-color="#fff" stop-opacity=".55"/>' +
  '<stop offset=".45" stop-color="#fff" stop-opacity="0"/>' +
  '<stop offset="1" stop-color="#000" stop-opacity=".38"/></radialGradient>';
const LEAF = '#4caf50';
const STEM = '#7a4a26';

/** Two capsule eyes tilted to look up and to the right, centred on (cx, cy). */
function eyes(cx: number, cy: number, scale = 1, fill = '{ink}'): string {
  const w = 6 * scale;
  const h = 14 * scale;
  const gap = 7 * scale;
  const r = w / 2;
  return (
    `<g fill="${fill}" transform="rotate(-18 ${cx} ${cy})">` +
    `<rect x="${cx - gap - w / 2}" y="${cy - h / 2}" width="${w}" height="${h}" rx="${r}"/>` +
    `<rect x="${cx + gap - w / 2}" y="${cy - h / 2 - 1.5 * scale}" width="${w}" height="${h}" rx="${r}"/>` +
    `</g>`
  );
}

/** A shaded body: `shape` must carry id="b" and no fill of its own. */
function body(shape: string, extras = ''): string {
  return (
    `${OPEN}<defs>${SHADE}${shape}</defs>${TILE}` +
    '<use href="#b" fill="{fg}"/><use href="#b" fill="url(#h)"/>' +
    `${extras}</svg>`
  );
}

function flat(inner: string): string {
  return `${OPEN}${TILE}${inner}</svg>`;
}

export const FAVICON_ICONS: readonly FaviconIcon[] = [
  // ── Buddies ──────────────────────────────────────────────────────────────
  {
    id: 'buddy-sphere',
    label: 'Buddy',
    group: 'buddy',
    svg: body('<circle id="b" cx="32" cy="34" r="24"/>', eyes(37, 28)),
  },
  {
    id: 'buddy-cube',
    label: 'Cube buddy',
    group: 'buddy',
    svg: body('<rect id="b" x="10" y="11" width="44" height="44" rx="14"/>', eyes(36, 30)),
  },
  {
    id: 'buddy-ghost',
    label: 'Ghost',
    group: 'buddy',
    svg: body('<path id="b" d="M14 54V30a18 18 0 0 1 36 0v24l-6-5-6 5-6-5-6 5-6-5z"/>', eyes(35, 28)),
  },
  {
    id: 'buddy-egg',
    label: 'Egg',
    group: 'buddy',
    svg: body('<ellipse id="b" cx="32" cy="35" rx="20" ry="24"/>', eyes(35, 28)),
  },
  {
    id: 'buddy-drop',
    label: 'Drop',
    group: 'buddy',
    svg: body('<path id="b" d="M32 7C32 7 52 29 52 41a20 20 0 0 1-40 0C12 29 32 7 32 7z"/>', eyes(34, 39)),
  },
  {
    id: 'buddy-cat',
    label: 'Kitty',
    group: 'buddy',
    svg: body(
      '<g id="b"><circle cx="32" cy="37" r="21"/><path d="M14 30 15 10 30 20zM50 30 49 10 34 20z"/></g>',
      eyes(35, 34)
    ),
  },
  {
    id: 'buddy-bubble',
    label: 'Chat bubble',
    group: 'buddy',
    svg: body(
      '<path id="b" d="M16 11h32a10 10 0 0 1 10 10v18a10 10 0 0 1-10 10H29l-11 8v-8h-2A10 10 0 0 1 6 39V21a10 10 0 0 1 10-10z"/>',
      eyes(35, 29, 0.9)
    ),
  },
  {
    id: 'buddy-apple',
    label: 'Apple',
    group: 'buddy',
    svg: body(
      '<path id="b" d="M32 22c-6-5-20-4-21 11-1 13 8 24 15 24 2 0 4-1 6-1s4 1 6 1c7 0 16-11 15-24-1-15-15-16-21-11z"/>',
      `<path d="M32 22c0-5 1-8 4-11" stroke="${STEM}" stroke-width="3" fill="none" stroke-linecap="round"/>` +
        `<path d="M36 14c3-5 9-6 13-5-1 4-6 8-13 5z" fill="${LEAF}"/>` +
        eyes(37, 35)
    ),
  },
  {
    id: 'buddy-orange',
    label: 'Orange',
    group: 'buddy',
    svg: body(
      '<circle id="b" cx="32" cy="36" r="21"/>',
      `<path d="M32 16c0-3 0-4 1-6" stroke="${STEM}" stroke-width="2.5" fill="none" stroke-linecap="round"/>` +
        `<path d="M33 14c3-5 8-6 12-5-1 4-6 7-12 5z" fill="${LEAF}"/>` +
        eyes(36, 32)
    ),
  },
  {
    id: 'buddy-strawberry',
    label: 'Strawberry',
    group: 'buddy',
    svg: body(
      '<path id="b" d="M32 58c-10-6-21-18-21-30 0-6 5-9 10-9 4 0 8 2 11 2s7-2 11-2c5 0 10 3 10 9 0 12-11 24-21 30z"/>',
      '<g fill="{ink}" opacity=".3"><ellipse cx="20" cy="31" rx="1.2" ry="1.8"/><ellipse cx="25" cy="44" rx="1.2" ry="1.8"/>' +
        '<ellipse cx="32" cy="52" rx="1.2" ry="1.8"/><ellipse cx="40" cy="45" rx="1.2" ry="1.8"/><ellipse cx="46" cy="31" rx="1.2" ry="1.8"/></g>' +
        `<path d="M21 19l5 3 3-6 3 6 3-6 3 6 5-3-2 6H23z" fill="${LEAF}"/>` +
        eyes(34, 34)
    ),
  },
  {
    id: 'buddy-pear',
    label: 'Pear',
    group: 'buddy',
    svg: body(
      '<path id="b" d="M32 12c-5 0-7 4-7 9 0 5-12 9-12 22 0 9 8 15 19 15s19-6 19-15c0-13-12-17-12-22 0-5-2-9-7-9z"/>',
      `<path d="M32 12c0-3 1-5 3-7" stroke="${STEM}" stroke-width="2.5" fill="none" stroke-linecap="round"/>` +
        `<path d="M35 9c3-3 7-3 10-2-2 3-5 5-10 2z" fill="${LEAF}"/>` +
        eyes(35, 39)
    ),
  },
  // ── Robots ───────────────────────────────────────────────────────────────
  {
    id: 'robot-classic',
    label: 'Robot',
    group: 'robot',
    svg: body(
      '<g id="b"><rect x="12" y="20" width="40" height="32" rx="8"/><rect x="7" y="30" width="6" height="12" rx="2"/><rect x="51" y="30" width="6" height="12" rx="2"/></g>',
      '<path d="M32 20v-8" stroke="{fg}" stroke-width="3" stroke-linecap="round"/><circle cx="32" cy="10" r="4" fill="{fg}"/>' +
        '<circle cx="24" cy="34" r="5" fill="{ink}"/><circle cx="40" cy="34" r="5" fill="{ink}"/>' +
        '<circle cx="25.5" cy="32.5" r="1.6" fill="{fg}"/><circle cx="41.5" cy="32.5" r="1.6" fill="{fg}"/>' +
        '<rect x="24" y="43" width="16" height="4" rx="2" fill="{ink}"/>'
    ),
  },
  {
    id: 'robot-visor',
    label: 'Visor bot',
    group: 'robot',
    svg: body(
      '<rect id="b" x="10" y="14" width="44" height="40" rx="18"/>',
      '<rect x="15" y="25" width="34" height="15" rx="7.5" fill="{ink}"/>' + eyes(33, 32.5, 0.55, '{fg}')
    ),
  },
  {
    id: 'robot-dome',
    label: 'Dome bot',
    group: 'robot',
    svg: body(
      '<path id="b" d="M12 44V34a20 20 0 0 1 40 0v10a8 8 0 0 1-8 8H20a8 8 0 0 1-8-8z"/>',
      '<path d="M32 14V8" stroke="{fg}" stroke-width="3" stroke-linecap="round"/><circle cx="32" cy="7" r="3.5" fill="{fg}"/>' +
        eyes(35, 36)
    ),
  },
  {
    id: 'robot-tv',
    label: 'Retro TV',
    group: 'robot',
    svg: body(
      '<rect id="b" x="9" y="19" width="46" height="34" rx="8"/>',
      '<path d="M26 19 19 8M38 19l7-11" stroke="{fg}" stroke-width="3" stroke-linecap="round"/>' +
        '<rect x="14" y="24" width="36" height="24" rx="6" fill="{ink}"/>' +
        eyes(33, 36, 0.7, '{fg}')
    ),
  },
  // ── Tech ─────────────────────────────────────────────────────────────────
  {
    id: 'penguin',
    label: 'Penguin',
    group: 'tech',
    svg: flat(
      '<ellipse cx="16" cy="38" rx="5" ry="11" transform="rotate(20 16 38)" fill="{fg}"/>' +
        '<ellipse cx="48" cy="38" rx="5" ry="11" transform="rotate(-20 48 38)" fill="{fg}"/>' +
        '<ellipse cx="32" cy="35" rx="17" ry="22" fill="{fg}"/>' +
        '<ellipse cx="32" cy="40" rx="11" ry="15" fill="#fff" opacity=".92"/>' +
        '<circle cx="27" cy="23" r="3.6" fill="#fff"/><circle cx="37" cy="23" r="3.6" fill="#fff"/>' +
        '<circle cx="28" cy="21.8" r="1.8" fill="#111"/><circle cx="38" cy="21.8" r="1.8" fill="#111"/>' +
        '<path d="M28.5 28h7L32 32.5z" fill="#f59e0b"/>' +
        '<ellipse cx="25" cy="57" rx="6" ry="2.8" fill="#f59e0b"/><ellipse cx="39" cy="57" rx="6" ry="2.8" fill="#f59e0b"/>'
    ),
  },
  {
    id: 'terminal',
    label: 'Terminal',
    group: 'tech',
    svg: flat(
      '<rect x="8" y="12" width="48" height="40" rx="8" fill="{fg}"/>' +
        '<path d="M18 26l8 6-8 6" stroke="{ink}" stroke-width="4" fill="none" stroke-linecap="round" stroke-linejoin="round"/>' +
        '<path d="M31 40h13" stroke="{ink}" stroke-width="4" stroke-linecap="round"/>'
    ),
  },
  {
    id: 'code',
    label: 'Code',
    group: 'tech',
    svg: flat(
      '<path d="M23 19 11 32l12 13M41 19l12 13-12 13M36 15l-8 34" stroke="{fg}" stroke-width="5" fill="none" stroke-linecap="round" stroke-linejoin="round"/>'
    ),
  },
  {
    id: 'laptop',
    label: 'Laptop',
    group: 'tech',
    svg: flat(
      '<rect x="12" y="13" width="40" height="29" rx="4" fill="{fg}"/>' +
        '<rect x="16" y="17" width="32" height="21" rx="2" fill="{ink}"/>' +
        '<path d="M5 46h54l-5 6H10z" fill="{fg}"/>' +
        eyes(33, 27.5, 0.55, '{fg}')
    ),
  },
  { id: 'bolt', label: 'Bolt', group: 'tech', svg: flat('<path d="M36 8 16 36h12l-4 20 20-28H32z" fill="{fg}"/>') },
  {
    id: 'spark',
    label: 'Spark',
    group: 'tech',
    svg: flat('<path d="M32 6c2 16 10 24 26 26-16 2-24 10-26 26-2-16-10-24-26-26 16-2 24-10 26-26z" fill="{fg}"/>'),
  },
];

const ID_PATTERN = /^[a-z0-9-]{1,40}$/;

export function findFaviconIcon(id: unknown): FaviconIcon | undefined {
  return typeof id === 'string' && ID_PATTERN.test(id) ? FAVICON_ICONS.find((icon) => icon.id === id) : undefined;
}

export function findFaviconPalette(id: unknown): FaviconPalette | undefined {
  return typeof id === 'string' && ID_PATTERN.test(id) ? FAVICON_PALETTES.find((p) => p.id === id) : undefined;
}

export function fillFaviconTemplate(svg: string, palette: FaviconPalette): string {
  return svg
    .replace(/\{bg\}/g, palette.bg)
    .replace(/\{fg\}/g, palette.fg)
    .replace(/\{ink\}/g, palette.ink);
}

/**
 * The SVG for the stored settings, or null when they name the default icon (or
 * nothing valid), in which case the caller keeps its stock icon untouched.
 */
export function resolveFaviconSvg(settings: Record<string, unknown>): string | null {
  const icon = findFaviconIcon(settings.faviconIcon) ?? findFaviconIcon(DEFAULT_FAVICON_ICON)!;
  const palette = findFaviconPalette(settings.faviconColor) ?? findFaviconPalette(DEFAULT_FAVICON_COLOR)!;
  if (icon.id === DEFAULT_FAVICON_ICON && palette.id === DEFAULT_FAVICON_COLOR) return null;
  return fillFaviconTemplate(icon.svg, palette);
}

/** The payload injected as `window.__codemanFavicons` for the picker and live swap. */
export function faviconCatalogPayload(): {
  icons: readonly FaviconIcon[];
  palettes: readonly FaviconPalette[];
  defaults: { icon: string; color: string };
} {
  return {
    icons: FAVICON_ICONS,
    palettes: FAVICON_PALETTES,
    defaults: { icon: DEFAULT_FAVICON_ICON, color: DEFAULT_FAVICON_COLOR },
  };
}
