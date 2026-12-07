//! The Dock icon (View > Dock Icon): any icon of the browser-tab icon catalogue
//! (App Settings > Appearance > Icon on the web page), in any of its colours.
//!
//! The catalogue is `assets/favicons.json`, generated from
//! `src/web/favicon-catalog.ts` (`npm run generate:desktop-favicons`, pinned by
//! `test/desktop-favicons-sync.test.ts`), so the Dock offers exactly what the
//! page offers. An icon is an SVG template with `{bg}`, `{fg}` and `{ink}`
//! slots filled from a palette, and AppKit draws SVG itself (NSImage), so
//! nothing is rasterized ahead of time.
//!
//! `setApplicationIconImage` changes the icon of the RUNNING app only: the
//! bundle is never touched (its code signature stays valid), so an icon kept in
//! the Dock shows Codeman's own icon while the app is not running.

use serde::Deserialize;
use std::sync::OnceLock;

use crate::config::DockIcon;

const CATALOGUE_JSON: &str = include_str!("../assets/favicons.json");

#[derive(Debug, Deserialize)]
pub struct Icon {
    pub id: String,
    pub label: String,
    pub group: String,
    pub svg: String,
}

#[derive(Debug, Deserialize)]
pub struct Palette {
    pub id: String,
    pub label: String,
    pub bg: String,
    pub fg: String,
    pub ink: String,
}

#[derive(Debug, Deserialize)]
pub struct Defaults {
    pub icon: String,
    pub color: String,
}

#[derive(Debug, Deserialize)]
pub struct Catalogue {
    pub icons: Vec<Icon>,
    pub palettes: Vec<Palette>,
    pub defaults: Defaults,
}

/// The embedded catalogue. It is generated and tested, so a parse failure is
/// a build defect: the menu then simply offers nothing.
pub fn catalogue() -> &'static Catalogue {
    static CATALOGUE: OnceLock<Catalogue> = OnceLock::new();
    CATALOGUE.get_or_init(|| {
        serde_json::from_str(CATALOGUE_JSON).unwrap_or_else(|e| {
            eprintln!("codeman-desktop: the Dock icon catalogue does not parse: {e}");
            Catalogue {
                icons: Vec::new(),
                palettes: Vec::new(),
                defaults: Defaults {
                    icon: String::new(),
                    color: String::new(),
                },
            }
        })
    })
}

/// The heading of a catalogue group in the Icon menu.
pub fn group_label(group: &str) -> &str {
    match group {
        "buddy" => "Buddies",
        "robot" => "Robots",
        "tech" => "Tech",
        other => other,
    }
}

/// The icon and palette a choice names, each falling back to the catalogue's
/// default when unknown (the web page's rule), so an id a later catalogue
/// dropped still shows something.
pub fn resolve(choice: &DockIcon) -> Option<(&'static Icon, &'static Palette)> {
    let c = catalogue();
    let icon = c
        .icons
        .iter()
        .find(|i| i.id == choice.icon)
        .or_else(|| c.icons.iter().find(|i| i.id == c.defaults.icon))?;
    let palette = c
        .palettes
        .iter()
        .find(|p| p.id == choice.color)
        .or_else(|| c.palettes.iter().find(|p| p.id == c.defaults.color))?;
    Some((icon, palette))
}

/// The SVG of `icon` in `palette`. With `dock_margin` the 64-unit tile gets the
/// margin macOS app icons keep around their body (about a tenth of the canvas
/// on each side), so it sits in the Dock at the size of its neighbours.
pub fn svg(icon: &Icon, palette: &Palette, dock_margin: bool) -> String {
    let filled = icon
        .svg
        .replace("{bg}", &palette.bg)
        .replace("{fg}", &palette.fg)
        .replace("{ink}", &palette.ink);
    match dock_margin {
        true => filled.replacen("viewBox=\"0 0 64 64\"", "viewBox=\"-7 -7 78 78\"", 1),
        false => filled,
    }
}

/// Puts `choice` on the Dock, or the app's own icon for None. False when the
/// image could not be drawn (macOS older than 13 has no SVG in NSImage); the
/// Dock is then left as it was. Main thread only.
#[cfg(target_os = "macos")]
pub fn apply(choice: Option<&DockIcon>) -> bool {
    match choice {
        None => imp::set_dock_image(None),
        Some(choice) => match resolve(choice) {
            Some((icon, palette)) => imp::set_dock_image(Some(&svg(icon, palette, true))),
            None => false,
        },
    }
}

#[cfg(not(target_os = "macos"))]
pub fn apply(_choice: Option<&DockIcon>) -> bool {
    false
}

#[cfg(target_os = "macos")]
mod imp {
    use objc2::rc::Retained;
    use objc2::AllocAnyThread;
    use objc2_app_kit::{NSApplication, NSImage};
    use objc2_foundation::{MainThreadMarker, NSData, NSSize};

    fn image(svg: &str) -> Option<Retained<NSImage>> {
        let data = NSData::with_bytes(svg.as_bytes());
        let image = NSImage::initWithData(NSImage::alloc(), &data)?;
        image.isValid().then_some(image)
    }

    pub(super) fn set_dock_image(svg: Option<&str>) -> bool {
        let Some(mtm) = MainThreadMarker::new() else {
            return false;
        };
        let image = match svg {
            None => None,
            Some(svg) => match image(svg) {
                Some(image) => {
                    // Drawn from vectors at the size the Dock asks for; this is
                    // only the nominal size.
                    image.setSize(NSSize::new(1024.0, 1024.0));
                    Some(image)
                }
                None => return false,
            },
        };
        let app = NSApplication::sharedApplication(mtm);
        // SAFETY: on the main thread (checked above); nil restores the bundle's icon.
        unsafe { app.setApplicationIconImage(image.as_deref()) };
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_catalogue_parses_and_names_its_defaults() {
        let c = catalogue();
        assert!(c.icons.len() >= 20, "{} icons", c.icons.len());
        assert!(c.palettes.len() >= 10, "{} palettes", c.palettes.len());
        assert!(c.icons.iter().any(|i| i.id == c.defaults.icon));
        assert!(c.palettes.iter().any(|p| p.id == c.defaults.color));
        for icon in &c.icons {
            assert!(
                icon.svg.contains("viewBox=\"0 0 64 64\""),
                "{} has another viewBox",
                icon.id
            );
        }
    }

    #[test]
    fn unknown_ids_fall_back_to_the_defaults() {
        let c = catalogue();
        let choice = DockIcon {
            icon: "gone".into(),
            color: "gone".into(),
        };
        let (icon, palette) = resolve(&choice).unwrap();
        assert_eq!(icon.id, c.defaults.icon);
        assert_eq!(palette.id, c.defaults.color);
    }

    #[test]
    fn the_svg_is_filled_and_given_the_dock_margin() {
        let c = catalogue();
        let (icon, palette) = (&c.icons[0], &c.palettes[0]);
        let plain = svg(icon, palette, false);
        assert!(!plain.contains("{bg}") && !plain.contains("{fg}") && !plain.contains("{ink}"));
        assert!(plain.contains(&palette.bg));
        let docked = svg(icon, palette, true);
        assert!(docked.contains("viewBox=\"-7 -7 78 78\""));
    }
}
