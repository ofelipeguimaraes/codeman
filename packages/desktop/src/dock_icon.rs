//! A Dock icon of the user's choosing (View > Dock Icon).
//!
//! The chosen image is checked first (AppKit must be able to read it), then
//! copied next to the app's settings as `dock-icon.<ext>`, so moving or
//! deleting the original keeps the icon. The copy is what the config names and
//! what every launch puts on the Dock with `setApplicationIconImage`.
//!
//! That call changes the icon of the RUNNING app only: nothing in the bundle is
//! touched (which would break its code signature), so a Dock icon kept in the
//! Dock shows the app's own icon again while Codeman is not running.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// The file name of the stored copy, without its extension.
const STORED_STEM: &str = "dock-icon";

/// The image types the picker offers, all of which NSImage reads.
pub const EXTENSIONS: [&str; 8] = ["png", "jpg", "jpeg", "icns", "heic", "tiff", "tif", "gif"];

/// The lowercase extension of `path` when it is one the picker offers.
pub fn usable_extension(path: &Path) -> Option<String> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    EXTENSIONS.contains(&ext.as_str()).then_some(ext)
}

/// Copies `source` into `dir` as `dock-icon.<ext>` and returns the copy's
/// path. Copies of another type left by an earlier choice are removed, so the
/// folder only ever holds the one in use.
pub fn store(source: &Path, dir: &Path) -> io::Result<PathBuf> {
    let ext = usable_extension(source)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "not an image type the Dock icon takes"))?;
    fs::create_dir_all(dir)?;
    let target = dir.join(format!("{STORED_STEM}.{ext}"));
    // Copied under a temporary name and renamed, so a failed copy never
    // leaves half an image where the next launch reads it.
    let tmp = dir.join(format!(".{STORED_STEM}.{ext}.tmp"));
    fs::copy(source, &tmp)?;
    fs::rename(&tmp, &target)?;
    remove_stored_except(dir, Some(&target));
    Ok(target)
}

/// Removes every stored copy in `dir` but `keep`.
pub fn remove_stored_except(dir: &Path, keep: Option<&Path>) {
    for ext in EXTENSIONS {
        let path = dir.join(format!("{STORED_STEM}.{ext}"));
        if Some(path.as_path()) != keep {
            let _ = fs::remove_file(path);
        }
    }
}

/// Puts the image at `path` on the Dock, or the app's own icon for None.
/// False when the image could not be read (the Dock is then left as it was).
/// Main thread only.
#[cfg(target_os = "macos")]
pub fn apply(path: Option<&Path>) -> bool {
    imp::apply(path)
}

/// Asks for an image with the system's open panel. None when cancelled.
/// Main thread only.
#[cfg(target_os = "macos")]
pub fn choose() -> Option<PathBuf> {
    imp::choose()
}

#[cfg(not(target_os = "macos"))]
pub fn apply(_path: Option<&Path>) -> bool {
    false
}

#[cfg(not(target_os = "macos"))]
pub fn choose() -> Option<PathBuf> {
    None
}

#[cfg(target_os = "macos")]
mod imp {
    use std::path::{Path, PathBuf};

    use objc2::rc::Retained;
    use objc2::AllocAnyThread;
    use objc2_app_kit::{NSApplication, NSImage, NSModalResponseOK, NSOpenPanel};
    use objc2_foundation::{MainThreadMarker, NSArray, NSString};

    use super::EXTENSIONS;

    pub(super) fn apply(path: Option<&Path>) -> bool {
        let Some(mtm) = MainThreadMarker::new() else {
            return false;
        };
        let app = NSApplication::sharedApplication(mtm);
        let image: Option<Retained<NSImage>> = match path {
            None => None,
            Some(path) => {
                let Some(text) = path.to_str() else {
                    return false;
                };
                let file = NSString::from_str(text);
                let image = NSImage::initWithContentsOfFile(NSImage::alloc(), &file);
                // An NSImage with no representation is a file AppKit could
                // open but not decode: refuse it rather than blank the Dock.
                match image {
                    Some(image) if image.isValid() => Some(image),
                    _ => return false,
                }
            }
        };
        // SAFETY: on the main thread (checked above); nil restores the bundle's icon.
        unsafe { app.setApplicationIconImage(image.as_deref()) };
        true
    }

    pub(super) fn choose() -> Option<PathBuf> {
        let mtm = MainThreadMarker::new()?;
        let panel = NSOpenPanel::openPanel(mtm);
        panel.setCanChooseFiles(true);
        panel.setCanChooseDirectories(false);
        panel.setAllowsMultipleSelection(false);
        panel.setMessage(Some(&NSString::from_str("Choose an image for Codeman's Dock icon")));
        panel.setPrompt(Some(&NSString::from_str("Use Image")));
        let types: Vec<Retained<NSString>> = EXTENSIONS.iter().map(|e| NSString::from_str(e)).collect();
        let types = NSArray::from_retained_slice(&types);
        // Deprecated for allowedContentTypes (UniformTypeIdentifiers), which
        // would add a framework for this one call; it still filters by
        // extension on every macOS the app supports.
        #[allow(deprecated)]
        panel.setAllowedFileTypes(Some(&types));
        if panel.runModal() != NSModalResponseOK {
            return None;
        }
        let url = panel.URLs().firstObject()?;
        url.path().map(|p| PathBuf::from(p.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("codeman-dock-icon-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn only_image_types_are_usable() {
        assert_eq!(usable_extension(Path::new("/a/b.PNG")), Some("png".into()));
        assert_eq!(usable_extension(Path::new("/a/b.icns")), Some("icns".into()));
        assert_eq!(usable_extension(Path::new("/a/b.txt")), None);
        assert_eq!(usable_extension(Path::new("/a/b")), None);
    }

    #[test]
    fn storing_keeps_one_copy_and_survives_the_original() {
        let dir = tmp_dir("store");
        let src = dir.join("source");
        fs::create_dir_all(&src).unwrap();
        let png = src.join("mine.png");
        fs::write(&png, b"png bytes").unwrap();
        let stored = store(&png, &dir).unwrap();
        assert_eq!(stored, dir.join("dock-icon.png"));
        fs::remove_file(&png).unwrap();
        assert_eq!(fs::read(&stored).unwrap(), b"png bytes");

        let icns = src.join("other.icns");
        fs::write(&icns, b"icns bytes").unwrap();
        let stored = store(&icns, &dir).unwrap();
        assert_eq!(stored, dir.join("dock-icon.icns"));
        assert!(!dir.join("dock-icon.png").exists());

        assert!(store(&src.join("notes.txt"), &dir).is_err());
        remove_stored_except(&dir, None);
        assert!(!stored.exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
