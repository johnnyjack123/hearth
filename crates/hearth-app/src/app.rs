//! The window: navigation on the left, a page in the middle, the running
//! actions at the bottom.

use std::collections::HashSet;
use std::time::Duration;

use eframe::egui::{self, RichText};
use fsguard::Guard;
use hearth_core::config::ConfigDir;
use hearth_core::lang::tr;

use crate::jobs::{Jobs, Outcome};
use crate::model::{self, Refresher, Snapshot};
use crate::{files, mark, pages, theme};

/// The pages of the window.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Page {
    /// What waits for the user (the start page).
    #[default]
    Approvals,
    /// Projects and their mode.
    Projects,
    /// Server, background service, VM.
    Computer,
    /// Logs and records.
    Log,
}

impl Page {
    const ALL: [Page; 4] = [Page::Approvals, Page::Projects, Page::Computer, Page::Log];

    /// Name for `--page`.
    pub fn name(self) -> &'static str {
        match self {
            Page::Approvals => "approvals",
            Page::Projects => "projects",
            Page::Computer => "computer",
            Page::Log => "log",
        }
    }

    /// The page with this `--page` name.
    pub fn from_name(name: &str) -> Option<Page> {
        Page::ALL.into_iter().find(|page| page.name() == name)
    }

    fn label(self) -> &'static str {
        match self {
            Page::Approvals => tr("Freigaben", "Approvals"),
            Page::Projects => tr("Projekte", "Projects"),
            Page::Computer => tr("Rechner", "Computer"),
            Page::Log => tr("Protokoll", "Log"),
        }
    }

    fn icon(self) -> theme::Icon {
        match self {
            Page::Approvals => theme::Icon::Shield,
            Page::Projects => theme::Icon::Folder,
            Page::Computer => theme::Icon::Monitor,
            Page::Log => theme::Icon::List,
        }
    }

    /// One line under the page's title.
    fn about(self) -> &'static str {
        match self {
            Page::Approvals => tr(
                "Was Agents von dir brauchen: Befehle und Zugriffe im Direktmodus, angehaltene Übernahmen, Programmdateien.",
                "What agents need from you: commands and access in the direct mode, held takeovers, program files.",
            ),
            Page::Projects => tr(
                "Jedes Projekt ist ein Ordner auf diesem Rechner. Web-Chats sehen nur Projekte, die du hier freigibst.",
                "Every project is a folder on this computer. Web chats only see projects you offer here.",
            ),
            Page::Computer => tr(
                "Verbindung zum Server, Hintergrunddienst und Sandbox.",
                "Connection to the server, background service and sandbox.",
            ),
            Page::Log => tr(
                "Was der Hintergrunddienst und die Agents im Direktmodus getan haben.",
                "What the background service and the agents in the direct mode did.",
            ),
        }
    }
}

/// A message under the page header, e.g. after a switch.
pub struct Notice {
    /// The text.
    pub text: String,
    /// Whether it reports an error.
    pub error: bool,
}

/// State of the whole window.
pub struct HearthApp {
    /// The configuration folder.
    pub config: ConfigDir,
    /// Every file the app opens itself goes through it (`files.rs`).
    pub guard: Guard,
    /// The page shown.
    pub page: Page,
    /// What was read from the folder last.
    pub snapshot: Snapshot,
    refresher: Refresher,
    /// Actions running or done.
    pub jobs: Jobs,
    /// The latest message.
    pub notice: Option<Notice>,
    /// Questions answered here, hidden until the service drops them.
    pub answered: HashSet<String>,
    seen: HashSet<String>,
    /// State of the pages (dialogs, inputs).
    pub pages: pages::State,
}

impl HearthApp {
    /// A window on `config`, opened at `page`; it reads through `guard`.
    pub fn new(config: ConfigDir, guard: Guard, page: Page) -> Self {
        let snapshot = model::load(&config, &guard);
        let seen = snapshot
            .approvals
            .iter()
            .map(|item| item.id.clone())
            .collect();
        HearthApp {
            config,
            guard,
            page,
            snapshot,
            refresher: Refresher::new(Duration::from_millis(800)),
            jobs: Jobs::default(),
            notice: None,
            answered: HashSet::new(),
            seen,
            pages: pages::State::default(),
        }
    }

    /// Shows a message under the page header.
    pub fn say(&mut self, text: impl Into<String>, error: bool) {
        self.notice = Some(Notice {
            text: text.into(),
            error,
        });
    }

    /// Reads the folder again at the next frame.
    pub fn reload_soon(&mut self) {
        self.refresher.soon();
    }

    fn refresh(&mut self, ctx: &egui::Context) {
        if !self.refresher.due() {
            return;
        }
        self.snapshot = model::load(&self.config, &self.guard);
        let waiting: HashSet<String> = self
            .snapshot
            .approvals
            .iter()
            .map(|item| item.id.clone())
            .collect();
        self.answered.retain(|id| waiting.contains(id));
        // A new question asks for attention, as a notification would.
        if waiting.iter().any(|id| !self.seen.contains(id)) {
            self.page = Page::Approvals;
            ctx.send_viewport_cmd(egui::ViewportCommand::RequestUserAttention(
                egui::UserAttentionType::Informational,
            ));
        }
        self.seen = waiting;
        if let Some(wanted) = files::take_focus_request(&self.guard, &self.config) {
            if let Some(page) = Page::from_name(wanted.trim()) {
                self.page = page;
            }
            ctx.send_viewport_cmd(egui::ViewportCommand::Minimized(false));
            ctx.send_viewport_cmd(egui::ViewportCommand::Focus);
        }
    }

    fn navigation(&mut self, ui: &mut egui::Ui) {
        let t = theme::tokens(ui.ctx());
        ui.add_space(16.0);
        ui.horizontal(|ui| {
            ui.add_space(8.0);
            let texture = self.pages.logo(ui.ctx());
            ui.add(egui::Image::new((texture.id(), egui::vec2(28.0, 28.0))));
            ui.add_space(2.0);
            ui.label(RichText::new("Hearth").size(18.0).family(theme::semibold()));
        });
        ui.add_space(20.0);
        ui.spacing_mut().item_spacing.y = 2.0;
        for page in Page::ALL {
            let waiting = if page == Page::Approvals {
                self.snapshot.waiting()
            } else {
                0
            };
            if nav_item(ui, page, self.page == page, waiting).clicked() {
                self.page = page;
                self.notice = None;
            }
        }
        ui.with_layout(egui::Layout::bottom_up(egui::Align::Min), |ui| {
            ui.add_space(14.0);
            let (dot, text) = match &self.snapshot.service {
                Some(status) if status.connection == "connected" => {
                    (t.success, tr("Verbunden", "Connected"))
                }
                Some(status) if status.connection == "unpaired" => {
                    (t.warning, tr("Nicht gekoppelt", "Not paired"))
                }
                Some(_) => (t.warning, tr("Verbindet …", "Connecting …")),
                None => (t.muted_foreground, tr("Dienst aus", "Service off")),
            };
            egui::Frame::new()
                .fill(t.card)
                .stroke(egui::Stroke::new(1.0, t.border))
                .corner_radius(egui::CornerRadius::same(theme::CONTROL_RADIUS + 2))
                .inner_margin(egui::Margin::symmetric(12, 10))
                .show(ui, |ui| {
                    ui.set_width(ui.available_width());
                    // The frame inherits the bottom-up layout: the line
                    // added first ends up at the bottom.
                    ui.label(
                        RichText::new(format!("hearth {}", env!("CARGO_PKG_VERSION")))
                            .small()
                            .color(t.muted_foreground),
                    );
                    ui.horizontal(|ui| {
                        let (rect, _) =
                            ui.allocate_exact_size(egui::vec2(8.0, 8.0), egui::Sense::hover());
                        ui.painter()
                            .circle_filled(rect.center(), 6.0, dot.gamma_multiply(0.2));
                        ui.painter().circle_filled(rect.center(), 3.5, dot);
                        ui.label(RichText::new(text).family(theme::semibold()).size(13.0));
                    });
                });
        });
    }

    fn jobs_panel(&mut self, ui: &mut egui::Ui) {
        let t = theme::tokens(ui.ctx());
        ui.add_space(10.0);
        ui.horizontal(|ui| {
            ui.label(theme::title(tr("Aufgaben", "Tasks")).size(14.0));
            if !self.jobs.busy() && ui.small_button(tr("Leeren", "Clear")).clicked() {
                self.jobs.clear_finished();
            }
        });
        egui::ScrollArea::vertical()
            .max_height(170.0)
            .stick_to_bottom(true)
            .show(ui, |ui| {
                for job in self.jobs.all() {
                    let (color, state) = match job.outcome() {
                        Outcome::Running => (t.primary, tr("läuft", "running")),
                        Outcome::Done => (t.success, tr("fertig", "done")),
                        Outcome::Failed => (t.destructive, tr("fehlgeschlagen", "failed")),
                    };
                    ui.horizontal(|ui| {
                        if job.outcome() == Outcome::Running {
                            ui.spinner();
                        }
                        ui.label(RichText::new(&job.title).family(theme::semibold()));
                        theme::badge(ui, state, color);
                    });
                    let lines = job.lines();
                    let shown = &lines[lines.len().saturating_sub(12)..];
                    if !shown.is_empty() {
                        theme::well(ui.ctx()).show(ui, |ui| {
                            ui.set_width(ui.available_width());
                            ui.label(
                                RichText::new(shown.join("\n"))
                                    .monospace()
                                    .size(12.0)
                                    .color(t.muted_foreground),
                            );
                        });
                    }
                    ui.add_space(4.0);
                }
            });
        ui.add_space(8.0);
    }
}

/// One entry of the navigation: icon, name, and how many things wait.
fn nav_item(ui: &mut egui::Ui, page: Page, selected: bool, waiting: usize) -> egui::Response {
    let t = theme::tokens(ui.ctx());
    let (rect, response) =
        ui.allocate_exact_size(egui::vec2(ui.available_width(), 36.0), egui::Sense::click());
    response
        .widget_info(|| egui::WidgetInfo::selected(egui::Role::Tab, true, selected, page.label()));
    if ui.is_rect_visible(rect) {
        let painter = ui.painter();
        let fill = if selected {
            t.accent
        } else if response.hovered() {
            t.accent.gamma_multiply(0.6)
        } else {
            egui::Color32::TRANSPARENT
        };
        painter.rect_filled(rect, egui::CornerRadius::same(theme::CONTROL_RADIUS), fill);
        if selected {
            // A short bar in the brand color marks the page, as in the chat.
            let bar = egui::Rect::from_min_size(
                egui::pos2(rect.left(), rect.center().y - 8.0),
                egui::vec2(3.0, 16.0),
            );
            painter.rect_filled(bar, egui::CornerRadius::same(2), t.primary);
        }
        let color = if selected {
            t.foreground
        } else {
            t.muted_foreground
        };
        let icon = egui::Rect::from_center_size(
            egui::pos2(rect.left() + 22.0, rect.center().y),
            egui::vec2(16.0, 16.0),
        );
        theme::paint_icon(
            painter,
            icon,
            page.icon(),
            if selected { t.primary } else { color },
        );
        let font = if selected {
            egui::FontId::new(14.0, theme::semibold())
        } else {
            egui::FontId::proportional(14.0)
        };
        painter.text(
            egui::pos2(rect.left() + 40.0, rect.center().y),
            egui::Align2::LEFT_CENTER,
            page.label(),
            font,
            color,
        );
        if waiting > 0 {
            let text = painter.layout_no_wrap(
                waiting.to_string(),
                egui::FontId::new(11.5, theme::semibold()),
                t.primary_foreground,
            );
            let pill = egui::Rect::from_center_size(
                egui::pos2(rect.right() - 20.0, rect.center().y),
                egui::vec2((text.size().x + 12.0).max(20.0), 18.0),
            );
            painter.rect_filled(pill, egui::CornerRadius::same(255), t.primary);
            painter.galley(
                pill.center() - text.size() / 2.0,
                text,
                t.primary_foreground,
            );
        }
    }
    response.on_hover_cursor(egui::CursorIcon::PointingHand)
}

impl eframe::App for HearthApp {
    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();
        self.refresh(&ctx);
        // Files change without events; once a second is enough and cheap.
        ctx.request_repaint_after(Duration::from_secs(1));
        let t = theme::tokens(&ctx);

        egui::Panel::left("navigation")
            .exact_size(220.0)
            .resizable(false)
            .frame(
                egui::Frame::new()
                    .fill(t.sidebar)
                    .stroke(egui::Stroke::new(1.0, t.border))
                    .inner_margin(egui::Margin::symmetric(12, 0)),
            )
            .show(ui, |ui| self.navigation(ui));
        if !self.jobs.all().is_empty() {
            egui::Panel::bottom("jobs")
                .resizable(false)
                .frame(
                    egui::Frame::new()
                        .fill(t.card)
                        .stroke(egui::Stroke::new(1.0, t.border))
                        .inner_margin(egui::Margin::symmetric(24, 0)),
                )
                .show(ui, |ui| self.jobs_panel(ui));
        }
        egui::CentralPanel::default()
            .frame(
                egui::Frame::new()
                    .fill(t.background)
                    .inner_margin(egui::Margin {
                        left: 36,
                        right: 24,
                        top: 28,
                        bottom: 20,
                    }),
            )
            .show(ui, |ui| {
                egui::ScrollArea::vertical()
                    .auto_shrink([false, false])
                    .show(ui, |ui| {
                        // set_max_width sets the width; never more than there
                        // is, and room for the scroll bar, which floats
                        // over the content.
                        ui.set_max_width((ui.available_width() - 14.0).min(820.0));
                        ui.heading(self.page.label());
                        ui.add_space(2.0);
                        ui.label(RichText::new(self.page.about()).color(t.muted_foreground));
                        ui.add_space(14.0);
                        if let Some(notice) = &self.notice {
                            let color = if notice.error {
                                t.destructive
                            } else {
                                t.success
                            };
                            egui::Frame::new()
                                .fill(color.gamma_multiply(0.1))
                                .stroke(egui::Stroke::new(1.0, color.gamma_multiply(0.3)))
                                .corner_radius(egui::CornerRadius::same(theme::CONTROL_RADIUS))
                                .inner_margin(egui::Margin::symmetric(12, 8))
                                .show(ui, |ui| {
                                    ui.set_width(ui.available_width());
                                    ui.label(RichText::new(&notice.text).color(color));
                                });
                            ui.add_space(10.0);
                        }
                        match self.page {
                            Page::Approvals => pages::approvals(self, ui),
                            Page::Projects => pages::projects(self, ui),
                            Page::Computer => pages::computer(self, ui),
                            Page::Log => pages::log(self, ui),
                        }
                    });
            });
        pages::dialogs(self, &ctx);
    }
}

/// Size of the window icon, also used for the logo in the navigation.
pub const LOGO_SIZE: usize = 64;

/// The logo as a texture, made once.
pub fn logo_texture(ctx: &egui::Context) -> egui::TextureHandle {
    let image = egui::ColorImage::from_rgba_unmultiplied(
        [LOGO_SIZE, LOGO_SIZE],
        &mark::rgba(LOGO_SIZE, mark::BRAND),
    );
    ctx.load_texture("hearth-logo", image, egui::TextureOptions::LINEAR)
}
