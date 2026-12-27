//! Folders for tests of code that goes through the guard.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use std::sync::Once;

/// A temporary folder registered with the guard, deleted when dropped.
/// The first call also registers hearth's data folder, which code under
/// test uses like the programs do (git's empty hook folder, markers).
pub(crate) fn test_dir() -> tempfile::TempDir {
    static DATA: Once = Once::new();
    DATA.call_once(|| {
        let data = crate::paths::local_data_dir().expect("hearth's data folder");
        super::allow_created(&data, super::ALL).expect("registering hearth's data folder");
    });
    let dir = tempfile::tempdir().expect("temporary folder");
    super::allow(dir.path(), super::ALL).expect("registering the temporary folder");
    dir
}
