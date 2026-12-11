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
//! AppKit applies the icon to the running app and sets the Finder custom icon
//! on the app bundle, which macOS can display in the Dock after quit. The
//! bundled Codeman.icns stays the fallback when the custom icon is cleared.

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

/// The argument that makes this binary write a Dock icon PNG and exit
/// (`render_main`), used by `scripts/bundle-macos.sh`.
pub const RENDER_ARG: &str = "--render-dock-icon";

/// Codeman's own icon, the base of the bundle icon when no other is chosen.
#[cfg(target_os = "macos")]
const APP_ICON_PNG: &[u8] = include_bytes!("../assets/icon.png");

/// `codeman-desktop --render-dock-icon <out.png> [<icon>:<color> | codeman]`:
/// writes the Dock icon (the chosen catalogue icon, or Codeman's own icon for
/// `codeman` or nothing) as a 1024x1024 PNG, and exits. An icon or colour id the catalogue does not know falls back to its
/// default, as at runtime.
pub fn render_main() -> ! {
    let args: Vec<String> = std::env::args().skip(2).collect();
    let Some(out) = args.first() else {
        eprintln!("usage: codeman-desktop {RENDER_ARG} <out.png> [<icon>:<color> | codeman]");
        std::process::exit(2);
    };
    let choice = match args.get(1).map(String::as_str) {
        None | Some("") | Some("codeman") => None,
        Some(spec) => match spec.split_once(':') {
            Some((icon, color)) => Some(DockIcon {
                icon: icon.to_string(),
                color: color.to_string(),
            }),
            None => {
                eprintln!("codeman-desktop: the icon must be <icon>:<color> or codeman, not {spec}");
                std::process::exit(2);
            }
        },
    };
    match render_png(choice.as_ref()) {
        Some(png) => match std::fs::write(out, png) {
            Ok(()) => std::process::exit(0),
            Err(e) => {
                eprintln!("codeman-desktop: could not write {out}: {e}");
                std::process::exit(1);
            }
        },
        None => {
            eprintln!("codeman-desktop: could not draw the Dock icon (macOS 13 or later draws SVG)");
            std::process::exit(1);
        }
    }
}

/// The Dock icon for `choice` (None: Codeman's own) as 1024x1024 PNG bytes.
#[cfg(target_os = "macos")]
fn render_png(choice: Option<&DockIcon>) -> Option<Vec<u8>> {
    match choice {
        Some(choice) => {
            let (icon, palette) = resolve(choice)?;
            imp::rasterize(&[imp::Layer::Svg(&svg(icon, palette, true))])
        }
        None => imp::rasterize(&[imp::Layer::Bitmap(APP_ICON_PNG)]),
    }
}

#[cfg(not(target_os = "macos"))]
fn render_png(_choice: Option<&DockIcon>) -> Option<Vec<u8>> {
    None
}

#[derive(Debug)]
pub enum ApplyError {
    Draw,
    /// The running app changed, but the bundle's custom icon could not be set.
    Persist,
}

/// Applies a Dock icon or restores the bundle default. Main thread only.
#[cfg(target_os = "macos")]
pub fn apply(choice: Option<&DockIcon>) -> Result<(), ApplyError> {
    match choice {
        None => imp::set_dock_image(None),
        Some(choice) => {
            let (icon, palette) = resolve(choice).ok_or(ApplyError::Draw)?;
            imp::set_dock_image(Some(&svg(icon, palette, true)))
        }
    }
}

#[cfg(not(target_os = "macos"))]
pub fn apply(_choice: Option<&DockIcon>) -> Result<(), ApplyError> {
    Err(ApplyError::Draw)
}

#[cfg(target_os = "macos")]
mod imp {
    use super::ApplyError;
    use objc2::rc::Retained;
    use objc2::AllocAnyThread;
    use objc2_app_kit::{
        NSApplication, NSBitmapImageFileType, NSBitmapImageRep, NSCompositingOperation, NSDeviceRGBColorSpace,
        NSGraphicsContext, NSImage, NSWorkspace, NSWorkspaceIconCreationOptions,
    };
    use objc2_foundation::{MainThreadMarker, NSBundle, NSData, NSDictionary, NSPoint, NSRect, NSSize};

    /// The side of the rendered bundle icon, in pixels.
    const SIDE: f64 = 1024.0;

    fn image_from(bytes: &[u8]) -> Option<Retained<NSImage>> {
        let data = NSData::with_bytes(bytes);
        let image = NSImage::initWithData(NSImage::alloc(), &data)?;
        image.isValid().then_some(image)
    }

    fn image(svg: &str) -> Option<Retained<NSImage>> {
        image_from(svg.as_bytes())
    }

    /// One image of a rendered icon, drawn over the ones before it.
    pub(super) enum Layer<'a> {
        Svg(&'a str),
        Bitmap(&'a [u8]),
    }

    /// Draws `layers` in order onto a transparent SIDE x SIDE bitmap and
    /// returns it as PNG. Works without a window or NSApplication (the build
    /// runs it from a shell).
    pub(super) fn rasterize(layers: &[Layer]) -> Option<Vec<u8>> {
        let images = layers
            .iter()
            .map(|layer| match layer {
                Layer::Svg(svg) => image(svg),
                Layer::Bitmap(bytes) => image_from(bytes),
            })
            .collect::<Option<Vec<_>>>()?;
        // SAFETY: null planes ask AppKit to allocate the pixels itself.
        let rep = unsafe {
            NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel(
                NSBitmapImageRep::alloc(),
                std::ptr::null_mut(),
                SIDE as isize,
                SIDE as isize,
                8,
                4,
                true,
                false,
                NSDeviceRGBColorSpace,
                0,
                0,
            )
        }?;
        let context = NSGraphicsContext::graphicsContextWithBitmapImageRep(&rep)?;
        let previous = NSGraphicsContext::currentContext();
        NSGraphicsContext::setCurrentContext(Some(&context));
        let rect = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(SIDE, SIDE));
        for image in &images {
            image.drawInRect_fromRect_operation_fraction(rect, NSRect::ZERO, NSCompositingOperation::SourceOver, 1.0);
        }
        context.flushGraphics();
        NSGraphicsContext::setCurrentContext(previous.as_deref());
        // SAFETY: an empty property dictionary is valid for PNG.
        let png = unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new()) }?;
        Some(png.to_vec())
    }

    pub(super) fn set_dock_image(svg: Option<&str>) -> Result<(), ApplyError> {
        let mtm = MainThreadMarker::new().ok_or(ApplyError::Draw)?;
        let image = svg.map(|svg| image(svg).ok_or(ApplyError::Draw)).transpose()?;
        if let Some(image) = &image {
            image.setSize(NSSize::new(SIDE, SIDE));
        }
        // A binary run directly from cargo has no app bundle to customize.
        let bundle = NSBundle::mainBundle();
        let path = bundle.bundlePath();
        let persisted = !path.to_string().ends_with(".app")
            || NSWorkspace::sharedWorkspace().setIcon_forFile_options(
                image.as_deref(),
                &path,
                NSWorkspaceIconCreationOptions::empty(),
            );
        let app = NSApplication::sharedApplication(mtm);
        // SAFETY: on the main thread (checked above); nil restores the bundle's icon.
        unsafe { app.setApplicationIconImage(image.as_deref()) };
        if persisted {
            Ok(())
        } else {
            Err(ApplyError::Persist)
        }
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

    #[cfg(target_os = "macos")]
    #[test]
    fn the_bundle_icon_renders_as_a_1024_png() {
        for choice in [
            None,
            Some(DockIcon {
                icon: catalogue().defaults.icon.clone(),
                color: catalogue().defaults.color.clone(),
            }),
        ] {
            let png = render_png(choice.as_ref()).expect("rendered");
            assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
            // IHDR width and height, big-endian, right after the signature.
            assert_eq!(u32::from_be_bytes(png[16..20].try_into().unwrap()), 1024);
            assert_eq!(u32::from_be_bytes(png[20..24].try_into().unwrap()), 1024);
        }
    }
}
