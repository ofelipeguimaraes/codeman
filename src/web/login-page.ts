/**
 * @fileoverview The sign-in page a browser gets as the body of a 401.
 *
 * The Basic challenge alone is not enough: once the browser's own dialog is
 * cancelled, or never opens, the page is the 401 body, and an iOS Home Screen app
 * has no reload button to ask again (it showed the bare word "Unauthorized" with
 * no way out). This page carries a form instead.
 *
 * It adds no second way in: the form sends the typed credentials as a normal
 * `Authorization: Basic` header to the URL it is on, so the same check, the same
 * failure buckets and the same session cookie apply. `LOGIN_ATTEMPT_HEADER` only
 * asks for a 401 without the Basic challenge, or a wrong password would open the
 * browser's dialog on top of the form.
 *
 * The page is static: nothing from the request is reflected into it.
 */

/** Sent by the sign-in form and by the Retry probe; suppresses the Basic challenge, nothing else. */
export const LOGIN_ATTEMPT_HEADER = 'x-codeman-login';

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

const LOGIN_SCRIPT = `
(function(){
  var T={
    en:{title:'Sign in to Codeman',user:'Username',pass:'Password',go:'Sign in',busy:'Signing in…',
      bad:'Wrong username or password.',many:'Too many attempts. Wait 15 minutes and try again.',
      net:'Could not reach the server. Check your connection and try again.'},
    pt:{title:'Entrar no Codeman',user:'Usuário',pass:'Senha',go:'Entrar',busy:'Entrando…',
      bad:'Usuário ou senha incorretos.',many:'Muitas tentativas. Espere 15 minutos e tente de novo.',
      net:'Não foi possível falar com o servidor. Confira a conexão e tente de novo.'},
    zh:{title:'登录 Codeman',user:'用户名',pass:'密码',go:'登录',busy:'正在登录…',
      bad:'用户名或密码错误。',many:'尝试次数过多，请等待 15 分钟后重试。',
      net:'无法连接服务器，请检查网络后重试。'}
  };
  var lang=(navigator.language||'en').slice(0,2).toLowerCase();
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
      headers:{Accept:'text/html',Authorization:'Basic '+btoa(bin),'X-Codeman-Login':'1'}
    }).then(function(r){
      if(r.status===401){fail(t.bad);$('pass').select();}
      else if(r.status===429)fail(t.many);
      else if(r.status>=500)fail(t.net);
      else location.reload();
    }).catch(function(){fail(t.net);});
  });
})();`;

/** The static sign-in page (see the file overview). */
export function loginPage(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="color-scheme" content="light dark">
<title>Codeman</title>
<style>
:root{--bg:#f5f6f8;--ink:#171b22;--soft:#596273;--line:#8a93a3;--field:#fff;--btn:#1d5fd1;--bad:#b42318}
@media (prefers-color-scheme:dark){:root{--bg:#11151c;--ink:#e8ebf0;--soft:#a3acba;--line:#5d6777;--field:#1a2029;--btn:#2563d8;--bad:#ff9a8f}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100dvh;display:grid;place-items:center;background:var(--bg);color:var(--ink);
font:16px/1.4 system-ui,-apple-system,sans-serif;
padding:calc(24px + env(safe-area-inset-top)) 24px calc(24px + env(safe-area-inset-bottom))}
form{width:100%;max-width:340px}
h1{font-size:24px;line-height:1.2;margin:0 0 24px}
label{display:block;font-size:14px;color:var(--soft);margin:0 0 6px}
input{display:block;width:100%;height:48px;padding:0 14px;margin:0 0 16px;font:inherit;color:var(--ink);
background:var(--field);border:1px solid var(--line);border-radius:10px}
button{width:100%;height:48px;font:inherit;font-weight:600;color:#fff;background:var(--btn);border:0;border-radius:10px;cursor:pointer}
button:disabled{opacity:.7;cursor:default}
input:focus-visible,button:focus-visible{outline:2px solid var(--btn);outline-offset:2px}
#error{min-height:44px;margin:12px 0 0;color:var(--bad)}
</style></head><body>
<form id="form" method="post">
<h1 id="title">Sign in to Codeman</h1>
<label for="user" id="userLabel">Username</label>
<input id="user" name="username" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required>
<label for="pass" id="passLabel">Password</label>
<input id="pass" name="password" type="password" autocomplete="current-password" required>
<button id="go" type="submit">Sign in</button>
<p id="error" role="alert"></p>
</form>
<script>${LOGIN_SCRIPT}</script></body></html>`;
}
