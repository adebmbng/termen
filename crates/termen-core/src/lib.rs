//! Terminal state machine exposed to JavaScript through a plain C ABI.
//!
//! JS writes PTY bytes into linear memory, calls [`tm_write`], then reads back
//! a flat frame of resolved cells and a queue of events. One wasm instance is
//! used per terminal, so a trap or a leak never affects another terminal.

mod graphics;
mod sixel;

use std::cell::RefCell;
use std::rc::Rc;
use std::time::Duration;

use alacritty_terminal::event::{Event, EventListener, WindowSize};
use alacritty_terminal::grid::{Dimensions, Scroll};
use alacritty_terminal::index::{Column, Line, Point, Side};
use alacritty_terminal::selection::{Selection, SelectionType};
use alacritty_terminal::term::cell::{Cell, Flags};
use alacritty_terminal::term::{viewport_to_point, Config, Osc52, Term, TermMode};
use alacritty_terminal::vte::ansi::{
    Color, CursorShape, CursorStyle, NamedColor, Processor, Rgb, Timeout,
};

/// `u32` words per cell in the frame: code point, foreground, background, flags.
pub const CELL_WORDS: usize = 4;

// Frame flag bits, mirrored in `src/core.ts`.
const F_BOLD: u32 = 1;
const F_ITALIC: u32 = 1 << 1;
const F_UNDERLINE: u32 = 1 << 2;
const F_STRIKE: u32 = 1 << 3;
const F_WIDE: u32 = 1 << 4;
const F_SPACER: u32 = 1 << 5;
const F_SELECTED: u32 = 1 << 6;
const F_LINK: u32 = 1 << 7;
const F_CLUSTER: u32 = 1 << 8;
const F_DEFAULT_BG: u32 = 1 << 9;
const F_UNDERCURL: u32 = 1 << 10;
const F_DOUBLE_UNDERLINE: u32 = 1 << 11;
const F_DOTTED: u32 = 1 << 12;
const F_DASHED: u32 = 1 << 13;
/// The cell shows part of a picture: its first word is the serial number of the
/// placement and its second word the column and, in the high half, the row in it.
const F_IMAGE: u32 = 1 << 14;
/// The top bits hold a hash of combining characters, so that changing only
/// those still marks the row as dirty.
const CLUSTER_HASH_SHIFT: u32 = 16;

// Event types, mirrored in `src/core.ts`.
const E_DATA: u8 = 1;
const E_TITLE: u8 = 2;
const E_BELL: u8 = 3;
const E_CLIPBOARD: u8 = 4;
/// Four `u32`: id, width, height and format, followed by the data.
const E_IMAGE: u8 = 5;
/// The id of a picture that is no longer needed.
const E_IMAGE_FREE: u8 = 6;

const FG: usize = NamedColor::Foreground as usize;
const BG: usize = NamedColor::Background as usize;
const PALETTE_LEN: usize = 269;

#[derive(Clone, Default)]
struct Queue(Rc<RefCell<Vec<Event>>>);

impl EventListener for Queue {
    fn send_event(&self, event: Event) {
        self.0.borrow_mut().push(event);
    }
}

/// wasm has no clock, so JS owns the deadline of synchronized updates.
#[derive(Default)]
struct JsTimeout(bool);

impl Timeout for JsTimeout {
    fn set_timeout(&mut self, _: Duration) {
        self.0 = true;
    }
    fn clear_timeout(&mut self) {
        self.0 = false;
    }
    fn pending_timeout(&self) -> bool {
        self.0
    }
}

struct Size {
    cols: usize,
    rows: usize,
}

impl Dimensions for Size {
    fn total_lines(&self) -> usize {
        self.rows
    }
    fn screen_lines(&self) -> usize {
        self.rows
    }
    fn columns(&self) -> usize {
        self.cols
    }
}

pub struct Terminal {
    term: Term<Queue>,
    parser: Processor<JsTimeout>,
    queue: Queue,
    config: Config,
    palette: [u32; PALETTE_LEN],
    bold_is_bright: bool,
    cell_px: (u16, u16),
    input: Vec<u8>,
    events: Vec<u8>,
    text: Vec<u8>,
    /// Numbers returned next to, or instead of, `text`.
    units: Vec<u32>,
    frame: Vec<u32>,
    dirty: Vec<u8>,
    info: [u32; 8],
    graphics: graphics::Graphics,
    /// Picture id, then source and destination as `f32`.
    placement: [u32; 9],
}

fn rgb(c: Rgb) -> u32 {
    (c.r as u32) << 16 | (c.g as u32) << 8 | c.b as u32
}

fn default_palette() -> [u32; PALETTE_LEN] {
    let mut p = [0u32; PALETTE_LEN];
    let level = |v: usize| if v == 0 { 0 } else { (v * 40 + 55) as u32 };
    for i in 0..216 {
        p[16 + i] = level(i / 36) << 16 | level(i / 6 % 6) << 8 | level(i % 6);
    }
    for i in 0..24 {
        p[232 + i] = (i as u32 * 10 + 8) * 0x010101;
    }
    p[FG] = 0xffffff;
    p[NamedColor::Cursor as usize] = 0xffffff;
    p
}

/// Blend foreground halfway into the background, as xterm.js does for SGR 2.
fn dim(fg: u32, bg: u32) -> u32 {
    ((fg & 0xfefefe) >> 1) + ((bg & 0xfefefe) >> 1)
}

fn push_event(out: &mut Vec<u8>, kind: u8, payload: &str) {
    push_bytes(out, kind, &[], payload.as_bytes());
}

fn push_bytes(out: &mut Vec<u8>, kind: u8, head: &[u32], payload: &[u8]) {
    out.push(kind);
    out.extend_from_slice(&((head.len() * 4 + payload.len()) as u32).to_le_bytes());
    out.extend(head.iter().flat_map(|n| n.to_le_bytes()));
    out.extend_from_slice(payload);
}

impl Terminal {
    pub fn new(cols: usize, rows: usize, scrollback: usize) -> Self {
        let config = Config {
            scrolling_history: scrollback,
            osc52: Osc52::OnlyCopy,
            ..Config::default()
        };
        let queue = Queue::default();
        let size = Size { cols: cols.max(2), rows: rows.max(1) };
        Self {
            term: Term::new(config.clone(), &size, queue.clone()),
            parser: Processor::new(),
            queue,
            config,
            palette: default_palette(),
            bold_is_bright: true,
            cell_px: (0, 0),
            input: Vec::new(),
            events: Vec::new(),
            text: Vec::new(),
            units: Vec::new(),
            frame: Vec::new(),
            dirty: Vec::new(),
            info: [0; 8],
            graphics: Default::default(),
            placement: [0; 9],
        }
    }

    pub fn write(&mut self, bytes: &[u8]) {
        if self.graphics.enabled {
            self.write_graphics(bytes);
        } else {
            self.parser.advance(&mut self.term, bytes);
        }
        self.drain();
    }

    fn color(&self, index: usize) -> u32 {
        self.term.colors()[index].map(rgb).unwrap_or(self.palette[index])
    }

    /// Serialize queued events in order. Replies to queries must keep their
    /// order: programs send a DA1 last and stop listening once it is answered.
    fn drain(&mut self) {
        let queued = std::mem::take(&mut *self.queue.0.borrow_mut());
        for event in queued {
            match event {
                // Primary device attributes; 4 stands for sixel.
                Event::PtyWrite(s) if self.graphics.enabled && s == "\x1b[?6c" => {
                    push_event(&mut self.events, E_DATA, "\x1b[?62;4;22c");
                }
                Event::PtyWrite(s) => push_event(&mut self.events, E_DATA, &s),
                Event::Title(s) => push_event(&mut self.events, E_TITLE, &s),
                Event::ResetTitle => push_event(&mut self.events, E_TITLE, ""),
                Event::Bell => push_event(&mut self.events, E_BELL, ""),
                Event::ClipboardStore(_, s) => push_event(&mut self.events, E_CLIPBOARD, &s),
                Event::ColorRequest(i, format) if i < PALETTE_LEN => {
                    let c = self.color(i);
                    let c = Rgb { r: (c >> 16) as u8, g: (c >> 8) as u8, b: c as u8 };
                    push_event(&mut self.events, E_DATA, &format(c));
                }
                Event::TextAreaSizeRequest(format) if self.cell_px.0 > 0 => {
                    let size = WindowSize {
                        num_lines: self.term.screen_lines() as u16,
                        num_cols: self.term.columns() as u16,
                        cell_width: self.cell_px.0,
                        cell_height: self.cell_px.1,
                    };
                    push_event(&mut self.events, E_DATA, &format(size));
                }
                _ => {}
            }
        }
    }

    fn resolve(&self, color: Color, bold: bool) -> u32 {
        let index = match color {
            Color::Spec(c) => return rgb(c),
            Color::Indexed(i) => i as usize,
            Color::Named(n) => n as usize,
        };
        self.color(if bold && self.bold_is_bright && index < 8 { index + 8 } else { index })
    }

    fn encode(&self, cell: &Cell, selected: bool) -> [u32; CELL_WORDS] {
        let f = cell.flags;
        let bold = f.contains(Flags::BOLD);
        let mut fg = self.resolve(cell.fg, bold);
        let mut bg = self.resolve(cell.bg, false);
        let mut default_bg = cell.bg == Color::Named(NamedColor::Background);
        if f.contains(Flags::INVERSE) {
            std::mem::swap(&mut fg, &mut bg);
            default_bg = false;
        }
        if f.contains(Flags::DIM) {
            fg = dim(fg, bg);
        }
        if f.contains(Flags::HIDDEN) {
            fg = bg;
        }
        if let Some(tile) = cell.image() {
            let flags = [(selected, F_SELECTED), (default_bg, F_DEFAULT_BG)];
            let flags = flags.iter().filter(|(on, _)| *on).fold(F_IMAGE, |all, (_, bit)| all | bit);
            return [tile.placement.serial, tile.x as u32 | (tile.y as u32) << 16, bg, flags];
        }
        let mut out = 0;
        let mut set = |on: bool, bit: u32| {
            if on {
                out |= bit
            }
        };
        set(bold, F_BOLD);
        set(f.contains(Flags::ITALIC), F_ITALIC);
        set(f.contains(Flags::UNDERLINE), F_UNDERLINE);
        set(f.contains(Flags::DOUBLE_UNDERLINE), F_DOUBLE_UNDERLINE);
        set(f.contains(Flags::UNDERCURL), F_UNDERCURL);
        set(f.contains(Flags::DOTTED_UNDERLINE), F_DOTTED);
        set(f.contains(Flags::DASHED_UNDERLINE), F_DASHED);
        set(f.contains(Flags::STRIKEOUT), F_STRIKE);
        set(f.contains(Flags::WIDE_CHAR), F_WIDE);
        set(f.intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER), F_SPACER);
        set(selected, F_SELECTED);
        set(cell.hyperlink().is_some(), F_LINK);
        set(default_bg, F_DEFAULT_BG);
        if let Some(extra) = cell.zerowidth().filter(|z| !z.is_empty()) {
            let hash = extra.iter().fold(7u32, |h, c| h.wrapping_mul(31).wrapping_add(*c as u32));
            out |= F_CLUSTER | hash << CLUSTER_HASH_SHIFT;
        }
        let c = if cell.c == '\t' { ' ' } else { cell.c };
        [c as u32, fg, bg, out]
    }

    /// Rebuild the visible frame and flag the rows that differ from the last
    /// one. Diffing covers scrolling, selection and palette changes alike.
    /// Returns the number of dirty rows.
    pub fn render(&mut self) -> u32 {
        let (cols, rows) = (self.term.columns(), self.term.screen_lines());
        let offset = self.term.grid().display_offset();
        let selection = self.term.selection.as_ref().and_then(|s| s.to_range(&self.term));
        let stride = cols * CELL_WORDS;
        let mut frame = std::mem::take(&mut self.frame);
        let mut dirty = std::mem::take(&mut self.dirty);
        let full = frame.len() != stride * rows || dirty.len() != rows;
        if full {
            frame.clear();
            frame.resize(stride * rows, 0);
            dirty.clear();
            dirty.resize(rows, 1);
        }
        let mut count = 0;
        for y in 0..rows {
            let line = Line(y as i32 - offset as i32);
            let row = &self.term.grid()[line];
            let mut changed = full;
            let cells = frame[y * stride..(y + 1) * stride].chunks_exact_mut(CELL_WORDS);
            for (x, slot) in cells.enumerate() {
                let point = Point::new(line, Column(x));
                let selected = selection.is_some_and(|s| s.contains(point));
                let next = self.encode(&row[Column(x)], selected);
                if *slot != next {
                    slot.copy_from_slice(&next);
                    changed = true;
                }
            }
            dirty[y] = changed as u8;
            count += changed as u32;
        }
        self.frame = frame;
        self.dirty = dirty;
        count
    }

    fn update_info(&mut self) {
        let grid = self.term.grid();
        let style = self.term.cursor_style();
        let shape = match style.shape {
            CursorShape::Underline => 1,
            CursorShape::Beam => 2,
            _ => 0,
        };
        self.info = [
            grid.cursor.point.column.0 as u32,
            grid.cursor.point.line.0 as u32,
            grid.display_offset() as u32,
            grid.history_size() as u32,
            self.term.mode().bits(),
            shape | (style.blinking as u32) << 8,
            self.color(NamedColor::Cursor as usize),
            self.color(BG),
        ];
    }

    /// Clamp a buffer line (0 is the oldest scrollback line) to a grid line.
    fn line(&self, index: usize) -> Option<Line> {
        let grid = self.term.grid();
        (index < grid.total_lines()).then(|| Line(index as i32 - grid.history_size() as i32))
    }

    pub fn row_text(&self, index: usize, trim: bool) -> Option<String> {
        let row = &self.term.grid()[self.line(index)?];
        let mut text = String::new();
        for x in 0..self.term.columns() {
            let cell = &row[Column(x)];
            if cell.flags.intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER) {
                continue;
            }
            text.push(if cell.c == '\t' { ' ' } else { cell.c });
            text.extend(cell.zerowidth().into_iter().flatten());
        }
        if trim {
            text.truncate(text.trim_end_matches(' ').len());
        }
        Some(text)
    }

    fn wraps(&self, index: usize) -> bool {
        let last = Column(self.term.columns() - 1);
        self.line(index).is_some_and(|l| self.term.grid()[l][last].flags.contains(Flags::WRAPLINE))
    }

    /// Text of up to `count` rows for searching. Wrapped rows run together and
    /// other rows end in a newline. `units` gets the UTF-16 length of each row.
    fn scan(&mut self, start: usize, count: usize) -> String {
        let mut text = String::new();
        self.units.clear();
        for index in start..start.saturating_add(count) {
            let wraps = self.wraps(index);
            let Some(mut row) = self.row_text(index, !wraps) else { break };
            if !wraps {
                row.push('\n');
            }
            self.units.push(row.encode_utf16().count() as u32);
            text.push_str(&row);
        }
        text
    }

    /// First and last column (in the high half) behind each UTF-16 unit of a row.
    fn row_columns(&mut self, index: usize) {
        self.units.clear();
        let Some(line) = self.line(index) else { return };
        let row = &self.term.grid()[line];
        for x in 0..self.term.columns() {
            let cell = &row[Column(x)];
            if cell.flags.intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER) {
                continue;
            }
            let last = x + cell.flags.contains(Flags::WIDE_CHAR) as usize;
            let chars = std::iter::once(cell.c).chain(cell.zerowidth().into_iter().flatten().copied());
            let units = chars.map(char::len_utf16).sum();
            self.units.extend(std::iter::repeat_n((x | last << 16) as u32, units));
        }
    }

    fn view_point(&self, x: usize, y: usize) -> Point {
        let y = y.min(self.term.screen_lines() - 1);
        let x = x.min(self.term.columns() - 1);
        viewport_to_point(self.term.grid().display_offset(), Point::new(y, Column(x)))
    }

    /// Drop the scrollback and everything above the cursor line.
    fn clear(&mut self) {
        let rows = self.term.screen_lines() as i32;
        let grid = self.term.grid_mut();
        let line = grid.cursor.point.line;
        if line.0 > 0 {
            grid.scroll_up(&(Line(0)..Line(rows)), line.0 as usize);
            grid.cursor.point.line = Line(0);
        }
        grid.clear_history();
        self.term.selection = None;
    }

    fn set_text(&mut self, text: Option<String>) -> u32 {
        match text {
            Some(t) => {
                self.text = t.into_bytes();
                self.text.len() as u32
            }
            None => u32::MAX,
        }
    }
}

// --- C ABI -----------------------------------------------------------------
//
// SAFETY (all functions below): `t` comes from `tm_new` and is not used after
// `tm_free`. wasm is single threaded and JS never re-enters during a call.

macro_rules! export {
    ($(fn $name:ident($t:ident $(, $arg:ident: $ty:ty)*) $(-> $ret:ty)? $body:block)*) => {$(
        /// # Safety
        /// `t` must be a live pointer returned by `tm_new`.
        #[no_mangle]
        pub unsafe extern "C" fn $name(t: *mut Terminal $(, $arg: $ty)*) $(-> $ret)? {
            let $t = &mut *t;
            $body
        }
    )*};
}

#[no_mangle]
pub extern "C" fn tm_new(cols: u32, rows: u32, scrollback: u32) -> *mut Terminal {
    Box::into_raw(Box::new(Terminal::new(cols as usize, rows as usize, scrollback as usize)))
}

export! {
    fn tm_input(t, len: u32) -> *mut u8 {
        t.input.resize(len as usize, 0);
        t.input.as_mut_ptr()
    }
    fn tm_write(t, len: u32) {
        let input = std::mem::take(&mut t.input);
        t.write(&input[..(len as usize).min(input.len())]);
        t.input = input;
    }
    fn tm_sync_pending(t) -> u32 { t.parser.sync_timeout().pending_timeout() as u32 }
    fn tm_sync_flush(t) {
        t.parser.stop_sync(&mut t.term);
        t.drain();
    }
    fn tm_events(t) -> *const u8 { t.events.as_ptr() }
    fn tm_events_len(t) -> u32 { t.events.len() as u32 }
    fn tm_events_clear(t) {
        // Do not hold on to the space of a large picture.
        if t.events.capacity() > 1 << 20 { t.events = Vec::new() } else { t.events.clear() }
    }
    fn tm_resize(t, cols: u32, rows: u32) {
        t.term.resize(Size { cols: cols.max(2) as usize, rows: rows.max(1) as usize });
    }
    fn tm_render(t) -> u32 { t.render() }
    fn tm_frame(t) -> *const u32 { t.frame.as_ptr() }
    fn tm_dirty(t) -> *const u8 { t.dirty.as_ptr() }
    fn tm_info(t) -> *const u32 {
        t.update_info();
        t.info.as_ptr()
    }
    fn tm_text(t) -> *const u8 { t.text.as_ptr() }
    fn tm_row_text(t, index: u32, trim: u32) -> u32 {
        let text = t.row_text(index as usize, trim != 0);
        t.set_text(text)
    }
    fn tm_row_wraps(t, index: u32) -> u32 {
        t.wraps(index as usize) as u32
    }
    fn tm_units(t) -> *const u32 { t.units.as_ptr() }
    fn tm_units_len(t) -> u32 { t.units.len() as u32 }
    fn tm_scan(t, start: u32, count: u32) -> u32 {
        let text = t.scan(start as usize, count as usize);
        t.set_text(Some(text))
    }
    fn tm_row_columns(t, index: u32) { t.row_columns(index as usize) }
    fn tm_cell_text(t, x: u32, y: u32) -> u32 {
        let cell = &t.term.grid()[t.view_point(x as usize, y as usize)];
        let text = std::iter::once(cell.c).chain(cell.zerowidth().into_iter().flatten().copied());
        let text = text.collect();
        t.set_text(Some(text))
    }
    fn tm_cell_link(t, x: u32, y: u32) -> u32 {
        let link = t.term.grid()[t.view_point(x as usize, y as usize)].hyperlink();
        t.set_text(link.map(|l| l.uri().to_owned()))
    }
    fn tm_placement(t, x: u32, y: u32) -> *const u32 {
        let point = t.view_point(x as usize, y as usize);
        t.placement = [0; 9];
        if let Some(tile) = t.term.grid()[point].image() {
            let p = &tile.placement;
            t.placement[0] = *p.image;
            for (slot, value) in t.placement[1..].iter_mut().zip(p.source.iter().chain(&p.dest)) {
                *slot = value.to_bits();
            }
        }
        t.placement.as_ptr()
    }
    fn tm_scroll(t, lines: i32) { t.term.scroll_display(Scroll::Delta(lines)) }
    fn tm_scroll_bottom(t) { t.term.scroll_display(Scroll::Bottom) }
    fn tm_clear(t) { t.clear() }
    // `kind`: 0 characters, 1 word, 2 line, 3 block.
    fn tm_select_start(t, x: u32, y: u32, right: u32, kind: u32) {
        let ty = match kind {
            1 => SelectionType::Semantic,
            2 => SelectionType::Lines,
            3 => SelectionType::Block,
            _ => SelectionType::Simple,
        };
        let side = if right != 0 { Side::Right } else { Side::Left };
        t.term.selection = Some(Selection::new(ty, t.view_point(x as usize, y as usize), side));
    }
    fn tm_select_update(t, x: u32, y: u32, right: u32) {
        let point = t.view_point(x as usize, y as usize);
        let side = if right != 0 { Side::Right } else { Side::Left };
        if let Some(s) = t.term.selection.as_mut() { s.update(point, side) }
    }
    fn tm_select_all(t) {
        let top = Point::new(t.term.topmost_line(), Column(0));
        let end = Point::new(t.term.bottommost_line(), t.term.last_column());
        let mut s = Selection::new(SelectionType::Simple, top, Side::Left);
        s.update(end, Side::Right);
        t.term.selection = Some(s);
    }
    // Select between two cells given by buffer line and column, both included.
    fn tm_select_range(t, from: u32, from_x: u32, to: u32, to_x: u32) {
        if let (Some(a), Some(b)) = (t.line(from as usize), t.line(to as usize)) {
            let last = t.term.columns() - 1;
            let start = Point::new(a, Column((from_x as usize).min(last)));
            let end = Point::new(b, Column((to_x as usize).min(last)));
            let mut s = Selection::new(SelectionType::Simple, start, Side::Left);
            s.update(end, Side::Right);
            t.term.selection = Some(s);
        }
    }
    // Put the buffer line and column where the selection starts in `units`.
    fn tm_selection_start(t) {
        t.units.clear();
        if let Some(r) = t.term.selection.as_ref().and_then(|s| s.to_range(&t.term)) {
            let line = r.start.line.0 + t.term.grid().history_size() as i32;
            t.units.extend([line as u32, r.start.column.0 as u32]);
        }
    }
    fn tm_select_clear(t) { t.term.selection = None }
    fn tm_selection_text(t) -> u32 {
        let text = t.term.selection_to_string();
        t.set_text(text)
    }
    fn tm_set_color(t, index: u32, color: u32) {
        if let Some(slot) = t.palette.get_mut(index as usize) { *slot = color }
    }
    fn tm_set_cell_px(t, width: u32, height: u32) { t.cell_px = (width as u16, height as u16) }
    fn tm_set_options(t, scrollback: u32, shape: u32, blink: u32, bold_is_bright: u32, kitty: u32, images: u32) {
        t.graphics.enable(images != 0);
        t.config.kitty_keyboard = kitty != 0;
        t.bold_is_bright = bold_is_bright != 0;
        t.config.scrolling_history = scrollback as usize;
        t.config.default_cursor_style = CursorStyle {
            shape: match shape {
                1 => CursorShape::Underline,
                2 => CursorShape::Beam,
                _ => CursorShape::Block,
            },
            blinking: blink != 0,
        };
        t.term.set_options(t.config.clone());
        t.queue.0.borrow_mut().clear();
    }
}

/// Mode bits JS needs, exported so the two sides cannot drift apart.
#[no_mangle]
pub extern "C" fn tm_mode_bit(which: u32) -> u32 {
    match which {
        0 => TermMode::SHOW_CURSOR,
        1 => TermMode::APP_CURSOR,
        2 => TermMode::APP_KEYPAD,
        3 => TermMode::MOUSE_REPORT_CLICK,
        4 => TermMode::MOUSE_DRAG,
        5 => TermMode::MOUSE_MOTION,
        6 => TermMode::SGR_MOUSE,
        7 => TermMode::BRACKETED_PASTE,
        8 => TermMode::FOCUS_IN_OUT,
        9 => TermMode::ALT_SCREEN,
        10 => TermMode::ALTERNATE_SCROLL,
        11 => TermMode::INSERT,
        12 => TermMode::ORIGIN,
        13 => TermMode::LINE_WRAP,
        14 => TermMode::DISAMBIGUATE_ESC_CODES,
        15 => TermMode::REPORT_EVENT_TYPES,
        16 => TermMode::REPORT_ALTERNATE_KEYS,
        17 => TermMode::REPORT_ALL_KEYS_AS_ESC,
        18 => TermMode::REPORT_ASSOCIATED_TEXT,
        _ => TermMode::empty(),
    }
    .bits()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn term(cols: usize, rows: usize) -> Terminal {
        Terminal::new(cols, rows, 100)
    }

    #[test]
    fn frame_carries_text_and_resolved_colors() {
        let mut t = term(10, 2);
        t.write(b"\x1b[38;2;1;2;3mA\x1b[0;7mB");
        assert_eq!(t.render(), 2);
        assert_eq!(&t.frame[..2], &['A' as u32, 0x010203]);
        assert_eq!(&t.frame[4..7], &['B' as u32, 0x000000, 0xffffff]);
    }

    #[test]
    fn only_changed_rows_are_dirty() {
        let mut t = term(10, 4);
        t.render();
        assert_eq!(t.render(), 0);
        t.write(b"\x1b[3;1Hx");
        assert_eq!(t.render(), 1);
        assert_eq!(t.dirty, [0, 0, 1, 0]);
    }

    #[test]
    fn combining_marks_alone_mark_the_row_dirty() {
        let mut t = term(10, 1);
        t.write(b"e");
        t.render();
        t.write("\u{301}".as_bytes());
        assert_eq!(t.render(), 1);
        assert_eq!(t.row_text(0, true).unwrap(), "e\u{301}");
    }

    #[test]
    fn replies_keep_query_order() {
        let mut t = term(10, 2);
        t.write(b"\x1b]11;?\x07\x1b[c");
        let events = String::from_utf8_lossy(&t.events).into_owned();
        assert!(events.find("]11;rgb:").unwrap() < events.find("[?").unwrap());
    }

    #[test]
    fn narrowing_reflows_and_widening_restores() {
        let mut t = term(10, 3);
        t.write(b"abcdefghij");
        t.term.resize(Size { cols: 5, rows: 3 });
        assert_eq!(t.row_text(0, true).unwrap(), "abcde");
        t.term.resize(Size { cols: 10, rows: 3 });
        assert_eq!(t.row_text(0, true).unwrap(), "abcdefghij");
    }

    #[test]
    fn scan_joins_wrapped_rows_and_maps_columns() {
        let mut t = term(4, 3);
        t.write("ab你cd\r\ne\u{301}😀".as_bytes());
        assert_eq!(t.scan(0, 10), "ab你cd\ne\u{301}😀\n");
        assert_eq!(t.units, [3, 3, 5]);
        t.row_columns(0);
        assert_eq!(t.units, [0, 1 | 1 << 16, 2 | 3 << 16]);
        t.row_columns(2);
        assert_eq!(t.units, [0, 0, 1 | 2 << 16, 1 | 2 << 16, 3 | 3 << 16]);
    }

    #[test]
    fn keyboard_modes_survive_overflow_and_report_what_was_set() {
        let mut t = term(10, 2);
        t.config.kitty_keyboard = true;
        t.term.set_options(t.config.clone());
        t.write(&b"\x1b[>1u".repeat(5000));
        t.write(b"\x1b[<9999u\x1b[=1u\x1b[=2;2u\x1b[?u\x1b[>5u\x1b[?u\x1b[<u\x1b[?u");
        let events = String::from_utf8_lossy(&t.events).into_owned();
        let replies: Vec<_> = events.split("\x1b[?").skip(1).map(|r| &r[..1]).collect();
        assert_eq!(replies, ["3", "5", "3"]);
    }

    #[test]
    fn clear_keeps_the_cursor_line() {
        let mut t = term(10, 3);
        t.write(b"1\r\n2\r\n3\r\n4\r\nprompt");
        t.clear();
        assert_eq!(t.row_text(0, true).unwrap(), "prompt");
        assert_eq!(t.term.grid().history_size(), 0);
    }
}
