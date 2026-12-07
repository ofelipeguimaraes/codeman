//! View > Dock Icon > Choose Icon…: a small window showing every icon of the
//! favicon catalogue and every colour, drawn as the Dock will draw them. A
//! click applies at once; the window can stay open while trying several.
//!
//! The previews are a web page because macOS 27 no longer draws images in menu
//! items, so a menu could only offer names. The page is self-contained HTML
//! (`with_html`): the catalogue is inlined, every image is a `data:` URL, its
//! CSP allows nothing from outside, every navigation and new window is
//! refused, and the one thing it can say over IPC is a pick, which is checked
//! against the catalogue before anything uses it.

use serde::Deserialize;
use tao::dpi::LogicalSize;
use tao::event_loop::{EventLoopProxy, EventLoopWindowTarget};
use tao::window::{Window, WindowBuilder, WindowId};
use wry::{NewWindowResponse, WebView, WebViewBuilder};

use crate::config::DockIcon;
use crate::dock_icon;

/// What the page asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Pick {
    /// The app's own icon.
    Default,
    Icon(String),
    Color(String),
    /// Escape or the Done button.
    Close,
}

#[derive(Deserialize)]
struct RawPick {
    kind: String,
    #[serde(default)]
    id: String,
}

/// The pick a page message names, or None for anything else (an id the
/// catalogue does not have included).
pub fn parse(body: &str) -> Option<Pick> {
    if body.len() > 256 {
        return None;
    }
    let raw: RawPick = serde_json::from_str(body).ok()?;
    let c = dock_icon::catalogue();
    match raw.kind.as_str() {
        "default" => Some(Pick::Default),
        "close" => Some(Pick::Close),
        "icon" => c.icons.iter().any(|i| i.id == raw.id).then_some(Pick::Icon(raw.id)),
        "color" => c.palettes.iter().any(|p| p.id == raw.id).then_some(Pick::Color(raw.id)),
        _ => None,
    }
}

/// The state the page shows: the icon and colour, and whether they are on the
/// Dock (false: the app's own icon, with the defaults preselected).
fn state_json(choice: &DockIcon, custom: bool) -> serde_json::Value {
    serde_json::json!({ "icon": choice.icon, "color": choice.color, "custom": custom })
}

/// JSON safe to put inside a `<script>` element.
fn script_json(value: &serde_json::Value) -> String {
    value
        .to_string()
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026")
}

fn page(choice: &DockIcon, custom: bool) -> String {
    let c = dock_icon::catalogue();
    let icons: Vec<serde_json::Value> = c
        .icons
        .iter()
        .map(|i| serde_json::json!({ "id": i.id, "label": i.label, "group": dock_icon::group_label(&i.group), "svg": i.svg }))
        .collect();
    let palettes: Vec<serde_json::Value> = c
        .palettes
        .iter()
        .map(|p| serde_json::json!({ "id": p.id, "label": p.label, "bg": p.bg, "fg": p.fg, "ink": p.ink }))
        .collect();
    let data = serde_json::json!({ "icons": icons, "palettes": palettes, "state": state_json(choice, custom) });
    PAGE.replace("__DATA__", &script_json(&data))
}

const PAGE: &str = r#"<!DOCTYPE html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
  :root { color-scheme: light dark; --accent: #3b82f6; }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; }
  body { font: 13px -apple-system, BlinkMacSystemFont, sans-serif; color: #e5e5e5; background: #0f0f10;
         display: flex; flex-direction: column; -webkit-user-select: none; user-select: none; cursor: default; }
  header { display: flex; align-items: center; gap: 16px; padding: 18px 20px 14px; border-bottom: 1px solid #222; }
  header img { width: 72px; height: 72px; filter: drop-shadow(0 4px 10px rgba(0,0,0,.5)); }
  header h1 { margin: 0 0 4px; font-size: 15px; font-weight: 600; }
  header p { margin: 0; color: #9a9a9a; line-height: 1.4; }
  main { flex: 1; overflow-y: auto; padding: 6px 20px 12px; }
  h2 { margin: 14px 0 8px; font-size: 11px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: #8a8a8a; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, 60px); gap: 8px; }
  .colors { grid-template-columns: repeat(auto-fill, 44px); }
  button.cell { width: 60px; height: 60px; padding: 5px; border: 2px solid transparent; border-radius: 14px;
                background: transparent; cursor: pointer; }
  .colors button.cell { width: 44px; height: 44px; padding: 3px; border-radius: 12px; }
  button.cell img { width: 100%; height: 100%; display: block; }
  button.cell:hover { background: #1d1d20; }
  button.cell[aria-pressed="true"] { border-color: var(--accent); background: #16213a; }
  button.cell:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  footer { display: flex; justify-content: space-between; gap: 8px; padding: 12px 20px; border-top: 1px solid #222; }
  footer button { font: inherit; padding: 6px 14px; border-radius: 7px; border: 1px solid #333; background: #1c1c1f;
                  color: #e5e5e5; cursor: pointer; }
  footer button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  footer button:disabled { opacity: .45; cursor: default; }
  @media (prefers-color-scheme: light) {
    body { color: #1d1d1f; background: #f5f5f7; }
    header, footer { border-color: #dcdce0; }
    header img { filter: drop-shadow(0 4px 10px rgba(0,0,0,.18)); }
    header p, h2 { color: #6e6e73; }
    button.cell:hover { background: #e8e8ed; }
    button.cell[aria-pressed="true"] { background: #e3ecfd; }
    footer button { border-color: #d1d1d6; background: #ffffff; color: #1d1d1f; }
    footer button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  }
</style></head>
<body>
<header>
  <img id="preview" alt="">
  <div><h1>Dock Icon</h1><p id="caption"></p></div>
</header>
<main>
  <div id="icons"></div>
  <h2>Color</h2>
  <div id="colors" class="grid colors" role="group" aria-label="Color"></div>
</main>
<footer>
  <button id="reset">Use Codeman's Own Icon</button>
  <button id="done" class="primary">Done</button>
</footer>
<script>
(function () {
  const DATA = __DATA__;
  let state = DATA.state;
  const send = (kind, id) => window.ipc.postMessage(JSON.stringify(id === undefined ? { kind } : { kind, id }));
  const fill = (svg, p) => svg.replace(/\{bg\}/g, p.bg).replace(/\{fg\}/g, p.fg).replace(/\{ink\}/g, p.ink);
  const url = (icon, p) => 'data:image/svg+xml,' + encodeURIComponent(fill(icon.svg, p));
  const icon = () => DATA.icons.find(i => i.id === state.icon) || DATA.icons[0];
  const palette = () => DATA.palettes.find(p => p.id === state.color) || DATA.palettes[0];
  const iconButtons = new Map();
  const colorButtons = new Map();

  function cell(label, onClick) {
    const b = document.createElement('button');
    b.className = 'cell';
    b.title = label;
    b.setAttribute('aria-label', label);
    const img = document.createElement('img');
    img.alt = '';
    b.appendChild(img);
    b.addEventListener('click', onClick);
    return b;
  }

  // One grid per catalogue group, in catalogue order.
  const iconsRoot = document.getElementById('icons');
  let grid = null, group = null;
  for (const i of DATA.icons) {
    if (i.group !== group) {
      group = i.group;
      const h = document.createElement('h2');
      h.textContent = group;
      iconsRoot.appendChild(h);
      grid = document.createElement('div');
      grid.className = 'grid';
      grid.setAttribute('role', 'group');
      grid.setAttribute('aria-label', group);
      iconsRoot.appendChild(grid);
    }
    const b = cell(i.label, () => { state = { ...state, icon: i.id, custom: true }; render(); send('icon', i.id); });
    grid.appendChild(b);
    iconButtons.set(i.id, b);
  }
  const colorsRoot = document.getElementById('colors');
  for (const p of DATA.palettes) {
    const b = cell(p.label, () => { state = { ...state, color: p.id, custom: true }; render(); send('color', p.id); });
    colorsRoot.appendChild(b);
    colorButtons.set(p.id, b);
  }

  function render() {
    const i = icon(), p = palette();
    document.getElementById('preview').src = url(i, p);
    document.getElementById('caption').textContent = state.custom
      ? i.label + ' in ' + p.label + ', on the Dock now.'
      : "The Dock shows Codeman's own icon. Pick an icon or a color to change it.";
    for (const [id, b] of iconButtons) {
      b.firstChild.src = url(DATA.icons.find(x => x.id === id), p);
      b.setAttribute('aria-pressed', String(state.custom && id === i.id));
    }
    for (const [id, b] of colorButtons) {
      b.firstChild.src = url(i, DATA.palettes.find(x => x.id === id));
      b.setAttribute('aria-pressed', String(state.custom && id === p.id));
    }
    document.getElementById('reset').disabled = !state.custom;
  }

  // The app sends the state back after every change made elsewhere (the menu).
  window.codemanDockState = (next) => { state = next; render(); };
  document.getElementById('reset').addEventListener('click', () => { state = { ...state, custom: false }; render(); send('default'); });
  document.getElementById('done').addEventListener('click', () => send('close'));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') send('close'); });
  document.addEventListener('contextmenu', (e) => e.preventDefault());
  render();
})();
</script>
</body></html>
"#;

/// The open picker window.
pub struct DockPicker {
    pub window: Window,
    webview: WebView,
}

impl DockPicker {
    /// Opens the picker. `on_pick` turns a pick into the app's event.
    pub fn open<E: 'static>(
        target: &EventLoopWindowTarget<E>,
        proxy: EventLoopProxy<E>,
        choice: &DockIcon,
        custom: bool,
        on_pick: fn(Pick) -> E,
    ) -> Result<DockPicker, String> {
        let window = WindowBuilder::new()
            .with_title("Dock Icon")
            .with_inner_size(LogicalSize::new(520.0, 720.0))
            .with_min_inner_size(LogicalSize::new(420.0, 420.0))
            .build(target)
            .map_err(|e| e.to_string())?;
        let webview = WebViewBuilder::new()
            .with_html(page(choice, custom))
            .with_devtools(false)
            .with_accept_first_mouse(true)
            .with_back_forward_navigation_gestures(false)
            // Only the page itself loads; nothing it links to.
            .with_navigation_handler(|url| url == "about:blank")
            .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
            .with_drag_drop_handler(|_| true)
            .with_ipc_handler(move |request| {
                if let Some(pick) = parse(request.body()) {
                    let _ = proxy.send_event(on_pick(pick));
                }
            })
            .build(&window)
            .map_err(|e| e.to_string())?;
        Ok(DockPicker { window, webview })
    }

    pub fn id(&self) -> WindowId {
        self.window.id()
    }

    /// Shows a change made elsewhere (the menu) in the page.
    pub fn show_state(&self, choice: &DockIcon, custom: bool) {
        let script = format!(
            "window.codemanDockState && window.codemanDockState({});",
            script_json(&state_json(choice, custom))
        );
        let _ = self.webview.evaluate_script(&script);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_known_picks_are_read() {
        let c = dock_icon::catalogue();
        let icon = &c.icons[0].id;
        let color = &c.palettes[0].id;
        assert_eq!(
            parse(&format!(r#"{{"kind":"icon","id":"{icon}"}}"#)),
            Some(Pick::Icon(icon.clone()))
        );
        assert_eq!(
            parse(&format!(r#"{{"kind":"color","id":"{color}"}}"#)),
            Some(Pick::Color(color.clone()))
        );
        assert_eq!(parse(r#"{"kind":"default"}"#), Some(Pick::Default));
        assert_eq!(parse(r#"{"kind":"close"}"#), Some(Pick::Close));
        assert_eq!(parse(r#"{"kind":"icon","id":"../etc"}"#), None);
        assert_eq!(parse(&format!(r#"{{"kind":"color","id":"{icon}"}}"#)), None);
        assert_eq!(parse(r#"{"kind":"other"}"#), None);
        assert_eq!(parse("not json"), None);
        assert_eq!(parse(&format!(r#"{{"kind":"icon","id":"{}"}}"#, "a".repeat(300))), None);
    }

    #[test]
    fn the_page_inlines_the_catalogue_without_closing_its_script() {
        let choice = DockIcon {
            icon: "robot-tv".into(),
            color: "grape".into(),
        };
        let html = page(&choice, true);
        assert!(!html.contains("__DATA__"));
        let script = &html[html.find("const DATA = ").unwrap()..];
        let end = script.find("</script>").unwrap();
        // The inlined SVGs carry `</svg>`: escaped, so the script runs whole.
        assert!(script[..end].contains("robot-tv"));
        assert!(!script[..end].contains("</svg>"));
        assert!(html.contains("default-src 'none'"));
    }
}
