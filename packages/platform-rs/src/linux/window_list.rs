//! What an X11 desktop says about its windows and screens. On a Wayland desktop
//! the same calls answer for the programs that run through XWayland.
//!
//! A connection of its own, without Xlib: there an error, such as a window that
//! closes while we ask about it, goes to one handler for the whole app. Here it is
//! the answer to the question, and the rest goes on.

use std::io;
use std::os::fd::AsRawFd;
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};
use x11rb::connection::{Connection, RequestConnection};
use x11rb::errors::{ConnectionError, ReplyError};
use x11rb::protocol::randr::{self, ConnectionExt as _};
use x11rb::protocol::res::{self, ConnectionExt as _};
use x11rb::protocol::shape::{self, ConnectionExt as _, SK};
use x11rb::protocol::xproto::{
    Atom, AtomEnum, ConnectionExt as _, GetPropertyReply, MapState, Rectangle, Window, WindowClass,
};
use x11rb::reexports::x11rb_protocol::parse_display::parse_display;
use x11rb::reexports::x11rb_protocol::xauth::get_auth;
use x11rb::rust_connection::{DefaultStream, PollMode, RustConnection, Stream};
use x11rb::utils::RawFdContainer;

type Result<T> = std::result::Result<T, String>;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Area {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl Area {
    pub const fn size(self) -> i64 {
        self.width as i64 * self.height as i64
    }

    pub fn shared_with(self, other: Self) -> i64 {
        let along = |a: i32, a_len: i32, b: i32, b_len: i32| {
            ((a + a_len).min(b + b_len) - a.max(b)).max(0) as i64
        };
        along(self.x, self.width, other.x, other.width)
            * along(self.y, self.height, other.y, other.height)
    }
}

/// What a window says it is for, where that matters here.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Purpose {
    #[default]
    Ordinary,
    Desktop,
    /// A panel or a notification.
    Panel,
    /// A menu, a tooltip or something being dragged.
    Passing,
    /// A tool window, a splash screen, or one that asks to be left out of the bar.
    Tool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SeenWindow {
    /// The process, as the X server knows it, else as the window says itself.
    pub pid: Option<u32>,
    /// Instance and class: names the program gives itself.
    pub class: Vec<String>,
    /// Counted from the lowest window up.
    pub height_in_stack: usize,
    pub area: Area,
    /// On the screen now, though maybe under others.
    pub shown: bool,
    pub minimised: bool,
    pub other_desktop: bool,
    pub has_keyboard: bool,
    pub click_through: bool,
    pub purpose: Purpose,
}

pub struct Desktop {
    connection: RustConnection<InTime>,
    root: Window,
    atoms: Atoms,
    pids: bool,
    shapes: bool,
}

x11rb::atom_manager! {
    Atoms: AtomsCookie {
        _NET_CLIENT_LIST_STACKING,
        _NET_CLIENT_LIST,
        _NET_ACTIVE_WINDOW,
        _NET_CURRENT_DESKTOP,
        _NET_WM_DESKTOP,
        _NET_WM_PID,
        _NET_WM_STATE,
        _NET_WM_STATE_HIDDEN,
        _NET_WM_STATE_SKIP_TASKBAR,
        _NET_WM_WINDOW_OPACITY,
        _NET_WM_WINDOW_TYPE,
        _NET_WM_WINDOW_TYPE_DESKTOP,
        _NET_WM_WINDOW_TYPE_DOCK,
        _NET_WM_WINDOW_TYPE_NOTIFICATION,
        _NET_WM_WINDOW_TYPE_MENU,
        _NET_WM_WINDOW_TYPE_DROPDOWN_MENU,
        _NET_WM_WINDOW_TYPE_POPUP_MENU,
        _NET_WM_WINDOW_TYPE_TOOLTIP,
        _NET_WM_WINDOW_TYPE_COMBO,
        _NET_WM_WINDOW_TYPE_DND,
        _NET_WM_WINDOW_TYPE_TOOLBAR,
        _NET_WM_WINDOW_TYPE_UTILITY,
        _NET_WM_WINDOW_TYPE_SPLASH,
        WM_STATE,
    }
}

const ON_EVERY_DESKTOP: u32 = u32::MAX;
const ICONIC: u32 = 3;
/// Below this a window is as good as not drawn: 2 percent.
const NOT_DRAWN: u32 = u32::MAX / 50;
/// Some programs leave one pixel for the pointer when they want none.
const NO_CLICKS: u32 = 4;
/// Of the windows the desktop does not keep a list of, at most this many are looked at,
/// the topmost ones. More than any desktop has; keeps one look short.
const MOST_LOOSE: usize = 600;
/// All answers of one look come within this time, or it has failed.
const ANSWERS_WITHIN: Duration = Duration::from_secs(3);

/// The way to the X server. Nobody waits on it for longer than until `end`.
struct InTime {
    stream: DefaultStream,
    end: Mutex<Instant>,
}

impl InTime {
    fn new(stream: DefaultStream) -> Self {
        let end = Mutex::new(Instant::now() + ANSWERS_WITHIN);
        Self { stream, end }
    }

    fn start(&self) {
        *self.end.lock().unwrap_or_else(PoisonError::into_inner) = Instant::now() + ANSWERS_WITHIN;
    }
}

impl Stream for InTime {
    fn poll(&self, mode: PollMode) -> io::Result<()> {
        let end = *self.end.lock().unwrap_or_else(PoisonError::into_inner);
        let left = end.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        let mut wait = libc::pollfd {
            fd: self.stream.as_raw_fd(),
            events: 0,
            revents: 0,
        };
        if mode.readable() {
            wait.events |= libc::POLLIN;
        }
        if mode.writable() {
            wait.events |= libc::POLLOUT;
        }
        // SAFETY: one entry, which lives until the call returns.
        match unsafe { libc::poll(&mut wait, 1, left.as_millis() as libc::c_int + 1) } {
            // In time or not: whoever asked tries again and comes back here.
            0.. => Ok(()),
            _ => match io::Error::last_os_error() {
                error if error.kind() == io::ErrorKind::Interrupted => Ok(()),
                error => Err(error),
            },
        }
    }

    fn read(&self, to: &mut [u8], files: &mut Vec<RawFdContainer>) -> io::Result<usize> {
        self.stream.read(to, files)
    }

    fn write(&self, from: &[u8], files: &mut Vec<RawFdContainer>) -> io::Result<usize> {
        self.stream.write(from, files)
    }

    fn write_vectored(
        &self,
        from: &[io::IoSlice<'_>],
        files: &mut Vec<RawFdContainer>,
    ) -> io::Result<usize> {
        self.stream.write_vectored(from, files)
    }
}

/// As `x11rb::connect` does it, with an end to the waiting.
fn connect(display: Option<&str>) -> Result<(RustConnection<InTime>, usize)> {
    let display = parse_display(display).map_err(broken)?;
    let mut trouble = String::from("X11: there is no address of a desktop");
    for address in display.connect_instruction() {
        let (stream, (family, peer)) = match DefaultStream::connect(&address) {
            Ok(connected) => connected,
            Err(error) => {
                trouble = broken(error);
                continue;
            }
        };
        let key = get_auth(family, &peer, display.display);
        let (name, data) = key.ok().flatten().unwrap_or_default();
        let screen = display.screen.into();
        let stream = InTime::new(stream);
        let connection =
            RustConnection::connect_to_stream_with_auth_info(stream, screen, name, data);
        return Ok((connection.map_err(broken)?, screen));
    }
    Err(trouble)
}

fn broken(error: impl std::fmt::Display) -> String {
    format!("X11: {error}")
}

/// The answer, or none if only this question failed because the window is gone.
fn answer<T>(reply: std::result::Result<T, ReplyError>) -> Result<Option<T>> {
    match reply {
        Ok(reply) => Ok(Some(reply)),
        Err(ReplyError::X11Error(_)) => Ok(None),
        Err(ReplyError::ConnectionError(error)) => Err(broken(error)),
    }
}

fn numbers(reply: Option<GetPropertyReply>) -> Vec<u32> {
    reply
        .and_then(|reply| Some(reply.value32()?.collect()))
        .unwrap_or_default()
}

impl Desktop {
    pub fn open() -> Result<Self> {
        Self::open_on(None)
    }

    fn open_on(display: Option<&str>) -> Result<Self> {
        let (connection, screen) = connect(display)?;
        let root = connection.setup().roots[screen].root;
        let atoms = Atoms::new(&connection)
            .map_err(broken)?
            .reply()
            .map_err(broken)?;
        let has = |name| {
            connection
                .extension_information(name)
                .map(|it| it.is_some())
        };
        let shapes = has(shape::X11_EXTENSION_NAME).map_err(broken)?;
        // From version 1.2 on the server says which process a window belongs to.
        let pids = has(res::X11_EXTENSION_NAME).map_err(broken)? && {
            let version = connection.res_query_version(1, 2).map_err(broken)?;
            answer(version.reply())?.is_some_and(|it| (it.server_major, it.server_minor) >= (1, 2))
        };
        Ok(Self {
            connection,
            root,
            atoms,
            pids,
            shapes,
        })
    }

    /// Every window, the lowest first. Fails if the desktop keeps no list of its
    /// windows, because without one nothing can be told about them.
    pub fn windows(&self) -> Result<Vec<SeenWindow>> {
        let (connection, atoms) = (&self.connection, &self.atoms);
        connection.stream().start();
        let property =
            |window, name| connection.get_property(false, window, name, AtomEnum::ANY, 0, 65_536);
        let of_root = |name| -> Result<Option<Vec<u32>>> {
            let reply = property(self.root, name).map_err(broken)?.reply();
            let reply = answer(reply)?.filter(|reply| reply.type_ != 0);
            Ok(reply.map(|reply| numbers(Some(reply))))
        };
        let managed = match of_root(atoms._NET_CLIENT_LIST_STACKING)? {
            Some(managed) => managed,
            None => of_root(atoms._NET_CLIENT_LIST)?
                .ok_or("the desktop keeps no list of its windows")?,
        };
        let desktop = of_root(atoms._NET_CURRENT_DESKTOP)?.and_then(|it| it.first().copied());
        let active = of_root(atoms._NET_ACTIVE_WINDOW)?.and_then(|it| it.first().copied());
        let focus = answer(connection.get_input_focus().map_err(broken)?.reply())?;
        let focus = focus.map(|it| it.focus).filter(|window| *window > 1);

        let order = self.children(self.root)?;
        let place_of = |window| order.iter().position(|it| *it == window);
        let mut windows: Vec<(Window, usize)> = Vec::new();
        let mut frames = Vec::new();
        for (window, top) in self.tops(&managed)? {
            if let Some(place) = place_of(top) {
                windows.push((window, place));
                frames.push(top);
            }
        }
        let known = |window: &Window| frames.contains(window) || managed.contains(window);
        // Not under the desktop's control: menus and some overlays.
        let loose = order
            .iter()
            .enumerate()
            .filter(|(_, window)| !known(window))
            .map(|(place, window)| (*window, place));
        let mut loose = self.shown_of(loose.collect())?;
        // From the lowest up, so the first ones are those that matter least.
        loose.drain(..loose.len().saturating_sub(MOST_LOOSE));
        windows.extend(loose);
        windows.sort_by_key(|(_, place)| *place);

        // All questions first, then all answers: one way to the server and back.
        let mut asked = Vec::with_capacity(windows.len());
        for (window, place) in windows {
            let top = order[place];
            let input = |window| connection.shape_get_rectangles(window, SK::INPUT);
            let id = res::ClientIdSpec {
                client: window,
                mask: res::ClientIdMask::LOCAL_CLIENT_PID,
            };
            asked.push((
                window,
                place,
                connection.get_window_attributes(window).map_err(broken)?,
                connection.get_geometry(window).map_err(broken)?,
                connection
                    .translate_coordinates(window, self.root, 0, 0)
                    .map_err(broken)?,
                (self.pids)
                    .then(|| connection.res_query_client_ids(&[id]))
                    .transpose()
                    .map_err(broken)?,
                (self.shapes)
                    .then(|| Ok::<_, ConnectionError>((input(window)?, input(top)?)))
                    .transpose()
                    .map_err(broken)?,
                [
                    atoms._NET_WM_PID,
                    atoms._NET_WM_DESKTOP,
                    atoms._NET_WM_STATE,
                    atoms._NET_WM_WINDOW_TYPE,
                    atoms._NET_WM_WINDOW_OPACITY,
                    atoms.WM_STATE,
                    AtomEnum::WM_CLASS.into(),
                ]
                .map(|name| property(window, name)),
            ));
        }
        let mut seen = Vec::with_capacity(asked.len());
        for (window, place, attributes, geometry, corner, ids, input, properties) in asked {
            // Every answer is taken, also when the window is gone.
            let attributes = answer(attributes.reply())?;
            let geometry = answer(geometry.reply())?;
            let corner = answer(corner.reply())?;
            let ids = ids.map(|ids| answer(ids.reply())).transpose()?.flatten();
            let input = match input {
                Some((own, frame)) => [answer(own.reply())?, answer(frame.reply())?],
                None => [None, None],
            };
            let mut replies = Vec::with_capacity(properties.len());
            for reply in properties {
                replies.push(answer(reply.map_err(broken)?.reply())?);
            }
            let class = replies.pop().flatten();
            let mut property = replies.into_iter().map(numbers);
            let mut next = || property.next().unwrap_or_default();
            let (said_pid, on, state, kind, opacity, wm_state) =
                (next(), next(), next(), next(), next(), next());
            let (Some(attributes), Some(geometry)) = (attributes, geometry) else {
                continue;
            };
            let corner = corner.map_or((geometry.x, geometry.y), |it| (it.dst_x, it.dst_y));
            let faint = opacity.first().is_some_and(|opacity| *opacity < NOT_DRAWN);
            let drawn = attributes.class != WindowClass::INPUT_ONLY && !faint;
            let on = on.first().copied().unwrap_or(ON_EVERY_DESKTOP);
            seen.push(SeenWindow {
                pid: ids
                    .and_then(|ids| {
                        let of_client = ids
                            .ids
                            .into_iter()
                            .find(|id| id.spec.mask.contains(res::ClientIdMask::LOCAL_CLIENT_PID));
                        of_client?.value.first().copied()
                    })
                    .or(said_pid.first().copied())
                    .filter(|pid| *pid > 0),
                class: class.map(|it| names(&it.value)).unwrap_or_default(),
                height_in_stack: place,
                area: Area {
                    x: corner.0.into(),
                    y: corner.1.into(),
                    width: geometry.width.into(),
                    height: geometry.height.into(),
                },
                shown: attributes.map_state == MapState::VIEWABLE && drawn,
                minimised: state.contains(&atoms._NET_WM_STATE_HIDDEN)
                    || wm_state.first() == Some(&ICONIC),
                other_desktop: on != ON_EVERY_DESKTOP && desktop.is_some_and(|now| now != on),
                has_keyboard: active == Some(window) || focus == Some(window),
                click_through: input.into_iter().flatten().any(|input| {
                    let takes = |it: &Rectangle| u32::from(it.width) * u32::from(it.height);
                    input.rectangles.iter().map(takes).sum::<u32>() <= NO_CLICKS
                }),
                purpose: self.purpose(&kind, &state),
            });
        }
        Ok(seen)
    }

    fn children(&self, window: Window) -> Result<Vec<Window>> {
        let reply = self.connection.query_tree(window).map_err(broken)?;
        Ok(answer(reply.reply())?.map_or_else(Vec::new, |tree| tree.children))
    }

    /// Each window with the one around it that lies directly on the screen: the
    /// desktop puts most windows into a frame.
    fn tops(&self, windows: &[Window]) -> Result<Vec<(Window, Window)>> {
        let mut climbing: Vec<_> = windows.iter().map(|window| (*window, *window)).collect();
        let mut tops = Vec::new();
        for _ in 0..6 {
            let mut asked = Vec::new();
            for (window, at) in climbing.drain(..) {
                asked.push((window, at, self.connection.query_tree(at).map_err(broken)?));
            }
            for (window, at, tree) in asked {
                match answer(tree.reply())? {
                    Some(tree) if tree.parent == self.root => tops.push((window, at)),
                    Some(tree) if tree.parent != 0 => climbing.push((window, tree.parent)),
                    _ => {}
                }
            }
        }
        Ok(tops)
    }

    fn shown_of(&self, windows: Vec<(Window, usize)>) -> Result<Vec<(Window, usize)>> {
        let mut asked = Vec::new();
        for window in windows {
            let question = self.connection.get_window_attributes(window.0);
            asked.push((window, question.map_err(broken)?));
        }
        let mut shown = Vec::new();
        for (window, attributes) in asked {
            let attributes = answer(attributes.reply())?;
            if attributes.is_some_and(|it| {
                it.map_state == MapState::VIEWABLE && it.class != WindowClass::INPUT_ONLY
            }) {
                shown.push(window);
            }
        }
        Ok(shown)
    }

    fn purpose(&self, kinds: &[Atom], state: &[Atom]) -> Purpose {
        let atoms = &self.atoms;
        // The first one the desktop knows counts; the others are for older ones.
        for kind in kinds {
            let kind = *kind;
            if kind == atoms._NET_WM_WINDOW_TYPE_DESKTOP {
                return Purpose::Desktop;
            }
            if [
                atoms._NET_WM_WINDOW_TYPE_DOCK,
                atoms._NET_WM_WINDOW_TYPE_NOTIFICATION,
            ]
            .contains(&kind)
            {
                return Purpose::Panel;
            }
            if [
                atoms._NET_WM_WINDOW_TYPE_MENU,
                atoms._NET_WM_WINDOW_TYPE_DROPDOWN_MENU,
                atoms._NET_WM_WINDOW_TYPE_POPUP_MENU,
                atoms._NET_WM_WINDOW_TYPE_TOOLTIP,
                atoms._NET_WM_WINDOW_TYPE_COMBO,
                atoms._NET_WM_WINDOW_TYPE_DND,
            ]
            .contains(&kind)
            {
                return Purpose::Passing;
            }
            if [
                atoms._NET_WM_WINDOW_TYPE_TOOLBAR,
                atoms._NET_WM_WINDOW_TYPE_UTILITY,
                atoms._NET_WM_WINDOW_TYPE_SPLASH,
            ]
            .contains(&kind)
            {
                return Purpose::Tool;
            }
        }
        if state.contains(&atoms._NET_WM_STATE_SKIP_TASKBAR) {
            return Purpose::Tool;
        }
        Purpose::Ordinary
    }

    /// How many screens are connected, and the part of the desktop each one that
    /// is switched on shows.
    pub fn screens(&self) -> Result<(u32, Vec<Area>)> {
        self.connection.stream().start();
        let version = self.connection.randr_query_version(1, 5).map_err(broken)?;
        let version = answer(version.reply())?;
        if version.is_none_or(|it| (it.major_version, it.minor_version) < (1, 5)) {
            return Err("X11: no answer about the screens".into());
        }
        // The current ones: asking the hardware can take a second and flicker.
        let outputs = self
            .connection
            .randr_get_screen_resources_current(self.root)
            .map_err(broken)?
            .reply()
            .map_err(broken)?;
        let monitors = self
            .connection
            .randr_get_monitors(self.root, true)
            .map_err(broken)?
            .reply()
            .map_err(broken)?;
        let mut asked = Vec::new();
        for output in &outputs.outputs {
            let question = self
                .connection
                .randr_get_output_info(*output, outputs.config_timestamp);
            asked.push(question.map_err(broken)?);
        }
        let mut connected = 0;
        for output in asked {
            let output = answer(output.reply())?;
            connected += u32::from(
                output.is_some_and(|output| output.connection == randr::Connection::CONNECTED),
            );
        }
        let shows = monitors.monitors.iter().map(|monitor| Area {
            x: monitor.x.into(),
            y: monitor.y.into(),
            width: monitor.width.into(),
            height: monitor.height.into(),
        });
        Ok((connected, shows.collect()))
    }
}

/// The two names of a window class.
fn names(value: &[u8]) -> Vec<String> {
    let names = value.split(|byte| *byte == 0);
    names
        .map(|name| String::from_utf8_lossy(name).trim().to_string())
        .filter(|name| !name.is_empty())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    /// A desktop that hangs before its first word.
    #[test]
    fn nobody_waits_for_ever_for_a_desktop_that_does_not_answer() {
        let silent = TcpListener::bind("127.0.0.1:0").expect("a port");
        let port = silent.local_addr().expect("its number").port();
        let (send, answer) = std::sync::mpsc::channel();
        let display = format!("127.0.0.1:{}", port - 6_000);
        std::thread::spawn(move || {
            let began = Instant::now();
            let error = Desktop::open_on(Some(&display)).err();
            let _ = send.send((error, began.elapsed()));
        });
        let answer = answer.recv_timeout(ANSWERS_WITHIN * 3);
        let (error, took) = answer.expect("still waiting");
        assert!(error.is_some_and(|error| error.contains("timed out")));
        assert!(took >= ANSWERS_WITHIN);
    }
}
