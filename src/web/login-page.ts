/**
 * @fileoverview The sign-in page: the body of the 401 a browser gets for a page load.
 *
 * Browsers are never sent the Basic challenge (`isBrowserRequest`, middleware/auth.ts),
 * so they show this page and no password dialog of their own: an iOS Home Screen app
 * whose dialog was dismissed was left on the bare word "Unauthorized" with no way out.
 *
 * It adds no second way in: the form sends the typed credentials as a normal
 * `Authorization: Basic` header to the URL it is on, so the same check, the same
 * failure buckets and the same session cookie apply.
 *
 * Nothing here can be loaded from `/styles.css` or `/fonts/`, which need the sign-in
 * this page is for, so the palette, the font and the logo travel inside the page.
 * Nothing from the request is reflected into it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMultiUserMode } from '../config/multiuser.js';
import { resolveFaviconSvg, STOCK_FAVICON_SVG } from './favicon-catalog.js';
import { readUserPreferences } from './user-preferences.js';

type LoginFont = 'manrope' | 'nunito' | 'system';

/**
 * Per skin: --bg-dark, --bg-input, --text, --text-dim, --text-muted, --accent, --accent-ink,
 * --red and the UI font. A copy of the skin blocks in styles.css, pinned by
 * test/login-page.test.ts.
 */
export const LOGIN_PALETTES: Readonly<Record<string, readonly [...string[], LoginFont]>> = {
  'daylight-blue': ['#11151c', '#202833', '#f3f6fa', '#98a2b1', '#717b8c', '#38b6f0', '#04223a', '#e06363', 'manrope'],
  'daylight-green': ['#11151c', '#202833', '#f3f6fa', '#98a2b1', '#717b8c', '#2fd3aa', '#062019', '#e06363', 'manrope'],
  og: ['#09090b', '#1a1a1f', '#ececf0', '#8b8b97', '#52525e', '#3b82f6', '#0b1220', '#ef4444', 'system'],
  'paper-gray': ['#f3f4f6', '#eef1f4', '#1f2328', '#59636e', '#6e7781', '#0969da', '#ffffff', '#cf222e', 'manrope'],
  'solarized-light': [
    '#fdf6e3',
    '#eee8d5',
    '#073642',
    '#586e75',
    '#6f8185',
    '#147ba3',
    '#ffffff',
    '#c43c39',
    'manrope',
  ],
  'catppuccin-latte': [
    '#eff1f5',
    '#e6e9ef',
    '#4c4f69',
    '#5c5f77',
    '#6c6f85',
    '#1e66f5',
    '#ffffff',
    '#d20f39',
    'manrope',
  ],
  'rose-pine-dawn': ['#faf4ed', '#f2e9e1', '#575279', '#6e6a86', '#797593', '#286983', '#ffffff', '#b4637a', 'manrope'],
  'chatgpt-like-dark': [
    '#181818',
    '#303030',
    '#ececec',
    '#b4b4b4',
    '#8f8f8f',
    '#ececec',
    '#0d0d0d',
    '#ff6764',
    'nunito',
  ],
  'chatgpt-like-light': [
    '#f9f9f9',
    '#f3f3f3',
    '#0d0d0d',
    '#5d5d5d',
    '#6f6f6f',
    '#0d0d0d',
    '#ffffff',
    '#ba2623',
    'nunito',
  ],
  'claude-like-dark': [
    '#191919',
    '#262626',
    '#ededed',
    '#a6a6a6',
    '#8a8a8a',
    '#d97757',
    '#ffffff',
    '#eb6263',
    'system',
  ],
  'claude-like-light': [
    '#fafafa',
    '#f3f3f3',
    '#131313',
    '#4a4a4a',
    '#6b6b6b',
    '#ba5b3c',
    '#ffffff',
    '#a42528',
    'system',
  ],
  'gemini-like-dark': [
    '#141824',
    '#222a3e',
    '#e5eaff',
    '#b9c3e2',
    '#9aa8cc',
    '#b6c9ff',
    '#18213a',
    '#ffa3ae',
    'manrope',
  ],
  'gemini-like-light': [
    '#f5f7ff',
    '#eef2fc',
    '#202841',
    '#465575',
    '#596887',
    '#394ca6',
    '#ffffff',
    '#ad274d',
    'manrope',
  ],
};

/** Skins stored as one id that follow the system's light or dark mode (CODEMAN_AUTO_SKINS, constants.js). */
const AUTO_SKINS = ['chatgpt-like', 'claude-like', 'gemini-like'];

const FONT_FILES = { manrope: 'manrope-variable.woff2', nunito: 'nunito-latin-variable.woff2' } as const;

export const LOGIN_PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; " +
  "connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'self'";

/** A browser, judged by the token every one of them sends. curl, hooks and the CLIs do not. */
export function isBrowserRequest(req: { headers: Record<string, string | string[] | undefined> }): boolean {
  return String(req.headers['user-agent'] ?? '').startsWith('Mozilla/');
}

/** Whether a 401 for this request is shown to a person as a page (never for `/api` or `/ws`). */
export function wantsLoginPage(req: {
  method: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
}): boolean {
  if (req.method !== 'GET') return false;
  const path = (req.url ?? '').split('?')[0];
  if (path.startsWith('/api/') || path.startsWith('/ws/')) return false;
  const accept = req.headers.accept;
  return typeof accept === 'string' && accept.includes('text/html');
}

/** What the page looks like: the instance's icon and, where they are known, its skin and language. */
export interface LoginPageView {
  logoSvg?: string;
  /** The chosen skin id. Unknown (multi-user mode has one per person) leaves it to this browser's own copy. */
  skin?: string;
  language?: string;
  /** Where the bundled fonts are; without it the page uses system fonts. */
  publicDir?: string;
}

/** The view for the stored settings. Multi-user mode reveals no person's preferences here. */
export function loginPageView(settings: Record<string, unknown>, publicDir: string): LoginPageView {
  const own = isMultiUserMode() ? undefined : readUserPreferences(settings).settings;
  return {
    logoSvg: resolveFaviconSvg(settings) ?? STOCK_FAVICON_SVG,
    skin: own?.skin,
    language: own?.language,
    publicDir,
  };
}

const fontCache = new Map<string, string>();

function fontFace(font: keyof typeof FONT_FILES, publicDir: string): string {
  let data = fontCache.get(font);
  if (data === undefined) {
    try {
      data = readFileSync(join(publicDir, 'fonts', FONT_FILES[font])).toString('base64');
    } catch {
      return ''; // the system font takes over
    }
    fontCache.set(font, data);
  }
  return `@font-face{font-family:'${font}';font-weight:400 800;src:url(data:font/woff2;base64,${data}) format('woff2')}`;
}

/** The skins a stored id can show: itself, or both halves of one that follows the system. */
function variantsOf(skin: string | undefined): string[] {
  const family = (skin ?? '').replace(/-(light|dark)$/, '');
  if (AUTO_SKINS.includes(family)) return [`${family}-light`, `${family}-dark`];
  return skin && Object.hasOwn(LOGIN_PALETTES, skin) ? [skin] : Object.keys(LOGIN_PALETTES);
}

const LOGIN_HEAD_SCRIPT = `
(function(){
  var skin=VIEW.skin;
  try{skin=skin||localStorage.getItem('codeman:skin');}catch(e){}
  var family=String(skin||'').replace(/-(light|dark)$/,''),dark=matchMedia('(prefers-color-scheme: dark)');
  function paint(){
    var p=VIEW.palettes[VIEW.auto.indexOf(family)<0?skin:family+(dark.matches?'-dark':'-light')]||VIEW.palettes['daylight-blue'];
    var s=document.documentElement.style;
    ['bg','field','text','dim','line','accent','ink','red'].forEach(function(n,i){s.setProperty('--'+n,p[i]);});
    s.setProperty('--font',p[8]==='system'?'system-ui':p[8]);
    s.colorScheme=parseInt(p[0].slice(1,3),16)>127?'light':'dark';
  }
  if(!VIEW.palettes['daylight-blue'])VIEW.palettes['daylight-blue']=VIEW.palettes[Object.keys(VIEW.palettes)[0]];
  paint();dark.addEventListener('change',paint);
})();`;

const LOGIN_SCRIPT = `
(function(){
  var T={
    en:{title:'Welcome to Codeman',user:'Username',pass:'Password',go:'Sign in',busy:'Signing in…',
      bad:'Wrong username or password.',many:'Too many attempts. Wait 15 minutes and try again.',
      net:'Could not reach the server. Check your connection and try again.'},
    pt:{title:'Seja bem-vindo ao Codeman',user:'Usuário',pass:'Senha',go:'Entrar',busy:'Entrando…',
      bad:'Usuário ou senha incorretos.',many:'Muitas tentativas. Espere 15 minutos e tente de novo.',
      net:'Não foi possível falar com o servidor. Confira a conexão e tente de novo.'},
    zh:{title:'欢迎使用 Codeman',user:'用户名',pass:'密码',go:'登录',busy:'正在登录…',
      bad:'用户名或密码错误。',many:'尝试次数过多，请等待 15 分钟后重试。',
      net:'无法连接服务器，请检查网络后重试。'}
  };
  var lang=(VIEW.language||navigator.language||'en').slice(0,2).toLowerCase();
  var t=T[lang]||T.en;
  var $=function(id){return document.getElementById(id);};
  document.documentElement.lang=lang==='pt'?'pt-BR':lang==='zh'?'zh-CN':'en';
  $('title').textContent=t.title;$('userLabel').textContent=t.user;
  $('passLabel').textContent=t.pass;$('go').textContent=t.go;
  var fail=function(text){$('error').textContent=text;$('go').disabled=false;$('go').textContent=t.go;};
  $('form').addEventListener('submit',function(e){
    e.preventDefault();
    if($('go').disabled)return;
    $('error').textContent='';$('go').disabled=true;$('go').textContent=t.busy;
    var bytes=new TextEncoder().encode($('user').value.trim()+':'+$('pass').value),bin='';
    for(var i=0;i<bytes.length;i++)bin+=String.fromCharCode(bytes[i]);
    fetch(location.href,{credentials:'same-origin',cache:'no-store',
      headers:{Accept:'text/html',Authorization:'Basic '+btoa(bin)}
    }).then(function(r){
      if(r.status===401){fail(t.bad);$('pass').select();}
      else if(r.status===429)fail(t.many);
      else if(r.status>=500)fail(t.net);
      else location.reload();
    }).catch(function(){fail(t.net);});
  });
})();`;

/** The sign-in page (see the file overview). */
export function loginPage(view: LoginPageView = {}): string {
  const names = variantsOf(view.skin);
  const palettes = Object.fromEntries(names.map((name) => [name, LOGIN_PALETTES[name]]));
  const fonts = new Set(names.map((name) => LOGIN_PALETTES[name].at(-1) as LoginFont));
  const faces = (['manrope', 'nunito'] as const)
    .filter((font) => view.publicDir && fonts.has(font))
    .map((font) => fontFace(font, view.publicDir!))
    .join('');
  const data = JSON.stringify({ skin: view.skin, language: view.language, auto: AUTO_SKINS, palettes });
  const logo = `data:image/svg+xml,${encodeURIComponent(view.logoSvg ?? STOCK_FAVICON_SVG).replace(/'/g, '%27')}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<title>Codeman</title>
<link rel="icon" href="${logo}">
<style>
${faces}
*{box-sizing:border-box}
html{background:var(--bg)}
body{margin:0;min-height:100vh;min-height:100dvh;display:grid;place-items:center;background:var(--bg);color:var(--text);
font:16px/1.4 var(--font),system-ui,-apple-system,sans-serif;
padding:calc(24px + env(safe-area-inset-top)) 24px calc(24px + env(safe-area-inset-bottom))}
form{width:100%;max-width:340px}
img{display:block;width:80px;height:80px;margin:0 auto 20px}
h1{font-size:24px;font-weight:700;line-height:1.25;text-align:center;text-wrap:balance;margin:0 0 28px}
label{display:block;font-size:14px;color:var(--dim);margin:0 0 6px}
input{display:block;width:100%;height:48px;padding:0 14px;margin:0 0 16px;font:inherit;color:var(--text);
background:var(--field);border:1px solid var(--line);border-radius:12px}
button{width:100%;height:48px;margin-top:8px;font:inherit;font-weight:700;color:var(--ink);background:var(--accent);
border:0;border-radius:12px;cursor:pointer}
button:disabled{opacity:.7;cursor:default}
input:focus-visible,button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
#error{min-height:44px;margin:12px 0 0;text-align:center;color:var(--red)}
</style>
<script>var VIEW=${data.replace(/</g, '\\u003c')};${LOGIN_HEAD_SCRIPT}</script></head><body>
<form id="form" method="post">
<img src="${logo}" alt="">
<h1 id="title">Welcome to Codeman</h1>
<label for="user" id="userLabel">Username</label>
<input id="user" name="username" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required>
<label for="pass" id="passLabel">Password</label>
<input id="pass" name="password" type="password" autocomplete="current-password" required>
<button id="go" type="submit">Sign in</button>
<p id="error" role="alert"></p>
</form>
<script>${LOGIN_SCRIPT}</script></body></html>`;
}
