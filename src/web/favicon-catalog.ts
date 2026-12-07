/**
 * @fileoverview Favicon catalogue: the icons App Settings → Appearance → Icon
 * offers as this install's browser-tab icon, and the colour palettes each one
 * can be drawn in.
 *
 * Every drawing here is ORIGINAL artwork (no brand logos): the repository is
 * public, so nothing proprietary ships. The "Buddy" family is a friendly head
 * PEEKING into the tile from its bottom corner (drawn larger than the tile and
 * cropped by it), with two capsule eyes looking up and to the right, in many
 * shapes: sphere, cube, egg, drop, kitty, bunny, antenna, fruit and bubble.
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

// ── Peeking buddies ─────────────────────────────────────────────────────────
// A buddy is drawn much larger than the tile and sits low and to the right, so the
// tile's edge crops it: only the top of its head shows, as if it were peeking in
// from the bottom corner, with its two capsule eyes looking up and to the right.
// Exported so a full-bleed render (favicon-png.ts, the installed app's maskable icon)
// can find it and widen it: the buddy then peeks into the whole square.
export const PEEK_CLIP = '<clipPath id="t"><rect width="64" height="64" rx="14"/></clipPath>';
// Light from the top left, falling off toward the cropped rim; user-space so the
// glow sits on the visible part of the head whatever the shape's size.
const PEEK_SHADE =
  '<radialGradient id="p" gradientUnits="userSpaceOnUse" cx="30" cy="26" r="46">' +
  '<stop offset="0" stop-color="#fff" stop-opacity=".42"/>' +
  '<stop offset=".5" stop-color="#fff" stop-opacity="0"/>' +
  '<stop offset="1" stop-color="#000" stop-opacity=".34"/></radialGradient>';

/** Two tall capsule eyes at (x1, y1) and (x2, y2), tilted to look up and right. */
function peekEyes(x1: number, y1: number, x2: number, y2: number, len = 16, w = 6.6): string {
  const one = (x: number, y: number) =>
    `<rect x="${x - w / 2}" y="${y - len / 2}" width="${w}" height="${len}" rx="${w / 2}" transform="rotate(-20 ${x} ${y})"/>`;
  return `<g fill="{ink}">${one(x1, y1)}${one(x2, y2)}</g>`;
}

/**
 * A peeking buddy: `shape` (carrying id="b", no fill) is the head in tile
 * coordinates, `decor` is drawn over it (leaves, ears' insides), `eyesSvg` last.
 * Everything is clipped to the rounded tile.
 */
function peek(shape: string, eyesSvg: string, decor = ''): string {
  return (
    `${OPEN}<defs>${PEEK_CLIP}${PEEK_SHADE}${shape}</defs>${TILE}` +
    '<g clip-path="url(#t)"><use href="#b" fill="{fg}"/><use href="#b" fill="url(#p)"/>' +
    `${decor}${eyesSvg}</g></svg>`
  );
}

const EYES = peekEyes(26, 41, 43, 30);

// Heads drawn UPRIGHT around (0, 0) with a radius of about 48 and then tilted into the
// same peeking pose as the sphere: centre low and to the right, top toward the upper
// left. Ears, stems, leaves and antennas are drawn on top of the head in that frame,
// so they always land on the visible part of the head instead of being cropped away.
const HEAD_POSE = 'translate(56 64) rotate(-24)';
const HEAD_SHADE =
  '<radialGradient id="q" gradientUnits="userSpaceOnUse" cx="-8" cy="-45" r="50">' +
  '<stop offset="0" stop-color="#fff" stop-opacity=".42"/>' +
  '<stop offset=".5" stop-color="#fff" stop-opacity="0"/>' +
  '<stop offset="1" stop-color="#000" stop-opacity=".34"/></radialGradient>';

/** Eyes in the head frame: two upright capsules that the pose tilts to look up and right. */
function headEyes(fill = '{ink}', y = -31, len = 15, w = 6.2): string {
  const one = (x: number, yy: number) =>
    `<rect x="${x - w / 2}" y="${yy - len / 2}" width="${w}" height="${len}" rx="${w / 2}"/>`;
  return `<g fill="${fill}">${one(-18, y + 2)}${one(0, y - 1)}</g>`;
}

/**
 * A peeking head in the head frame: `shape` (no fill) becomes the shaded head,
 * `under` is drawn before it (ears behind the head), `over` after it (faces,
 * stems, leaves), then the eyes. Everything is clipped to the rounded tile.
 */
function head(shape: string, opts: { under?: string; over?: string; eyes?: string } = {}): string {
  return (
    `${OPEN}<defs>${PEEK_CLIP}${HEAD_SHADE}<g id="b">${shape}</g></defs>${TILE}` +
    `<g clip-path="url(#t)"><g transform="${HEAD_POSE}">${opts.under ?? ''}` +
    '<use href="#b" fill="{fg}"/><use href="#b" fill="url(#q)"/>' +
    `${opts.over ?? ''}${opts.eyes ?? headEyes()}</g></g></svg>`
  );
}

export const FAVICON_ICONS: readonly FaviconIcon[] = [
  // ── Buddies (peeking) ────────────────────────────────────────────────────
  {
    id: 'buddy-sphere',
    label: 'Buddy',
    group: 'buddy',
    svg: peek('<circle id="b" cx="58" cy="64" r="54"/>', EYES),
  },
  {
    id: 'buddy-cube',
    label: 'Cube buddy',
    group: 'buddy',
    svg: peek('<rect id="b" x="18" y="21" width="90" height="90" rx="26" transform="rotate(-12 63 66)"/>', EYES),
  },
  {
    id: 'buddy-egg',
    label: 'Egg',
    group: 'buddy',
    svg: peek(
      '<ellipse id="b" cx="48" cy="66" rx="36" ry="56" transform="rotate(-28 48 66)"/>',
      peekEyes(24, 40, 40, 29)
    ),
  },
  {
    id: 'buddy-drop',
    label: 'Drop',
    group: 'buddy',
    svg: head('<path d="M0-70C10-54 48-30 48 2A48 48 0 0 1-48 2C-48-30-10-54 0-70z"/>', {
      eyes: headEyes('{ink}', -22),
    }),
  },
  {
    id: 'buddy-cat',
    label: 'Kitty',
    group: 'buddy',
    svg: head(
      '<circle r="48"/><path d="M-46-14C-44-38-40-56-34-66-24-60-14-52-6-46z"/><path d="M42-22C38-42 32-56 26-64 18-58 10-52 4-48z"/>',
      {
        over: '<path d="M-38-30C-37-42-34-52-31-58-25-54-19-50-15-47z" fill="{ink}" opacity=".18"/>',
        eyes: headEyes('{ink}', -24),
      }
    ),
  },
  {
    id: 'buddy-bunny',
    label: 'Bunny',
    group: 'buddy',
    svg: head(
      '<circle r="48"/><rect x="-32" y="-96" width="20" height="62" rx="10"/><rect x="4" y="-98" width="20" height="62" rx="10"/>',
      {
        over: '<g fill="{ink}" opacity=".16"><rect x="-27" y="-88" width="10" height="44" rx="5"/><rect x="9" y="-90" width="10" height="44" rx="5"/></g>',
        eyes: headEyes('{ink}', -22),
      }
    ),
  },
  {
    id: 'buddy-antenna',
    label: 'Antenna',
    group: 'buddy',
    svg: head('<circle r="48"/>', {
      under: '<path d="M-8-46-12-68" stroke="{fg}" stroke-width="3.5" stroke-linecap="round"/>',
      over: '<circle cx="-12" cy="-70" r="5.5" fill="{fg}"/>',
    }),
  },
  {
    id: 'buddy-apple',
    label: 'Apple',
    group: 'buddy',
    svg: head('<path d="M0-38C-14-52-50-48-50-8-50 28-22 48 0 48S50 28 50-8C50-48 14-52 0-38z"/>', {
      over:
        `<path d="M0-38C0-46 2-53 6-58" stroke="${STEM}" stroke-width="4" fill="none" stroke-linecap="round"/>` +
        `<path d="M6-52C12-62 22-64 30-60 26-52 16-48 6-52z" fill="${LEAF}"/>`,
      eyes: headEyes('{ink}', -20),
    }),
  },
  {
    id: 'buddy-orange',
    label: 'Orange',
    group: 'buddy',
    svg: head('<circle r="48"/>', {
      over:
        `<path d="M0-47C0-51 1-54 3-57" stroke="${STEM}" stroke-width="3.5" fill="none" stroke-linecap="round"/>` +
        `<path d="M3-54C9-62 18-63 25-59 21-52 12-50 3-54z" fill="${LEAF}"/>` +
        '<g fill="{ink}" opacity=".14"><circle cx="-30" cy="-12" r="1.5"/><circle cx="-34" cy="-30" r="1.5"/><circle cx="16" cy="-40" r="1.5"/><circle cx="-14" cy="-6" r="1.5"/></g>',
    }),
  },
  {
    id: 'buddy-strawberry',
    label: 'Strawberry',
    group: 'buddy',
    svg: head('<path d="M-50-22C-50-44-26-50 0-44 26-50 50-44 50-22 50 18 22 50 0 62-22 50-50 18-50-22z"/>', {
      over:
        '<g fill="{ink}" opacity=".26"><ellipse cx="-36" cy="-14" rx="1.5" ry="2.3"/><ellipse cx="-28" cy="4" rx="1.5" ry="2.3"/>' +
        '<ellipse cx="-12" cy="-6" rx="1.5" ry="2.3"/><ellipse cx="22" cy="-26" rx="1.5" ry="2.3"/></g>' +
        `<path d="M-16-44C-14-50-8-52-4-50-2-56 4-58 8-54 12-58 18-56 18-50 22-50 26-46 24-42 12-38-6-38-16-44z" fill="${LEAF}"/>` +
        `<path d="M3-52C3-57 4-60 6-63" stroke="${LEAF}" stroke-width="3" fill="none" stroke-linecap="round"/>`,
      eyes: headEyes('{ink}', -22),
    }),
  },
  {
    id: 'buddy-pear',
    label: 'Pear',
    group: 'buddy',
    svg: head(
      '<path d="M0-64C-12-64-16-54-16-42S-50-18-50 14C-50 40-26 56 0 56S50 40 50 14 16-30 16-42 12-64 0-64z"/>',
      {
        over:
          `<path d="M0-64C0-70 2-74 5-78" stroke="${STEM}" stroke-width="3.5" fill="none" stroke-linecap="round"/>` +
          `<path d="M5-74C11-81 19-82 25-78 21-71 13-70 5-74z" fill="${LEAF}"/>`,
        eyes: headEyes('{ink}', -18, 13, 5.6),
      }
    ),
  },
  // ── Robots ───────────────────────────────────────────────────────────────
  {
    id: 'robot-classic',
    label: 'Robot',
    group: 'robot',
    svg: head('<rect x="-46" y="-48" width="92" height="96" rx="16"/>', {
      under:
        '<path d="M-6-48V-64" stroke="{fg}" stroke-width="3.5" stroke-linecap="round"/>' +
        '<rect x="-56" y="-26" width="12" height="20" rx="4" fill="{fg}"/>',
      over: '<circle cx="-6" cy="-66" r="5.5" fill="{fg}"/><rect x="-34" y="-12" width="30" height="4.5" rx="2.25" fill="{ink}" opacity=".55"/>',
    }),
  },
  {
    id: 'robot-visor',
    label: 'Visor bot',
    group: 'robot',
    svg: head('<rect x="-48" y="-48" width="96" height="96" rx="34"/>', {
      over: '<rect x="-38" y="-44" width="52" height="26" rx="13" fill="{ink}"/>',
      eyes: headEyes('{fg}', -31, 13, 5.4),
    }),
  },
  {
    id: 'robot-dome',
    label: 'Dome bot',
    group: 'robot',
    svg: head('<path d="M-48 48V-2A48 48 0 0 1 48-2V48z"/>', {
      under: '<path d="M-20-44A14 14 0 0 1 8-44z" fill="{fg}"/>',
      over:
        '<path d="M-20-44A14 14 0 0 1 8-44z" fill="#fff" opacity=".35"/>' +
        '<path d="M-48 2H48" stroke="{ink}" stroke-width="3" opacity=".3"/>' +
        '<g fill="{ink}" opacity=".3"><circle cx="-38" cy="12" r="2.4"/><circle cx="-22" cy="12" r="2.4"/><circle cx="-6" cy="12" r="2.4"/></g>',
      eyes: headEyes('{ink}', -22),
    }),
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
    svg: head('<circle r="48"/>', {
      over:
        '<g fill="#fff" opacity=".95"><ellipse cx="-19" cy="-23" rx="9.5" ry="13"/><ellipse cx="1" cy="-26" rx="9.5" ry="13"/></g>' +
        '<path d="M-16-8H0L-8 1z" fill="#f59e0b"/>',
      eyes: headEyes('#111', -24, 12, 5.4),
    }),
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
