//! The web app's design tokens (`apps/web/src/styles/tokens.css`) as egui
//! visuals, so the desktop app looks like the chat: the same neutral greys,
//! the iris brand color, and the same status colors, light and dark. Also
//! the system's UI font and the few widgets egui lacks (switch, segmented
//! control, line icons), all drawn with the painter: no images, no extra
//! renderer, so the app stays as small in memory as before.

use std::sync::Arc;

use eframe::egui::{
    self, Color32, CornerRadius, FontFamily, FontId, Margin, Pos2, Rect, RichText, Sense, Shadow,
    Stroke, Theme, Vec2, Visuals, epaint,
};
use epaint::text::{Blob, FontData, FontDefinitions, VariationCoords};
use fsguard::Guard;

/// One theme's semantic colors, named like the web tokens.
#[derive(Clone, Copy)]
pub struct Tokens {
    /// Page background.
    pub background: Color32,
    /// Text.
    pub foreground: Color32,
    /// Cards and panels.
    pub card: Color32,
    /// Quiet surfaces (code, inputs).
    pub muted: Color32,
    /// Secondary text.
    pub muted_foreground: Color32,
    /// Hover.
    pub accent: Color32,
    /// Lines.
    pub border: Color32,
    /// Brand color of buttons and selection.
    pub primary: Color32,
    /// Text on the brand color.
    pub primary_foreground: Color32,
    /// Something failed or is dangerous.
    pub destructive: Color32,
    /// Done, connected.
    pub success: Color32,
    /// Waits for the user. In the light theme darker than the web's amber
    /// (`--warning`), because the app writes text in it.
    pub warning: Color32,
    /// The navigation's background (`--sidebar`).
    pub sidebar: Color32,
    /// Lines of inputs, and a switch that is off (`--input`).
    pub input: Color32,
}

/// Converts `#rrggbb` written as a number.
const fn hex(value: u32) -> Color32 {
    Color32::from_rgb((value >> 16) as u8, (value >> 8) as u8, value as u8)
}

/// Light theme (`:root` in tokens.css).
pub const LIGHT: Tokens = Tokens {
    background: hex(0xfafafb),
    foreground: hex(0x0b0c10),
    card: hex(0xffffff),
    muted: hex(0xf3f4f7),
    muted_foreground: hex(0x565860),
    accent: hex(0xecedf0),
    border: hex(0xe2e3e7),
    primary: hex(0x5453e1),
    primary_foreground: hex(0xffffff),
    destructive: hex(0xcd1526),
    success: hex(0x008246),
    warning: hex(0xb57a00),
    sidebar: hex(0xf3f4f7),
    input: hex(0xcfd1d6),
};

/// Dark theme (`.dark` in tokens.css).
pub const DARK: Tokens = Tokens {
    background: hex(0x0b0c10),
    foreground: hex(0xfafafb),
    card: hex(0x16171c),
    muted: hex(0x1c1e23),
    muted_foreground: hex(0x9fa1a9),
    accent: hex(0x22242a),
    border: hex(0x26272e),
    primary: hex(0x8893fa),
    primary_foreground: hex(0x101230),
    destructive: hex(0xf3625d),
    success: hex(0x43c07a),
    warning: hex(0xf7b83d),
    sidebar: hex(0x08090d),
    input: hex(0x31323a),
};

/// The tokens of the theme `ui` shows.
pub fn tokens(ctx: &egui::Context) -> Tokens {
    if ctx.global_style().visuals.dark_mode {
        DARK
    } else {
        LIGHT
    }
}

/// Corner radius of cards (`--radius`, 0.75 rem).
pub const RADIUS: u8 = 12;
/// Corner radius of buttons and inputs.
pub const CONTROL_RADIUS: u8 = 8;

/// Name of the semibold font family (titles, buttons that matter).
const SEMIBOLD: &str = "semibold";

/// The semibold family; falls back to the regular font where the system
/// has no semibold one.
pub fn semibold() -> FontFamily {
    FontFamily::Name(SEMIBOLD.into())
}

/// A title of a card or row.
pub fn title(text: impl Into<String>) -> RichText {
    RichText::new(text.into()).family(semibold()).size(15.0)
}

/// A UI font of the system: one file, with the weights to use for body and
/// titles (a variable font serves both from the same bytes), or a second
/// file for the titles.
struct SystemFont {
    regular: &'static str,
    semibold: Option<&'static str>,
    /// Weights on the `wght` axis of a variable font, else `None`.
    weights: Option<(f32, f32)>,
}

/// Candidates by system, first found wins. Windows 11 ships Segoe UI
/// Variable, Windows 10 only the static Segoe UI.
#[cfg(windows)]
const FONTS: &[SystemFont] = &[
    SystemFont {
        regular: r"C:\Windows\Fonts\SegUIVar.ttf",
        semibold: None,
        weights: Some((400.0, 600.0)),
    },
    SystemFont {
        regular: r"C:\Windows\Fonts\segoeui.ttf",
        semibold: Some(r"C:\Windows\Fonts\seguisb.ttf"),
        weights: None,
    },
];
#[cfg(target_os = "macos")]
const FONTS: &[SystemFont] = &[SystemFont {
    regular: "/System/Library/Fonts/SFNS.ttf",
    semibold: None,
    weights: Some((400.0, 600.0)),
}];
#[cfg(all(unix, not(target_os = "macos")))]
const FONTS: &[SystemFont] = &[
    SystemFont {
        regular: "/usr/share/fonts/inter/InterVariable.ttf",
        semibold: None,
        weights: Some((400.0, 600.0)),
    },
    SystemFont {
        regular: "/usr/share/fonts/noto/NotoSans-Regular.ttf",
        semibold: Some("/usr/share/fonts/noto/NotoSans-SemiBold.ttf"),
        weights: None,
    },
    SystemFont {
        regular: "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
        semibold: Some("/usr/share/fonts/truetype/noto/NotoSans-SemiBold.ttf"),
        weights: None,
    },
    SystemFont {
        regular: "/usr/share/fonts/cantarell/Cantarell-VF.otf",
        semibold: None,
        weights: Some((400.0, 600.0)),
    },
];

/// The monospace font of the system, if it is worth more than the built-in
/// one (Cascadia Mono like the web app, SF Mono).
#[cfg(windows)]
const MONO: Option<&str> = Some(r"C:\Windows\Fonts\CascadiaMono.ttf");
#[cfg(target_os = "macos")]
const MONO: Option<&str> = Some("/System/Library/Fonts/SFNSMono.ttf");
#[cfg(all(unix, not(target_os = "macos")))]
const MONO: Option<&str> = None;

/// Every font file the theme may load, for the roots of the app's guard.
pub fn font_paths() -> impl Iterator<Item = &'static str> {
    FONTS
        .iter()
        .flat_map(|font| std::iter::once(font.regular).chain(font.semibold))
        .chain(MONO)
}

/// A font file through the guard; a link or a missing file leaves the
/// built-in font in place.
fn read_font(guard: &Guard, path: &str) -> Option<Blob> {
    let bytes = guard.read(path).ok()?;
    Some(Arc::new(bytes))
}

fn weighted(blob: Blob, weight: Option<f32>) -> Arc<FontData> {
    let mut data = FontData::from_blob(blob, 0);
    if let Some(weight) = weight {
        data.tweak.coords = VariationCoords::new([(b"wght", weight)]);
    }
    Arc::new(data)
}

/// The built-in fonts behind the system's: they keep the symbols and emoji
/// the system font may lack.
fn fonts(guard: &Guard) -> FontDefinitions {
    let mut fonts = FontDefinitions::default();
    let fallback = fonts
        .families
        .get(&FontFamily::Proportional)
        .cloned()
        .unwrap_or_default();
    let mut titles = fallback.clone();
    for font in FONTS {
        let Some(blob) = read_font(guard, font.regular) else {
            continue;
        };
        let (regular_weight, semibold_weight) = font.weights.unzip();
        fonts
            .font_data
            .insert("system".into(), weighted(blob.clone(), regular_weight));
        let bold = match font.semibold {
            Some(path) => read_font(guard, path).map(|bold| weighted(bold, None)),
            None => semibold_weight.map(|weight| weighted(blob, Some(weight))),
        };
        if let Some(bold) = bold {
            fonts.font_data.insert("system-semibold".into(), bold);
            titles.insert(0, "system-semibold".into());
        } else {
            titles.insert(0, "system".into());
        }
        if let Some(family) = fonts.families.get_mut(&FontFamily::Proportional) {
            family.insert(0, "system".into());
        }
        break;
    }
    fonts.families.insert(semibold(), titles);
    if let Some(blob) = MONO.and_then(|path| read_font(guard, path)) {
        fonts
            .font_data
            .insert("system-mono".into(), weighted(blob, Some(400.0)));
        if let Some(family) = fonts.families.get_mut(&FontFamily::Monospace) {
            family.insert(0, "system-mono".into());
        }
    }
    fonts
}

fn visuals(theme: Theme, t: Tokens) -> Visuals {
    let mut v = match theme {
        Theme::Dark => Visuals::dark(),
        Theme::Light => Visuals::light(),
    };
    v.override_text_color = Some(t.foreground);
    v.weak_text_color = Some(t.muted_foreground);
    v.panel_fill = t.background;
    v.window_fill = t.card;
    v.window_stroke = Stroke::new(1.0, t.border);
    v.window_corner_radius = CornerRadius::same(RADIUS);
    v.menu_corner_radius = CornerRadius::same(CONTROL_RADIUS);
    v.window_shadow = Shadow {
        offset: [0, 8],
        blur: 28,
        spread: 0,
        color: Color32::from_black_alpha(if theme == Theme::Dark { 140 } else { 36 }),
    };
    v.popup_shadow = Shadow {
        offset: [0, 4],
        blur: 16,
        spread: 0,
        color: Color32::from_black_alpha(if theme == Theme::Dark { 110 } else { 25 }),
    };
    v.faint_bg_color = t.muted;
    v.extreme_bg_color = t.muted;
    v.code_bg_color = t.muted;
    v.hyperlink_color = t.primary;
    v.warn_fg_color = t.warning;
    v.error_fg_color = t.destructive;
    v.selection.bg_fill = t.primary.gamma_multiply(0.35);
    v.selection.stroke = Stroke::new(1.0, t.primary);
    let radius = CornerRadius::same(CONTROL_RADIUS);
    let w = &mut v.widgets;
    w.noninteractive.bg_fill = t.card;
    w.noninteractive.weak_bg_fill = t.card;
    w.noninteractive.bg_stroke = Stroke::new(1.0, t.border);
    w.noninteractive.fg_stroke = Stroke::new(1.0, t.foreground);
    w.noninteractive.corner_radius = radius;
    // Secondary buttons: the card's color with a line, like the web app's
    // `outline` button; hover darkens.
    for (state, fill) in [
        (&mut w.inactive, t.card),
        (&mut w.hovered, t.accent),
        (&mut w.active, t.accent),
        (&mut w.open, t.accent),
    ] {
        state.bg_fill = fill;
        state.weak_bg_fill = fill;
        state.bg_stroke = Stroke::new(1.0, t.border);
        state.fg_stroke = Stroke::new(1.0, t.foreground);
        state.corner_radius = radius;
        state.expansion = 0.0;
    }
    w.hovered.bg_stroke = Stroke::new(1.0, t.muted_foreground.gamma_multiply(0.45));
    w.active.bg_stroke = Stroke::new(1.0, t.primary);
    v
}

/// Sets fonts (read through `guard`) and both themes; egui follows the
/// system's choice.
pub fn apply(ctx: &egui::Context, guard: &Guard) {
    ctx.set_fonts(fonts(guard));
    for (theme, tokens) in [(Theme::Light, LIGHT), (Theme::Dark, DARK)] {
        ctx.set_visuals_of(theme, visuals(theme, tokens));
        ctx.style_mut_of(theme, |style| {
            style.spacing.item_spacing = egui::vec2(8.0, 8.0);
            style.spacing.button_padding = egui::vec2(14.0, 7.0);
            style.spacing.interact_size.y = 32.0;
            style.spacing.window_margin = Margin::same(20);
            style.spacing.menu_margin = Margin::same(6);
            for (text_style, size, family) in [
                (egui::TextStyle::Body, 14.0, FontFamily::Proportional),
                (egui::TextStyle::Button, 14.0, FontFamily::Proportional),
                (egui::TextStyle::Small, 12.0, FontFamily::Proportional),
                (egui::TextStyle::Monospace, 13.0, FontFamily::Monospace),
                (egui::TextStyle::Heading, 24.0, semibold()),
            ] {
                style
                    .text_styles
                    .insert(text_style, FontId::new(size, family));
            }
        });
    }
}

/// A card: the web app's `Card`, with a soft shadow in the light theme.
pub fn card(ctx: &egui::Context) -> egui::Frame {
    let t = tokens(ctx);
    let dark = ctx.global_style().visuals.dark_mode;
    egui::Frame::new()
        .fill(t.card)
        .stroke(Stroke::new(1.0, t.border))
        .corner_radius(CornerRadius::same(RADIUS))
        .inner_margin(Margin::same(18))
        .shadow(if dark {
            Shadow::NONE
        } else {
            Shadow {
                offset: [0, 1],
                blur: 4,
                spread: 0,
                color: Color32::from_black_alpha(14),
            }
        })
}

/// A quiet surface inside a card, for commands and paths.
pub fn well(ctx: &egui::Context) -> egui::Frame {
    egui::Frame::new()
        .fill(tokens(ctx).muted)
        .corner_radius(CornerRadius::same(CONTROL_RADIUS))
        .inner_margin(Margin::symmetric(12, 10))
}

/// A primary button: brand color, light text.
pub fn primary_button(ctx: &egui::Context, text: &str) -> egui::Button<'static> {
    let t = tokens(ctx);
    egui::Button::new(
        RichText::new(text.to_owned())
            .color(t.primary_foreground)
            .family(semibold()),
    )
    .fill(t.primary)
    .stroke(Stroke::NONE)
}

/// A button for something that removes or ends: red text, no fill.
pub fn danger_button(ctx: &egui::Context, text: &str) -> egui::Button<'static> {
    let t = tokens(ctx);
    egui::Button::new(RichText::new(text.to_owned()).color(t.destructive))
        .fill(Color32::TRANSPARENT)
        .stroke(Stroke::new(1.0, t.destructive.gamma_multiply(0.35)))
}

/// A small colored label, like the web app's `Badge`.
pub fn badge(ui: &mut egui::Ui, text: &str, color: Color32) {
    egui::Frame::new()
        .fill(color.gamma_multiply(0.14))
        .corner_radius(CornerRadius::same(255))
        .inner_margin(Margin::symmetric(9, 3))
        .show(ui, |ui| {
            ui.label(RichText::new(text).small().color(color));
        });
}

/// A thin line between rows of a card.
pub fn divider(ui: &mut egui::Ui) {
    let t = tokens(ui.ctx());
    let (rect, _) = ui.allocate_exact_size(egui::vec2(ui.available_width(), 1.0), Sense::hover());
    ui.painter()
        .hline(rect.x_range(), rect.center().y, Stroke::new(1.0, t.border));
}

/// A settings row: label (and a hint below it) on the left, a switch on
/// the right; a click anywhere on the row flips it. For screen readers and
/// tests it is a switch with the label's name.
pub fn switch_row(
    ui: &mut egui::Ui,
    enabled: bool,
    on: &mut bool,
    label: &str,
    hint: Option<&str>,
) -> egui::Response {
    let t = tokens(ui.ctx());
    let width = ui.available_width();
    let text_width = (width - 64.0).max(120.0);
    let painter = ui.painter().clone();
    let label_galley = painter.layout(
        label.to_owned(),
        FontId::proportional(14.0),
        t.foreground,
        text_width,
    );
    let hint_galley = hint.map(|hint| {
        painter.layout(
            hint.to_owned(),
            FontId::proportional(12.0),
            t.muted_foreground,
            text_width,
        )
    });
    let text_height =
        label_galley.size().y + hint_galley.as_ref().map_or(0.0, |g| g.size().y + 3.0);
    let height = text_height.max(22.0) + 14.0;
    let sense = if enabled {
        Sense::click()
    } else {
        Sense::hover()
    };
    let (rect, mut response) = ui.allocate_exact_size(egui::vec2(width, height), sense);
    if response.clicked() {
        *on = !*on;
        response.mark_changed();
    }
    let state = *on;
    response.widget_info(|| egui::WidgetInfo::selected(egui::Role::Switch, enabled, state, label));
    if ui.is_rect_visible(rect) {
        let fade = if enabled { 1.0 } else { 0.5 };
        let top = rect.top() + (height - text_height) / 2.0;
        painter.galley(
            Pos2::new(rect.left(), top),
            label_galley.clone(),
            t.foreground.gamma_multiply(fade),
        );
        if let Some(hint) = hint_galley {
            painter.galley(
                Pos2::new(rect.left(), top + label_galley.size().y + 3.0),
                hint,
                t.muted_foreground,
            );
        }
        let how_on = ui.ctx().animate_bool_responsive(response.id, state);
        let track = Rect::from_center_size(
            Pos2::new(rect.right() - 20.0, rect.center().y),
            egui::vec2(38.0, 22.0),
        );
        let fill = lerp_color(t.input, t.primary, how_on).gamma_multiply(fade);
        painter.rect_filled(track, CornerRadius::same(255), fill);
        let x = egui::lerp(track.left() + 11.0..=track.right() - 11.0, how_on);
        let knob = if response.hovered() { 9.0 } else { 8.5 };
        painter.circle_filled(
            Pos2::new(x, track.center().y + 0.5),
            knob,
            Color32::from_black_alpha(30),
        );
        painter.circle_filled(Pos2::new(x, track.center().y), knob, Color32::WHITE);
    }
    if enabled {
        response.on_hover_cursor(egui::CursorIcon::PointingHand)
    } else {
        response
    }
}

fn lerp_color(a: Color32, b: Color32, t: f32) -> Color32 {
    let mix = |x: u8, y: u8| (f32::from(x) + (f32::from(y) - f32::from(x)) * t).round() as u8;
    Color32::from_rgb(mix(a.r(), b.r()), mix(a.g(), b.g()), mix(a.b(), b.b()))
}

/// A segmented control: options side by side in a quiet track, the chosen
/// one raised. Each option is a button with its label, for screen readers
/// and tests. Returns whether the choice changed.
pub fn segmented<T: PartialEq + Copy>(
    ui: &mut egui::Ui,
    current: &mut T,
    options: &[(T, &str)],
) -> bool {
    let t = tokens(ui.ctx());
    let dark = ui.visuals().dark_mode;
    let mut changed = false;
    egui::Frame::new()
        .fill(t.muted)
        .stroke(Stroke::new(1.0, t.border))
        .corner_radius(CornerRadius::same(CONTROL_RADIUS + 2))
        .inner_margin(Margin::same(3))
        .show(ui, |ui| {
            ui.spacing_mut().item_spacing.x = 2.0;
            ui.horizontal(|ui| {
                for (value, label) in options {
                    let chosen = *current == *value;
                    let text = if chosen {
                        RichText::new(*label).family(semibold()).color(t.foreground)
                    } else {
                        RichText::new(*label).color(t.muted_foreground)
                    };
                    let button = egui::Button::new(text)
                        .fill(if chosen {
                            if dark { t.accent } else { t.card }
                        } else {
                            Color32::TRANSPARENT
                        })
                        .stroke(if chosen && !dark {
                            Stroke::new(1.0, t.border)
                        } else {
                            Stroke::NONE
                        })
                        .corner_radius(CornerRadius::same(CONTROL_RADIUS))
                        .min_size(egui::vec2(0.0, 28.0));
                    if ui.add(button).clicked() && !chosen {
                        *current = *value;
                        changed = true;
                    }
                }
            });
        });
    changed
}

/// The line icons of the app, drawn on a 16 × 16 grid.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Icon {
    /// A shield with a check: approvals.
    Shield,
    /// A folder: projects.
    Folder,
    /// A screen: this computer.
    Monitor,
    /// Lines of a list: the log.
    List,
    /// A prompt: a command.
    Terminal,
    /// A sheet: a file.
    File,
    /// Two branches: a merge.
    Merge,
    /// A box: a program file, the sandbox.
    Package,
    /// A check in a circle: all done.
    CheckCircle,
    /// Two stacked units: the server.
    Server,
    /// A pulse: the background service.
    Pulse,
    /// Sliders: setup.
    Sliders,
}

/// Paints `icon` into `rect` (square) in `color`.
pub fn paint_icon(painter: &egui::Painter, rect: Rect, icon: Icon, color: Color32) {
    let scale = rect.width() / 16.0;
    let p = |x: f32, y: f32| rect.min + Vec2::new(x, y) * scale;
    let stroke = Stroke::new((1.5 * scale).max(1.2), color);
    let line = |points: &[(f32, f32)]| {
        painter.add(egui::Shape::line(
            points.iter().map(|&(x, y)| p(x, y)).collect(),
            stroke,
        ));
    };
    let closed = |points: &[(f32, f32)]| {
        painter.add(egui::Shape::closed_line(
            points.iter().map(|&(x, y)| p(x, y)).collect(),
            stroke,
        ));
    };
    let round_rect = |x0: f32, y0: f32, x1: f32, y1: f32| {
        painter.rect_stroke(
            Rect::from_min_max(p(x0, y0), p(x1, y1)),
            CornerRadius::same((2.0 * scale) as u8),
            stroke,
            egui::StrokeKind::Middle,
        );
    };
    match icon {
        Icon::Shield => {
            closed(&[
                (8.0, 1.5),
                (13.5, 3.5),
                (13.5, 8.0),
                (12.3, 11.0),
                (8.0, 14.5),
                (3.7, 11.0),
                (2.5, 8.0),
                (2.5, 3.5),
            ]);
            line(&[(5.5, 8.0), (7.3, 9.8), (10.5, 6.3)]);
        }
        Icon::Folder => closed(&[
            (1.5, 3.0),
            (6.0, 3.0),
            (7.5, 4.75),
            (14.5, 4.75),
            (14.5, 13.0),
            (1.5, 13.0),
        ]),
        Icon::Monitor => {
            round_rect(1.5, 2.5, 14.5, 10.5);
            line(&[(8.0, 10.5), (8.0, 13.5)]);
            line(&[(5.0, 13.5), (11.0, 13.5)]);
        }
        Icon::List => {
            for y in [4.0, 8.0, 12.0] {
                line(&[(5.5, y), (14.5, y)]);
                painter.circle_filled(p(2.25, y), 1.0 * scale, color);
            }
        }
        Icon::Terminal => {
            round_rect(1.5, 2.5, 14.5, 13.5);
            line(&[(4.5, 6.0), (6.5, 8.0), (4.5, 10.0)]);
            line(&[(8.0, 10.0), (11.5, 10.0)]);
        }
        Icon::File => {
            closed(&[
                (3.5, 1.5),
                (9.5, 1.5),
                (12.5, 4.5),
                (12.5, 14.5),
                (3.5, 14.5),
            ]);
            line(&[(9.5, 1.5), (9.5, 4.5), (12.5, 4.5)]);
        }
        Icon::Merge => {
            for (x, y) in [(4.5, 3.0), (4.5, 13.0), (11.5, 6.5)] {
                painter.circle_stroke(p(x, y), 1.7 * scale, stroke);
            }
            line(&[(4.5, 4.7), (4.5, 11.3)]);
            line(&[(11.5, 8.2), (11.5, 9.0), (9.5, 10.8), (6.0, 11.8)]);
        }
        Icon::Package => {
            closed(&[
                (8.0, 1.5),
                (14.0, 4.5),
                (14.0, 11.5),
                (8.0, 14.5),
                (2.0, 11.5),
                (2.0, 4.5),
            ]);
            line(&[(2.0, 4.5), (8.0, 7.5), (14.0, 4.5)]);
            line(&[(8.0, 7.5), (8.0, 14.5)]);
        }
        Icon::CheckCircle => {
            painter.circle_stroke(p(8.0, 8.0), 6.5 * scale, stroke);
            line(&[(5.2, 8.2), (7.1, 10.1), (10.9, 6.2)]);
        }
        Icon::Server => {
            round_rect(2.0, 2.0, 14.0, 7.0);
            round_rect(2.0, 9.0, 14.0, 14.0);
            painter.circle_filled(p(4.75, 4.5), 0.9 * scale, color);
            painter.circle_filled(p(4.75, 11.5), 0.9 * scale, color);
        }
        Icon::Pulse => line(&[
            (1.5, 8.5),
            (4.5, 8.5),
            (6.5, 3.5),
            (9.5, 12.5),
            (11.5, 8.5),
            (14.5, 8.5),
        ]),
        Icon::Sliders => {
            line(&[(2.0, 5.0), (14.0, 5.0)]);
            line(&[(2.0, 11.0), (14.0, 11.0)]);
            for (x, y) in [(10.5, 5.0), (5.5, 11.0)] {
                painter.circle_filled(p(x, y), 2.2 * scale, color);
            }
        }
    }
}

/// An icon on a tinted rounded square, the leading mark of a card.
pub fn icon_tile(ui: &mut egui::Ui, icon: Icon, color: Color32) {
    let (rect, _) = ui.allocate_exact_size(egui::vec2(32.0, 32.0), Sense::hover());
    ui.painter().rect_filled(
        rect,
        CornerRadius::same(CONTROL_RADIUS),
        color.gamma_multiply(0.14),
    );
    paint_icon(
        ui.painter(),
        Rect::from_center_size(rect.center(), egui::vec2(16.0, 16.0)),
        icon,
        color,
    );
}

/// A meter like the web app's `ProgressBar`, `share` from 0 to 1.
pub fn meter(ui: &mut egui::Ui, share: f32, color: Color32, width: f32) {
    let t = tokens(ui.ctx());
    let (rect, _) = ui.allocate_exact_size(egui::vec2(width, 6.0), Sense::hover());
    ui.painter()
        .rect_filled(rect, CornerRadius::same(255), t.muted);
    let mut filled = rect;
    filled.set_width(rect.width() * share.clamp(0.0, 1.0));
    ui.painter()
        .rect_filled(filled, CornerRadius::same(255), color);
}
