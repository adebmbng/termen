//! Sixel decoder. Ignores the aspect ratio, as most terminals do.

use crate::graphics::{MAX_PIXELS, MAX_SIDE};

const REGISTERS: usize = 1024;
/// Colours of the VT340 in percent.
const DEFAULTS: [[u32; 3]; 16] = [
    [0, 0, 0], [20, 20, 80], [80, 13, 13], [20, 80, 20], [80, 20, 80], [20, 80, 80], [80, 80, 20], [53, 53, 53],
    [26, 26, 26], [33, 33, 60], [60, 26, 26], [33, 60, 33], [60, 33, 60], [33, 60, 60], [60, 60, 33], [80, 80, 80],
];
/// Limit on painting the same pixels again and again.
const MAX_WORK: usize = MAX_PIXELS * 16;

fn percent([r, g, b]: [u32; 3]) -> [u8; 4] {
    let scale = |v: u32| ((v.min(100) * 255 + 50) / 100) as u8;
    [scale(r), scale(g), scale(b), 255]
}

/// DEC counts hues from blue, so red is 120 and green 240.
fn hls(h: u32, l: u32, s: u32) -> [u8; 4] {
    let (l, s) = (l.min(100) as f32 / 100.0, s.min(100) as f32 / 100.0);
    let a = s * l.min(1.0 - l);
    let channel = |n: u32| {
        let k = ((n * 30 + h % 360 + 240) % 360) as f32 / 30.0;
        ((l - a * (k - 3.0).min(9.0 - k).clamp(-1.0, 1.0)) * 255.0).round() as u8
    };
    [channel(0), channel(8), channel(4), 255]
}

/// Read up to N numbers separated by semicolons. Returns how many were given.
fn numbers<const N: usize>(data: &[u8], at: &mut usize) -> ([u32; N], usize) {
    let (mut out, mut count) = ([0u32; N], 1);
    while let Some(&b) = data.get(*at) {
        match b {
            b'0'..=b'9' if count <= N => {
                out[count - 1] = out[count - 1].saturating_mul(10).saturating_add((b - b'0') as u32);
            }
            b'0'..=b'9' => {}
            b';' => count += 1,
            _ => break,
        }
        *at += 1;
    }
    (out, count)
}

/// Call `paint(x, y, bits, count, color)` for each run of equal sixels. Returns
/// the size that the data declares.
fn run(data: &[u8], mut paint: impl FnMut(usize, usize, u8, usize, [u8; 4])) -> (usize, usize) {
    let mut palette = [[0, 0, 0, 255]; REGISTERS];
    for (slot, color) in palette.iter_mut().zip(DEFAULTS) {
        *slot = percent(color);
    }
    let (mut x, mut y, mut color, mut repeat) = (0, 0, palette[0], 1);
    let (mut size, mut work, mut at) = ((0, 0), 0, 0);
    while let Some(&b) = data.get(at) {
        at += 1;
        match b {
            b'?'..=b'~' => {
                let count = repeat.min(MAX_SIDE - x);
                if b > b'?' && count > 0 {
                    work += count * 6;
                    if work > MAX_WORK {
                        break;
                    }
                    paint(x, y, b - b'?', count, color);
                }
                x += count;
                repeat = 1;
            }
            b'!' => repeat = numbers::<1>(data, &mut at).0[0].max(1) as usize,
            b'$' => x = 0,
            b'-' => {
                x = 0;
                y += 6;
                if y + 6 > MAX_SIDE {
                    break;
                }
            }
            b'#' => {
                let ([register, space, a, b, c], count) = numbers::<5>(data, &mut at);
                let slot = &mut palette[register as usize % REGISTERS];
                match (count >= 5, space) {
                    (true, 1) => *slot = hls(a, b, c),
                    (true, 2) => *slot = percent([a, b, c]),
                    _ => {}
                }
                color = *slot;
            }
            b'"' => {
                let ([_, _, width, height], _) = numbers::<4>(data, &mut at);
                size = ((width as usize).min(MAX_SIDE), (height as usize).min(MAX_SIDE));
            }
            _ => {}
        }
    }
    size
}

/// Decode to a width, height and RGBA pixels. Pixels not drawn are transparent.
pub fn decode(data: &[u8]) -> Option<(usize, usize, Vec<u8>)> {
    let (mut width, mut height) = (0, 0);
    let declared = run(data, |x, y, bits, count, _| {
        width = width.max(x + count);
        height = height.max(y + 8 - bits.leading_zeros() as usize);
    });
    let (width, height) = (width.max(declared.0), height.max(declared.1));
    if width == 0 || height == 0 || width * height > MAX_PIXELS {
        return None;
    }
    let mut pixels = vec![0; width * height * 4];
    run(data, |x, y, bits, count, color| {
        for row in (0..6).filter(|row| bits >> row & 1 != 0) {
            let from = ((y + row) * width + x) * 4;
            for pixel in pixels[from..from + count * 4].chunks_exact_mut(4) {
                pixel.copy_from_slice(&color);
            }
        }
    });
    Some((width, height, pixels))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_colours_repeats_and_bands() {
        let (width, height, pixels) = decode(b"\"1;1;3;7#5;2;100;0;0#5!2@$#2;1;240;50;100?A-~").unwrap();
        assert_eq!((width, height), (3, 12));
        let at = |x: usize, y: usize| &pixels[(y * width + x) * 4..][..4];
        assert_eq!(at(0, 0), [255, 0, 0, 255]);
        assert_eq!(at(1, 0), [255, 0, 0, 255]);
        assert_eq!(at(1, 1), [0, 255, 0, 255]);
        assert_eq!(at(2, 0), [0, 0, 0, 0]);
        assert_eq!(at(0, 11), [0, 255, 0, 255]);
    }

    #[test]
    fn hues_start_at_blue() {
        assert_eq!(hls(0, 50, 100), [0, 0, 255, 255]);
        assert_eq!(hls(120, 50, 100), [255, 0, 0, 255]);
        assert_eq!(hls(77, 100, 100), [255, 255, 255, 255]);
    }

    #[test]
    fn refuses_empty_and_huge_pictures() {
        assert!(decode(b"").is_none());
        assert!(decode(b"\"1;1;99999999;99999999").is_none());
        assert_eq!(decode(b"!4294967295~").unwrap().0, MAX_SIDE);
    }
}
