//! Pictures: sixel, the iTerm2 protocol (OSC 1337) and the kitty graphics protocol.
//!
//! The parser drops these sequences, so they are taken out of the output before
//! it. Pictures stay encoded here. JS decodes and holds the pixels, and each
//! covered cell points to its placement.

use std::sync::{Arc, Weak};

use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line, Point};
use alacritty_terminal::term::cell::Placement;
use alacritty_terminal::vte::ansi::Timeout;

use crate::{push_bytes, push_event, sixel, Terminal, E_DATA, E_IMAGE, E_IMAGE_FREE};

pub const MAX_SIDE: usize = 10_000;
pub const MAX_PIXELS: usize = 1 << 24;
/// Longest sequence or upload.
const MAX_BYTES: usize = 96 << 20;
/// Decoded size of all pictures. The oldest are dropped beyond it.
const MAX_STORED: usize = 128 << 20;
const MAX_ROWS: usize = 1000;
/// Used until a renderer has set the size, and in the headless terminal.
const DEFAULT_CELL: (u16, u16) = (10, 20);

// Picture formats, mirrored in `src/images.ts`.
const RGBA: u32 = 0;
const RGB: u32 = 1;
/// Added to the two above.
const DEFLATED: u32 = 2;
const PNG: u32 = 4;
const JPEG: u32 = 5;
const GIF: u32 = 6;
const WEBP: u32 = 7;

const ESC: u8 = 0x1b;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Sixel,
    Iterm,
    Kitty,
}

#[derive(Default)]
enum State {
    #[default]
    Text,
    /// `head` holds the start of a sequence that may be a picture.
    Head,
    Body(Kind),
}

struct Stored {
    id: u32,
    image: Weak<u32>,
    bytes: usize,
}

/// A picture that a program can refer to by id or number.
struct Named {
    id: u32,
    number: u32,
    image: Arc<u32>,
    size: (usize, usize),
}

#[derive(Default)]
pub struct Graphics {
    pub enabled: bool,
    state: State,
    head: Vec<u8>,
    body: Vec<u8>,
    overflow: bool,
    serial: u32,
    stored: Vec<Stored>,
    placements: Vec<Weak<Placement>>,
    named: Vec<Named>,
    /// Kitty upload in progress.
    upload: Option<(Keys, Vec<u8>)>,
    /// iTerm2 upload in progress: arguments and Base64 data.
    multipart: Option<(Vec<u8>, Vec<u8>)>,
}

impl Graphics {
    pub fn enable(&mut self, on: bool) {
        if !on && self.enabled {
            // Nothing would end a sequence or an upload under way.
            (self.state, self.upload, self.multipart) = (State::Text, None, None);
            self.head.clear();
            self.body = Vec::new();
        }
        self.enabled = on;
    }
}

/// Decide from its start whether a sequence is a picture. None: more is needed.
fn classify(head: &[u8]) -> Option<Option<Kind>> {
    const ITERM: &[u8] = b"1337;";
    match head {
        [ESC] | [ESC, b'_' | b'P' | b']'] => None,
        [ESC, b'_', b'G', ..] => Some(Some(Kind::Kitty)),
        [ESC, b']', rest @ ..] if rest == ITERM => Some(Some(Kind::Iterm)),
        [ESC, b']', rest @ ..] if ITERM.starts_with(rest) => None,
        [ESC, b'P', .., b'q'] => Some(Some(Kind::Sixel)),
        [ESC, b'P', .., b'0'..=b'9' | b';'] if head.len() < 32 => None,
        _ => Some(None),
    }
}

/// Control data of a kitty command: single letters with a number or a letter.
#[derive(Clone)]
struct Keys([Option<u32>; 128]);

impl Keys {
    fn parse(data: &[u8]) -> Self {
        let mut keys = [None; 128];
        for part in data.split(|b| *b == b',') {
            if let [key @ 0..=127, b'=', value @ ..] = part {
                let number = std::str::from_utf8(value).ok().and_then(|v| v.parse().ok());
                keys[*key as usize] = number.or(value.first().map(|b| *b as u32));
            }
        }
        Self(keys)
    }
    fn has(&self, key: u8) -> bool {
        self.0[key as usize].is_some()
    }
    /// A number, 0 unless given.
    fn get(&self, key: u8) -> u32 {
        self.0[key as usize].unwrap_or(0)
    }
    fn letter(&self, key: u8, default: u8) -> u8 {
        self.0[key as usize].map_or(default, |v| v as u8)
    }
}

/// Decode Base64, skipping line breaks. Padding may also occur in the middle,
/// where separately encoded chunks were joined.
fn base64(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() / 4 * 3 + 3);
    let (mut acc, mut bits) = (0u32, 0);
    for &b in data {
        let value = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => {
                bits = 0;
                continue;
            }
            _ => continue,
        };
        acc = acc << 6 | value as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    out
}

/// Format, width and height from the header of a picture file.
fn probe(d: &[u8]) -> Option<(u32, usize, usize)> {
    let le = |at: usize, n: usize| Some(d.get(at..at + n)?.iter().rev().fold(0, |v, b| v << 8 | *b as usize));
    let be = |at: usize, n: usize| Some(d.get(at..at + n)?.iter().fold(0, |v, b| v << 8 | *b as usize));
    let (format, width, height) = if d.starts_with(b"\x89PNG\r\n\x1a\n") {
        (PNG, be(16, 4)?, be(20, 4)?)
    } else if d.starts_with(b"GIF8") {
        (GIF, le(6, 2)?, le(8, 2)?)
    } else if d.starts_with(b"RIFF") && d.get(8..12)? == b"WEBP" {
        let (width, height) = match d.get(12..16)? {
            b"VP8X" => (le(24, 3)? + 1, le(27, 3)? + 1),
            b"VP8L" => {
                let bits = le(21, 4)?;
                ((bits & 0x3fff) + 1, (bits >> 14 & 0x3fff) + 1)
            }
            _ => (le(26, 2)? & 0x3fff, le(28, 2)? & 0x3fff),
        };
        (WEBP, width, height)
    } else if d.starts_with(b"\xff\xd8") {
        let (mut at, mut sideways) = (2, false);
        loop {
            // Markers may be preceded by any number of fill bytes.
            let marker = match d.get(at..at + 2)? {
                [0xff, 0xff] => {
                    at += 1;
                    continue;
                }
                [0xff, marker] => *marker,
                _ => return None,
            };
            let length = be(at + 2, 2)?;
            match marker {
                0xc0..=0xcf if ![0xc4, 0xc8, 0xcc].contains(&marker) => {
                    let (height, width) = (be(at + 5, 2)?, be(at + 7, 2)?);
                    break if sideways { (JPEG, height, width) } else { (JPEG, width, height) };
                }
                0xe1 => sideways |= d.get(at + 4..at + 2 + length).and_then(orientation).is_some_and(|o| o >= 5),
                _ => {}
            }
            at += 2 + length;
        }
    } else {
        return None;
    };
    fits(width, height).then_some((format, width, height))
}

/// EXIF orientation; browsers apply it, and 5 to 8 swap width and height.
fn orientation(app1: &[u8]) -> Option<u16> {
    let d = app1.strip_prefix(b"Exif\0\0")?;
    let little = d.starts_with(b"II");
    let short = |at: usize| {
        let b: [u8; 2] = d.get(at..at.checked_add(2)?)?.try_into().ok()?;
        Some(if little { u16::from_le_bytes(b) } else { u16::from_be_bytes(b) })
    };
    let (low, high) = if little { (4, 6) } else { (6, 4) };
    let ifd = (short(high)? as usize) << 16 | short(low)? as usize;
    let entries = short(ifd)? as usize;
    (0..entries).map(|i| ifd + 2 + i * 12).find(|at| short(*at) == Some(0x112)).and_then(|at| short(at + 8))
}

fn fits(width: usize, height: usize) -> bool {
    width > 0 && height > 0 && width <= MAX_SIDE && height <= MAX_SIDE && width * height <= MAX_PIXELS
}

/// Where the cursor goes after a picture.
#[derive(PartialEq)]
enum Cursor {
    /// Last row, same column.
    Below,
    /// Last row, right of the picture.
    After,
    Stay,
}

impl Terminal {
    fn feed(&mut self, bytes: &[u8]) {
        self.parser.advance(&mut self.term, bytes);
    }

    /// Like `Processor::advance`, but takes out pictures. Escape always begins a
    /// new sequence, so no other parser state matters. An Escape at the end of
    /// `bytes` is held back until what follows is known.
    pub fn write_graphics(&mut self, mut bytes: &[u8]) {
        while !bytes.is_empty() {
            match self.graphics.state {
                State::Text => {
                    let start = memchr::memchr_iter(ESC, bytes)
                        .find(|at| matches!(bytes.get(at + 1), None | Some(b'P' | b'_' | b']')));
                    let Some(at) = start else {
                        self.feed(bytes);
                        break;
                    };
                    self.feed(&bytes[..at]);
                    self.graphics.head.push(ESC);
                    self.graphics.state = State::Head;
                    bytes = &bytes[at + 1..];
                }
                State::Head => {
                    let (next, rest) = (bytes[0], &bytes[1..]);
                    if next == ESC {
                        // A new sequence, which ends this one.
                        let head = std::mem::replace(&mut self.graphics.head, vec![ESC]);
                        self.feed(&head);
                        bytes = rest;
                        continue;
                    }
                    self.graphics.head.push(next);
                    bytes = rest;
                    let Some(kind) = classify(&self.graphics.head) else { continue };
                    let mut head = std::mem::take(&mut self.graphics.head);
                    match kind {
                        Some(kind) => self.graphics.state = State::Body(kind),
                        None => {
                            self.graphics.state = State::Text;
                            self.feed(&head);
                        }
                    }
                    head.clear();
                    self.graphics.head = head;
                }
                State::Body(kind) => {
                    // CAN and SUB abort; BEL ends an OSC only.
                    let ends = |b: &u8| matches!(b, 0x18 | 0x1a | 0x1b) || *b == 7 && kind == Kind::Iterm;
                    let end = bytes.iter().position(ends);
                    let part = &bytes[..end.unwrap_or(bytes.len())];
                    let g = &mut self.graphics;
                    if g.body.len() + part.len() > MAX_BYTES {
                        g.overflow = true;
                        g.body = Vec::new();
                    }
                    if !g.overflow {
                        g.body.extend_from_slice(part);
                    }
                    let Some(end) = end else { break };
                    let body = std::mem::take(&mut g.body);
                    let complete = !std::mem::take(&mut g.overflow) && matches!(bytes[end], ESC | 7);
                    g.state = State::Text;
                    // Escape is read again, as the start of the terminator.
                    bytes = &bytes[end + (bytes[end] != ESC) as usize..];
                    if complete {
                        self.picture(kind, &body);
                    }
                }
            }
        }
        self.sweep();
    }

    fn picture(&mut self, kind: Kind, body: &[u8]) {
        // Output held back by a synchronized update has to come first. The
        // update then goes on, though its first part may become visible early.
        let synchronized = self.parser.sync_timeout().pending_timeout();
        if synchronized {
            self.parser.stop_sync(&mut self.term);
        }
        // Events queued so far, such as replies, have to go out first.
        self.drain();
        match kind {
            Kind::Sixel => self.sixel(body),
            Kind::Iterm => self.iterm(body),
            Kind::Kitty => self.kitty(body),
        }
        if synchronized {
            self.feed(b"\x1b[?2026h");
        }
    }

    fn cell_size(&self) -> (f32, f32) {
        let (w, h) = if self.cell_px.0 > 0 && self.cell_px.1 > 0 { self.cell_px } else { DEFAULT_CELL };
        (w as f32, h as f32)
    }

    // --- storage ---

    /// Hand a picture to JS. It lives as long as something holds the result.
    fn store(&mut self, format: u32, (width, height): (usize, usize), data: &[u8]) -> Arc<u32> {
        let g = &mut self.graphics;
        g.serial = g.serial.wrapping_add(1).max(1);
        let image = Arc::new(g.serial);
        push_bytes(&mut self.events, E_IMAGE, &[g.serial, width as u32, height as u32, format], data);
        g.stored.push(Stored { id: g.serial, image: Arc::downgrade(&image), bytes: width * height * 4 });
        let mut total: usize = g.stored.iter().map(|s| s.bytes).sum();
        while total > MAX_STORED {
            let oldest = g.stored.remove(0);
            total -= oldest.bytes;
            g.named.retain(|n| *n.image != oldest.id);
            push_bytes(&mut self.events, E_IMAGE_FREE, &[oldest.id], &[]);
        }
        image
    }

    /// Tell JS about pictures that nothing refers to any more.
    fn sweep(&mut self) {
        let g = &mut self.graphics;
        g.placements.retain(|p| p.strong_count() > 0);
        g.stored.retain(|s| {
            let used = s.image.strong_count() > 0;
            if !used {
                push_bytes(&mut self.events, E_IMAGE_FREE, &[s.id], &[]);
            }
            used
        });
    }

    /// Show a picture at the cursor. `source` is in fractions of the picture and
    /// `dest` in cells.
    fn place(&mut self, image: Arc<u32>, id: u32, source: [f32; 4], dest: [f32; 4], cursor: Cursor) {
        // Forgive rounding errors, which would add an empty row or column.
        let cells = |from: f32, size: f32| (from + size - 0.001).ceil().max(1.0) as usize;
        let cols = cells(dest[0], dest[2]);
        let rows = cells(dest[1], dest[3]).min(MAX_ROWS);
        let g = &mut self.graphics;
        g.serial = g.serial.wrapping_add(1).max(1);
        let placement = Arc::new(Placement { serial: g.serial, image, id, source, dest });
        g.placements.push(Arc::downgrade(&placement));
        self.term.place_image(placement, cols, rows, cursor != Cursor::Stay);
        if cursor == Cursor::After {
            let last = self.term.columns() - 1;
            let point = &mut self.term.grid_mut().cursor.point;
            point.column = Column((point.column.0 + cols).min(last));
        }
    }

    fn remove(&mut self, gone: impl Fn(&Placement) -> bool) {
        let live = self.graphics.placements.iter().filter_map(Weak::upgrade);
        let gone: Vec<_> = live.filter(|p| gone(p)).collect();
        if !gone.is_empty() {
            self.term.remove_images(&gone);
        }
    }

    // --- sixel ---

    fn sixel(&mut self, data: &[u8]) {
        let Some((width, height, pixels)) = sixel::decode(data) else { return };
        let (cw, ch) = self.cell_size();
        let image = self.store(RGBA, (width, height), &pixels);
        let dest = [0.0, 0.0, width as f32 / cw, height as f32 / ch];
        self.place(image, 0, [0.0, 0.0, 1.0, 1.0], dest, Cursor::Below);
    }

    // --- iTerm2 ---

    fn iterm(&mut self, body: &[u8]) {
        if let Some(file) = body.strip_prefix(b"File=") {
            if let Some(colon) = memchr::memchr(b':', file) {
                self.iterm_file(&file[..colon], &file[colon + 1..]);
            }
        } else if let Some(args) = body.strip_prefix(b"MultipartFile=") {
            self.graphics.multipart = Some((args.to_vec(), Vec::new()));
        } else if let Some(part) = body.strip_prefix(b"FilePart=") {
            match &mut self.graphics.multipart {
                Some((_, data)) if data.len() + part.len() <= MAX_BYTES => data.extend_from_slice(part),
                upload => *upload = None,
            }
        } else if body.starts_with(b"FileEnd") {
            if let Some((args, data)) = self.graphics.multipart.take() {
                self.iterm_file(&args, &data);
            }
        }
    }

    fn iterm_file(&mut self, args: &[u8], data: &[u8]) {
        let args = String::from_utf8_lossy(args);
        let arg = |name: &str| args.split(';').filter_map(|a| a.split_once('=')).find(|a| a.0 == name).map(|a| a.1);
        // Anything else is a download, which is not supported.
        if arg("inline") != Some("1") {
            return;
        }
        let data = base64(data);
        let Some((format, width, height)) = probe(&data) else { return };
        let (cw, ch) = self.cell_size();
        let total = (self.term.columns() as f32 * cw, self.term.screen_lines() as f32 * ch);
        let length = |name: &str, cell: f32, total: f32| {
            let value = arg(name)?;
            let (number, unit) = value.split_at(value.find(|c: char| !c.is_ascii_digit()).unwrap_or(value.len()));
            let number = number.parse::<u32>().ok().filter(|n| *n > 0)? as f32;
            match unit {
                "" => Some(number * cell),
                "px" => Some(number),
                "%" => Some(number / 100.0 * total),
                _ => None,
            }
        };
        let (w, h) = (width as f32, height as f32);
        let wanted = (length("width", cw, total.0), length("height", ch, total.1));
        let (mut dw, mut dh) = if arg("preserveAspectRatio") == Some("0") {
            (wanted.0.unwrap_or(w), wanted.1.unwrap_or(h))
        } else {
            let scale = match wanted {
                (Some(dw), Some(dh)) => (dw / w).min(dh / h),
                (Some(dw), None) => dw / w,
                (None, Some(dh)) => dh / h,
                (None, None) => 1.0,
            };
            (w * scale, h * scale)
        };
        if dw > total.0 {
            (dw, dh) = (total.0, dh * total.0 / dw);
        }
        let image = self.store(format, (width, height), &data);
        let stay = arg("doNotMoveCursor") == Some("1");
        let cursor = if stay { Cursor::Stay } else { Cursor::After };
        self.place(image, 0, [0.0, 0.0, 1.0, 1.0], [0.0, 0.0, dw / cw, dh / ch], cursor);
    }

    // --- kitty ---

    fn kitty(&mut self, body: &[u8]) {
        let split = memchr::memchr(b';', body).unwrap_or(body.len());
        let keys = Keys::parse(&body[..split]);
        let data = base64(body.get(split + 1..).unwrap_or_default());

        // Further chunks only say whether more follow.
        let upload = self.graphics.upload.take();
        let (keys, data) = match upload {
            Some((first, mut all)) if !keys.has(b'a') && !keys.has(b'f') => {
                all.extend_from_slice(&data);
                if all.len() > MAX_BYTES {
                    return;
                }
                if keys.get(b'm') == 1 {
                    self.graphics.upload = Some((first, all));
                    return;
                }
                (first, all)
            }
            _ if keys.get(b'm') == 1 => {
                self.graphics.upload = Some((keys, data));
                return;
            }
            _ => (keys, data),
        };

        let mut id = keys.get(b'i');
        let result = match keys.letter(b'a', b't') {
            b't' | b'T' | b'q' => self.kitty_transmit(&keys, &mut id, &data),
            b'p' => self.kitty_put(&keys, &mut id),
            b'd' => {
                self.kitty_delete(&keys);
                return;
            }
            _ => Err("ENOTSUP:action is not supported"),
        };
        let quiet = keys.get(b'q');
        let number = keys.get(b'I');
        if (id == 0 && number == 0) || quiet >= 2 || (quiet == 1 && result.is_ok()) {
            return;
        }
        let mut reply = format!("\x1b_Gi={id}");
        for (name, value) in [(",I=", number), (",p=", keys.get(b'p'))] {
            if value > 0 {
                reply += name;
                reply += &value.to_string();
            }
        }
        reply += ";";
        reply += result.err().unwrap_or("OK");
        reply += "\x1b\\";
        push_event(&mut self.events, E_DATA, &reply);
    }

    fn kitty_transmit(&mut self, keys: &Keys, id: &mut u32, data: &[u8]) -> Result<(), &'static str> {
        if keys.letter(b't', b'd') != b'd' {
            return Err("ENOTSUP:only direct transmission is supported");
        }
        if keys.get(b'U') != 0 {
            return Err("ENOTSUP:Unicode placeholders are not supported");
        }
        let deflated = keys.letter(b'o', 0) == b'z';
        let (format, size) = match if keys.has(b'f') { keys.get(b'f') } else { 32 } {
            100 if deflated => return Err("ENOTSUP:compressed PNG is not supported"),
            100 => {
                let (format, width, height) = probe(data).ok_or("EBADPNG:bad or too large picture")?;
                (format, (width, height))
            }
            bits @ (24 | 32) => {
                let (width, height) = (keys.get(b's') as usize, keys.get(b'v') as usize);
                if !fits(width, height) {
                    return Err("EINVAL:bad picture size");
                }
                if !deflated && data.len() < width * height * bits as usize / 8 {
                    return Err("ENODATA:not enough picture data");
                }
                let format = if bits == 24 { RGB } else { RGBA };
                (format + if deflated { DEFLATED } else { 0 }, (width, height))
            }
            _ => return Err("EINVAL:unknown format"),
        };
        let action = keys.letter(b'a', b't');
        if action == b'q' {
            return Ok(());
        }
        let number = keys.get(b'I');
        if *id > 0 {
            // The new picture replaces the old one and its placements.
            let old: Vec<_> = self.graphics.named.iter().filter(|n| n.id == *id).map(|n| *n.image).collect();
            self.remove(|p| old.contains(&p.image));
            self.graphics.named.retain(|n| n.id != *id);
        } else if number > 0 {
            *id = (1 << 31..).find(|id| self.graphics.named.iter().all(|n| n.id != *id)).unwrap_or(1);
        }
        let image = self.store(format, size, data);
        if *id > 0 {
            self.graphics.named.push(Named { id: *id, number, image: image.clone(), size });
        }
        if action == b'T' {
            self.kitty_place(keys, image, size);
        }
        Ok(())
    }

    fn kitty_put(&mut self, keys: &Keys, id: &mut u32) -> Result<(), &'static str> {
        let number = keys.get(b'I');
        // The newest picture with that number.
        let found = self.graphics.named.iter().rev().find(|n| if *id > 0 { n.id == *id } else { number > 0 && n.number == number });
        let Named { id: found, image, size, .. } = found.ok_or("ENOENT:no such picture")?;
        *id = *found;
        let (image, size) = (image.clone(), *size);
        self.kitty_place(keys, image, size);
        Ok(())
    }

    fn kitty_place(&mut self, keys: &Keys, image: Arc<u32>, size: (usize, usize)) {
        let (cw, ch) = self.cell_size();
        let (w, h) = (size.0 as f32, size.1 as f32);
        let part = |from: u8, length: u8, all: f32| {
            let from = (keys.get(from) as f32).min(all - 1.0);
            let length = Some(keys.get(length) as f32).filter(|l| *l > 0.0).unwrap_or(all);
            (from, length.min(all - from))
        };
        let ((sx, sw), (sy, sh)) = (part(b'x', b'w', w), part(b'y', b'h', h));
        let left = (keys.get(b'X') as f32).min(cw - 1.0) / cw;
        let top = (keys.get(b'Y') as f32).min(ch - 1.0) / ch;
        let cells = |key: u8, offset: f32| Some(keys.get(key) as f32 - offset).filter(|n| *n > 0.0);
        let (dw, dh) = match (cells(b'c', left), cells(b'r', top)) {
            (Some(c), Some(r)) => (c, r),
            (Some(c), None) => (c, c * cw * sh / sw / ch),
            (None, Some(r)) => (r * ch * sw / sh / cw, r),
            (None, None) => (sw / cw, sh / ch),
        };
        let id = keys.get(b'p');
        if id > 0 {
            self.remove(|p| p.id == id && p.image == image);
        }
        let cursor = if keys.get(b'C') == 1 { Cursor::Stay } else { Cursor::After };
        self.place(image, id, [sx / w, sy / h, sw / w, sh / h], [left, top, dw, dh], cursor);
    }

    fn kitty_delete(&mut self, keys: &Keys) {
        let what = keys.letter(b'd', b'a');
        let (x, y) = (keys.get(b'x') as usize, keys.get(b'y') as usize);
        let cursor = self.term.grid().cursor.point;
        let named = |matches: &dyn Fn(&Named) -> bool| -> Vec<u32> {
            self.graphics.named.iter().filter(|n| matches(n)).map(|n| *n.image).collect()
        };
        // Images are deleted by name, and others by what is on the screen.
        let images = match what.to_ascii_lowercase() {
            b'i' => Some(named(&|n| n.id == keys.get(b'i'))),
            b'n' => Some(named(&|n| n.number > 0 && n.number == keys.get(b'I')).pop().into_iter().collect()),
            b'r' => Some(named(&|n| (keys.get(b'x')..=keys.get(b'y')).contains(&n.id))),
            _ => None,
        };
        let shown = |matches: &dyn Fn(Point) -> bool| -> Vec<u32> {
            let mut serials = Vec::new();
            for line in (0..self.term.screen_lines() as i32).map(Line) {
                for column in (0..self.term.columns()).map(Column) {
                    let tile = self.term.grid()[line][column].image();
                    if let Some(t) = tile.filter(|_| matches(Point::new(line, column))) {
                        if !serials.contains(&t.placement.serial) {
                            serials.push(t.placement.serial);
                        }
                    }
                }
            }
            serials
        };
        let (column, line) = (x.wrapping_sub(1), y.wrapping_sub(1));
        let serials = match what.to_ascii_lowercase() {
            _ if images.is_some() || self.graphics.placements.is_empty() => Vec::new(),
            b'a' => shown(&|_| true),
            b'c' => shown(&|p| p == cursor),
            b'p' | b'q' => shown(&|p| p.column.0 == column && p.line.0 as usize == line),
            b'x' => shown(&|p| p.column.0 == column),
            b'y' => shown(&|p| p.line.0 as usize == line),
            _ => Vec::new(),
        };
        let id = keys.get(b'p');
        let mut touched = images.clone().unwrap_or_default();
        for p in self.graphics.placements.iter().filter_map(Weak::upgrade) {
            if serials.contains(&p.serial) {
                touched.push(*p.image);
            }
        }
        match &images {
            Some(images) => self.remove(|p| images.contains(&p.image) && (id == 0 || p.id == id)),
            None => self.remove(|p| serials.contains(&p.serial)),
        }
        // Capital letters also free pictures that are not shown elsewhere.
        if what.is_ascii_uppercase() {
            let g = &mut self.graphics;
            let in_use = |image: u32| g.placements.iter().filter_map(Weak::upgrade).any(|p| *p.image == image);
            g.named.retain(|n| !touched.contains(&n.image) || in_use(*n.image));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::CELL_WORDS;

    fn term(cols: usize, rows: usize) -> Terminal {
        let mut t = Terminal::new(cols, rows, 100);
        t.graphics.enable(true);
        t
    }
    /// Which cells show a picture, one string for each row on the screen.
    fn map(t: &mut Terminal) -> Vec<String> {
        t.render();
        let row = |r: &[u32]| r.chunks(CELL_WORDS).map(|c| if c[3] & crate::F_IMAGE != 0 { '#' } else { '.' }).collect();
        t.frame.chunks(t.term.columns() * CELL_WORDS).map(row).collect()
    }
    fn events(t: &mut Terminal) -> String {
        String::from_utf8_lossy(&std::mem::take(&mut t.events)).into_owned()
    }
    fn cursor(t: &Terminal) -> (usize, i32) {
        let p = t.term.grid().cursor.point;
        (p.column.0, p.line.0)
    }
    /// 20×40 pixels, which is 2×2 cells.
    const SIXEL: &[u8] = b"\x1bP0;1;0q\"1;1;20;40#0~\x1b\\";
    const KITTY: &str = "\x1b_Ga=T,s=1,v=1,c=2,r=2";

    #[test]
    fn sixel_moves_with_text_and_is_freed_with_its_cells() {
        let mut t = term(6, 3);
        t.write(b"\n\n ab\x1b[2D");
        t.write(SIXEL);
        assert_eq!(map(&mut t), ["......", ".##...", ".##..."]);
        assert_eq!(cursor(&t), (1, 2));
        t.write(b"x\n");
        assert_eq!(map(&mut t), [".##...", "..#...", "......"]);
        assert_eq!(t.graphics.stored.len(), 1);
        t.write(b"\x1b[2J\x1b[3J");
        t.write(b"\n\n\n\n");
        assert_eq!(map(&mut t).concat().replace('.', ""), "");
    }

    #[test]
    fn any_split_gives_the_same_result() {
        let mut data = b"a\x1b]0;t\x07".to_vec();
        data.extend_from_slice(SIXEL);
        data.extend_from_slice(b"\x1b[1mb\x1bP$q\"p\x1b\\c\x1b]133;A\x1b\\d");
        let mut whole = term(10, 4);
        whole.write(&data);
        let mut split = term(10, 4);
        data.chunks(1).for_each(|b| split.write(b));
        assert_eq!(map(&mut whole), map(&mut split));
        assert_eq!(whole.row_text(1, true).unwrap(), " bcd");
        assert_eq!(split.row_text(1, true).unwrap(), " bcd");
        assert!(events(&mut whole) == events(&mut split), "events differ");
    }

    #[test]
    fn aborted_and_disabled_sequences_leave_no_trace() {
        let mut t = term(10, 2);
        t.write(b"\x1bPq~~~\x18ok\x1b_Ga=T\x1ano");
        assert_eq!(t.row_text(0, true).unwrap(), "okno");
        let mut t = term(10, 2);
        t.graphics.enable(false);
        t.write(SIXEL);
        t.write(b"ok\x1b[c");
        assert_eq!((map(&mut t).concat().contains('#'), t.row_text(0, true).unwrap()), (false, "ok".into()));
        assert!(events(&mut t).contains("\x1b[?6c"));
    }

    #[test]
    fn placement_waits_for_text_held_by_a_synchronized_update() {
        let mut t = term(6, 3);
        t.write(b"\x1b[?2026h\x1b[2;3H");
        t.write(SIXEL);
        t.write(b"\x1b[1;1Hx");
        assert_eq!(t.row_text(0, true).unwrap(), "", "the update goes on");
        t.write(b"\x1b[?2026l");
        assert_eq!(map(&mut t), ["......", "..##..", "..##.."]);
        assert_eq!(t.row_text(0, true).unwrap(), "x");
    }

    #[test]
    fn narrowing_cuts_pictures_instead_of_wrapping_them() {
        let mut t = term(6, 3);
        t.write(b"   ");
        t.write(SIXEL);
        t.term.resize(crate::Size { cols: 4, rows: 3 });
        assert_eq!(map(&mut t), ["...#", "...#", "...."]);
    }

    #[test]
    fn kitty_replies_places_and_deletes() {
        let mut t = term(8, 3);
        t.write(b"\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\\x1b[c");
        let reply = events(&mut t);
        assert!(reply.find("\x1b_Gi=31;OK\x1b\\").unwrap() < reply.find("\x1b[?62;4;22c").unwrap());

        t.write(format!("{KITTY},i=7,p=1,m=1;AAA\x1b\\\x1b_Gm=0;AAA==\x1b\\").as_bytes());
        assert!(events(&mut t).contains("\x1b_Gi=7,p=1;OK\x1b\\"));
        assert_eq!(map(&mut t), ["##......", "##......", "........"]);
        assert_eq!(cursor(&t), (2, 1));
        t.write(b"\x1b[1;5H\x1b_Ga=p,i=7,p=1,c=1,r=1,C=1\x1b\\");
        assert_eq!(map(&mut t), ["....#...", "........", "........"]);
        assert_eq!(cursor(&t), (4, 0));
        t.write(b"\x1b_Ga=d,d=i,i=7,q=2\x1b\\");
        assert_eq!(map(&mut t).concat(), ".".repeat(24));
        assert_eq!(t.graphics.stored.len(), 1, "the picture can be shown again");
        t.write(b"\x1b_Ga=p,i=7\x1b\\\x1b_Ga=d,d=A\x1b\\");
        assert_eq!((t.graphics.stored.len(), t.graphics.placements.len()), (0, 0));
        events(&mut t);
        t.write(b"\x1b_Ga=p,i=7\x1b\\\x1b_Gi=1,t=f,a=q;L3RtcA==\x1b\\\x1b_Gi=1,q=2,a=p\x1b\\");
        let reply = events(&mut t);
        assert!(reply.contains("i=7;ENOENT") && reply.contains("i=1;ENOTSUP"));
        assert_eq!(reply.matches("\x1b_G").count(), 2);
    }

    #[test]
    fn old_pictures_are_dropped_at_the_limit() {
        let mut t = term(8, 3);
        for i in 1..=5 {
            // Compressed data is only checked by JS.
            t.write(format!("\x1b_Gi={i},s=4096,v=4096,o=z,q=2;AAAA\x1b\\").as_bytes());
        }
        let ids: Vec<_> = t.graphics.named.iter().map(|n| n.id).collect();
        assert_eq!((ids, t.graphics.stored.len()), (vec![4, 5], 2));
    }

    #[test]
    fn iterm_sizes() {
        let mut gif = b"GIF89a".to_vec();
        gif.extend_from_slice(&[40, 0, 20, 0]);
        let data = "R0lGODlhKAAUAA==";
        assert_eq!(base64(data.as_bytes()), gif);
        let show = |args: &str| {
            let mut t = term(8, 4);
            t.write(format!("\x1b]1337;File=inline=1;{args}:{data}\x07").as_bytes());
            let all = map(&mut t);
            (all.iter().map(|r| r.matches('#').count()).max().unwrap(), all.iter().filter(|r| r.contains('#')).count())
        };
        assert_eq!(show(""), (4, 1));
        assert_eq!(show("width=8"), (8, 2));
        assert_eq!(show("width=100;height=40px"), (8, 2));
        assert_eq!(show("width=2;height=3;preserveAspectRatio=0"), (2, 3));
        assert_eq!(show("width=50%"), (4, 1));
        assert_eq!(show("inline=0"), (4, 1));
        let mut t = term(8, 4);
        t.write(format!("\x1b]1337;MultipartFile=inline=1\x07\x1b]1337;FilePart={data}\x07\x1b]1337;FileEnd\x07").as_bytes());
        assert_eq!(map(&mut t)[0], "####....");
    }

    #[test]
    fn reads_sizes_from_file_headers() {
        let mut jpeg = b"\xff\xd8\xff\xe1\x00\x22Exif\0\0MM\0\x2a\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0".to_vec();
        jpeg.extend_from_slice(b"\xff\xc0\x00\x11\x08\0\x10\0\x20");
        assert_eq!(probe(&jpeg), Some((JPEG, 16, 32)), "turned by its orientation");
        for end in 0..jpeg.len() {
            assert_eq!(probe(&jpeg[..end]), None);
        }
        assert_eq!(probe(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\0\x03\0\0\0\x04"), Some((PNG, 3, 4)));
        assert_eq!(probe(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\x7f\0\0\x03\x7f\0\0\x04"), None);
    }
}
