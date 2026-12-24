//! The Hearth mark as the icon of a Windows program, for the build scripts
//! of `hearth-app` and `hearth-setup`.
//!
//! Explorer, the start menu, pinned taskbar buttons and the entry in the
//! Windows settings show the first icon group inside the `.exe`; the icon a
//! window sets at run time never reaches them. The group goes into a `.res`
//! file, which the MSVC linker takes like an object file. Written by hand
//! rather than with `rc.exe` (Windows SDK, not on every machine) or another
//! crate: the format is a handful of fixed headers.

use std::path::Path;

/// Sizes in the group: what Windows picks for lists, the start menu and the
/// taskbar at 100 to 200 % scaling, and for Explorer's large views.
pub const SIZES: [u32; 9] = [16, 20, 24, 32, 40, 48, 64, 128, 256];

/// Resource type of one icon image.
const RT_ICON: u16 = 3;
/// Resource type of the group that lists the images of one icon.
const RT_GROUP_ICON: u16 = 14;
/// `MOVEABLE | DISCARDABLE`, what `rc.exe` writes for icon images.
const ICON_FLAGS: u16 = 0x1010;
/// `MOVEABLE | PURE | DISCARDABLE`, what `rc.exe` writes for icon groups.
const GROUP_FLAGS: u16 = 0x1030;

/// Writes `icon.res` with `images` (side length, RGBA rows top first) into
/// `out` and has the linker add it to the package's programs.
#[allow(clippy::disallowed_methods)] // fsguard: allow(build script, writes only into Cargo's OUT_DIR)
pub fn link(out: &Path, images: &[(u32, Vec<u8>)]) {
    let file = out.join("icon.res");
    // fsguard: allow(build script, writes only into Cargo's OUT_DIR)
    std::fs::write(&file, resource(images))
        .unwrap_or_else(|e| panic!("{} schreiben: {e}", file.display()));
    println!("cargo::rustc-link-arg-bins={}", file.display());
}

/// A 32-bit resource file with one icon group (ID 1) made of `images`.
pub fn resource(images: &[(u32, Vec<u8>)]) -> Vec<u8> {
    let mut out = Vec::new();
    // An empty first entry marks the file as 32-bit (not Windows 3.x).
    entry(&mut out, 0, 0, 0, &[]);
    let mut group = Vec::new();
    group.extend_from_slice(&0u16.to_le_bytes());
    // 1 = icons, 2 would be cursors.
    group.extend_from_slice(&1u16.to_le_bytes());
    group.extend_from_slice(&count(images.len()).to_le_bytes());
    for (index, (side, rgba)) in images.iter().enumerate() {
        let id = count(index + 1);
        let image = bitmap(*side, rgba);
        // 0 stands for 256 (the field is one byte).
        let byte = u8::try_from(*side).unwrap_or(0);
        group.extend_from_slice(&[byte, byte, 0, 0]);
        group.extend_from_slice(&1u16.to_le_bytes());
        group.extend_from_slice(&32u16.to_le_bytes());
        group.extend_from_slice(&size(image.len()).to_le_bytes());
        group.extend_from_slice(&id.to_le_bytes());
        entry(&mut out, RT_ICON, id, ICON_FLAGS, &image);
    }
    entry(&mut out, RT_GROUP_ICON, 1, GROUP_FLAGS, &group);
    out
}

fn count(n: usize) -> u16 {
    u16::try_from(n).expect("zu viele Bilder im Symbol")
}

fn size(n: usize) -> u32 {
    u32::try_from(n).expect("Bild zu groß")
}

/// One resource: header with numeric type and name, the data, then padding
/// to four bytes.
fn entry(out: &mut Vec<u8>, kind: u16, id: u16, flags: u16, data: &[u8]) {
    out.extend_from_slice(&size(data.len()).to_le_bytes());
    // Header size: always 32 with a numeric type and name.
    out.extend_from_slice(&32u32.to_le_bytes());
    out.extend_from_slice(&[0xff, 0xff]);
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend_from_slice(&[0xff, 0xff]);
    out.extend_from_slice(&id.to_le_bytes());
    // Data version, flags, language (neutral), version, characteristics.
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(data);
    while !out.len().is_multiple_of(4) {
        out.push(0);
    }
}

/// One icon image as a device-independent bitmap: header with twice the
/// height (colors plus mask), BGRA rows bottom first, then the one-bit mask
/// with 1 for transparent pixels (only programs from before alpha read it).
fn bitmap(side: u32, rgba: &[u8]) -> Vec<u8> {
    let width = side as usize;
    assert_eq!(rgba.len(), width * width * 4, "Bild {side} × {side}");
    let mask_row = width.div_ceil(32) * 4;
    let pixels = width * width * 4 + mask_row * width;
    let mut out = Vec::with_capacity(40 + pixels);
    out.extend_from_slice(&40u32.to_le_bytes());
    out.extend_from_slice(&side.to_le_bytes());
    out.extend_from_slice(&(side * 2).to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&32u16.to_le_bytes());
    // No compression, the size of the pixels, then resolution and palette
    // (none).
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&size(pixels).to_le_bytes());
    out.extend_from_slice(&[0; 16]);
    for row in rgba.chunks_exact(width * 4).rev() {
        for [r, g, b, a] in row.as_chunks::<4>().0 {
            out.extend_from_slice(&[*b, *g, *r, *a]);
        }
    }
    for row in rgba.chunks_exact(width * 4).rev() {
        let mut bits = vec![0u8; mask_row];
        for (x, [_, _, _, alpha]) in row.as_chunks::<4>().0.iter().enumerate() {
            if *alpha == 0 {
                bits[x / 8] |= 0x80 >> (x % 8);
            }
        }
        out.extend_from_slice(&bits);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u16_at(data: &[u8], at: usize) -> u16 {
        u16::from_le_bytes([data[at], data[at + 1]])
    }

    fn u32_at(data: &[u8], at: usize) -> u32 {
        u32::from_le_bytes(data[at..at + 4].try_into().unwrap())
    }

    /// (type, id, data) of every entry, checking the header layout.
    fn entries(file: &[u8]) -> Vec<(u16, u16, &[u8])> {
        let mut at = 0;
        let mut found = Vec::new();
        while at < file.len() {
            assert!(at.is_multiple_of(4), "entries start on four bytes");
            let length = u32_at(file, at) as usize;
            assert_eq!(u32_at(file, at + 4), 32, "header size");
            assert_eq!(u16_at(file, at + 8), 0xffff);
            assert_eq!(u16_at(file, at + 12), 0xffff);
            let data = &file[at + 32..at + 32 + length];
            found.push((u16_at(file, at + 10), u16_at(file, at + 14), data));
            at += (32 + length).div_ceil(4) * 4;
        }
        assert_eq!(at, file.len(), "no stray bytes at the end");
        found
    }

    fn images() -> Vec<(u32, Vec<u8>)> {
        SIZES
            .iter()
            .map(|&side| (side, crate::mark::rgba(side as usize, crate::mark::BRAND)))
            .collect()
    }

    #[test]
    fn the_file_holds_one_group_with_every_size() {
        let file = resource(&images());
        assert_eq!(
            &file[..32],
            &[
                0, 0, 0, 0, 32, 0, 0, 0, 0xff, 0xff, 0, 0, 0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0,
                0, 0, 0, 0, 0, 0, 0, 0, 0
            ],
            "the empty first entry of 32-bit resource files"
        );
        let found = entries(&file);
        let (kind, id, group) = *found.last().unwrap();
        assert_eq!((kind, id), (RT_GROUP_ICON, 1));
        assert_eq!(u16_at(group, 2), 1, "icons, not cursors");
        assert_eq!(usize::from(u16_at(group, 4)), SIZES.len());
        assert_eq!(group.len(), 6 + 14 * SIZES.len());
        for (index, &side) in SIZES.iter().enumerate() {
            let item = &group[6 + 14 * index..6 + 14 * (index + 1)];
            let expected = if side == 256 { 0 } else { side as u8 };
            assert_eq!((item[0], item[1]), (expected, expected), "size {side}");
            assert_eq!((u16_at(item, 4), u16_at(item, 6)), (1, 32));
            let image_id = u16_at(item, 12);
            let (_, _, image) = found
                .iter()
                .find(|(kind, id, _)| *kind == RT_ICON && *id == image_id)
                .expect("the group names an image that exists");
            assert_eq!(u32_at(item, 8) as usize, image.len(), "size {side}");
        }
        assert_eq!(found.len(), SIZES.len() + 2);
    }

    #[test]
    fn images_are_bitmaps_with_a_mask_for_the_corners() {
        let side = 32u32;
        let rgba = crate::mark::rgba(side as usize, crate::mark::BRAND);
        let image = bitmap(side, &rgba);
        assert_eq!(u32_at(&image, 0), 40);
        assert_eq!((u32_at(&image, 4), u32_at(&image, 8)), (32, 64));
        assert_eq!(u16_at(&image, 14), 32, "bits per pixel");
        assert_eq!(image.len(), 40 + 32 * 32 * 4 + 4 * 32);
        // Bottom row first: the first pixel is the bottom left corner, which
        // the rounded square leaves out.
        assert_eq!(image[40 + 3], 0, "corner transparent");
        let mask = &image[40 + 32 * 32 * 4..];
        assert_eq!(mask[0] & 0x80, 0x80, "corner masked out");
        // The middle of the bottom row is the brand color, opaque.
        let middle = 40 + 16 * 4;
        let [r, g, b] = crate::mark::BRAND;
        assert_eq!(&image[middle..middle + 4], &[b, g, r, 255]);
        assert_eq!(mask[2] & 0x80, 0, "middle not masked");
    }
}
