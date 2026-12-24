//! What the programs and windows of a Linux desktop mean for an exam, decided from
//! plain facts. `program_watch` then says whether staff are told.

use super::program_list::Program;
use super::window_list::{Area, Purpose, SeenWindow};
use crate::program_watch::access::{self, Access, Proof};
use crate::program_watch::list::{find, Listed, Named, System};
use crate::program_watch::{Answer, Check, Look, Place, Reason, Sighting};

/// What could be seen of the windows.
pub enum Windows {
    /// An X11 desktop shows all of them.
    All(Vec<SeenWindow>),
    /// A Wayland desktop shows an app no other window. Those of programs that run
    /// through XWayland can be seen all the same; that they are all is not known.
    Partly(Vec<SeenWindow>),
    Failed(Reason),
}

/// The desktop itself, its panels, notifications and prompts, and input methods.
/// Compared with the program file, which a program cannot choose for itself while it
/// runs. What reads, enlarges or points for the candidate is in `access`.
const PART_OF_THE_DESKTOP: &[&str] = &[
    "gnome-shell",
    "gnome-screensaver",
    "gnome-flashback",
    "gnome-panel",
    "mutter",
    "mutter-x11-frames",
    "metacity",
    "plasmashell",
    "kwin_x11",
    "kwin_wayland",
    "ksmserver",
    "kscreen_osd_service",
    "org_kde_powerdevil",
    "xfce4-panel",
    "xfce4-notifyd",
    "xfce4-power-manager",
    "xfce4-screensaver",
    "xfdesktop",
    "xfwm4",
    "cinnamon",
    "nemo-desktop",
    "marco",
    "mate-panel",
    "mate-notification-daemon",
    "mate-screensaver",
    "caja",
    "budgie-panel",
    "budgie-daemon",
    "budgie-wm",
    "gala",
    "wingpanel",
    "lxpanel",
    "lxqt-panel",
    "lxqt-notificationd",
    "pcmanfm",
    "pcmanfm-qt",
    "openbox",
    "fluxbox",
    "icewm",
    "i3",
    "i3bar",
    "awesome",
    "bspwm",
    "polybar",
    "tint2",
    "plank",
    "latte-dock",
    "conky",
    "picom",
    "compton",
    "dunst",
    "notify-osd",
    "notification-daemon",
    "xwayland",
    "xwaylandvideobridge",
    "nm-applet",
    "blueman-applet",
    "update-notifier",
    "xscreensaver",
    "light-locker",
    "i3lock",
    "gcr-prompter",
    "gcr4-ssh-askpass",
    "kwalletd5",
    "kwalletd6",
    "ksshaskpass",
    "ssh-askpass",
    "lxpolkit",
    "lxqt-policykit-agent",
    "mate-polkit",
    "nabi",
    "gcin",
    "hime",
];

/// Whole families of the same kind, by how their names begin.
const FAMILIES: &[&str] = &[
    "ibus-",
    "fcitx",
    "uim-",
    "scim",
    "gsd-",
    "at-spi",
    "polkit-",
    "pinentry",
    "xdg-desktop-portal",
];

/// So small that nobody could read anything in it.
const TINY: i32 = 5;
/// Below this a window of a browser and the like is not a real one.
const SMALL: (i32, i32) = (100, 60);
/// A panel, a notification or a menu covers less of the exam than this, in percent.
const LITTLE: u8 = 10;

/// The file that says what a program is. Of a script that is the script, unless
/// anybody could have put there what runs it.
fn deciding_file(program: &Program) -> Option<&str> {
    let own = Some(program.path.as_str()).filter(|path| !path.is_empty());
    match &program.script {
        Some(script) if access::in_package(own) != Access::False => Some(script),
        _ => own,
    }
}

/// Whether it helps to see, hear, read, type or point. Without a program there is only
/// what the window says about itself, and that leaves it open.
fn helps(owner: Option<&Program>, class: &[String]) -> Access {
    let names = owner.map_or(class, |owner| &owner.names[..]);
    let named = Named {
        names: names.iter().map(String::as_str).collect(),
        ..Named::default()
    };
    let path = owner.and_then(deciding_file);
    access::check(
        System::Linux,
        &named,
        Proof {
            path,
            ..Proof::default()
        },
    )
}

fn part_of_the_desktop(program: &Program) -> bool {
    // A copy in the home folder can have any name.
    if access::in_package(deciding_file(program)) == Access::False {
        return false;
    }
    // Some of these are scripts. Then the name of the script is meant.
    let names = match program.file.is_empty() || program.runs_a_script() {
        true => &program.names[..],
        false => std::slice::from_ref(&program.file),
    };
    names.iter().any(|name| {
        PART_OF_THE_DESKTOP.contains(&name.as_str())
            || FAMILIES.iter().any(|family| name.starts_with(family))
    })
}

/// This app and all it started, such as the processes of its page.
fn is_own(programs: &[Program], own: u32, pid: u32) -> bool {
    let mut at = pid;
    for _ in 0..16 {
        if at == own {
            return true;
        }
        match programs.iter().find(|program| program.pid == at) {
            Some(program) if program.parent > 1 => at = program.parent,
            _ => return false,
        }
    }
    false
}

/// The listed program behind these names. Programs are not signed here, so a name
/// that is also an ordinary word needs a window that bears it too, or one that lies
/// on the exam.
pub fn listed(program: Option<&Program>, class: &[String], above: bool) -> Option<&'static Listed> {
    let own_names = program.map_or(&[][..], |program| &program.names[..]);
    let bears_it = |name: &String| class.iter().any(|class| class.eq_ignore_ascii_case(name));
    let program = Named {
        names: own_names.iter().chain(class).map(String::as_str).collect(),
        second_sign: above || own_names.iter().any(bears_it),
        ..Named::default()
    };
    find(System::Linux, &program)
}

/// One look, from all programs and windows. `own` is the process of this app.
pub fn judge(own: u32, programs: &[Program], windows: Windows) -> Look {
    let mut look = Look::default();
    // X11 has no such mark, and Wayland does not tell.
    look.failed.push((Check::CaptureMark, Reason::NotSupported));
    let (windows, all, reason) = match windows {
        Windows::All(windows) => (windows, true, None),
        Windows::Partly(windows) => (windows, false, Some(Reason::NotSupported)),
        Windows::Failed(reason) => (Vec::new(), false, Some(reason)),
    };
    if let Some(reason) = reason {
        look.failed.push((Check::Programs, reason));
        look.failed.push((Check::WindowsAbove, reason));
    }

    // Those that matter without a window too. Its windows, if there are any, are put
    // together with it later.
    for program in programs.iter().filter(|program| !program.of_another) {
        let known = listed(Some(program), &[], false);
        if let Some(known) = known.filter(|known| known.category.works_unseen()) {
            let place = match all {
                true => Place::Background,
                false => Place::Unknown,
            };
            look.found.push(Sighting::listed(known, place));
        }
    }

    let ours = |window: &SeenWindow| window.pid.is_some_and(|pid| is_own(programs, own, pid));
    let (ours, others): (Vec<_>, Vec<_>) = windows.into_iter().partition(ours);
    let exam = ours
        .iter()
        .filter(|window| window.shown)
        .max_by_key(|window| window.area.size());
    if all && exam.is_none() {
        look.failed.push((Check::WindowsAbove, Reason::Unknown));
    }
    for window in &others {
        let owner = window
            .pid
            .and_then(|pid| programs.iter().find(|program| program.pid == pid));
        let mut found = judge_window(window, owner, exam);
        if let Some(found) = &mut found {
            // Only where all windows are seen does somebody notice the leaving here.
            found.instead_of_leaving = all && found.place == Place::Front;
        }
        look.found.extend(found);
    }
    look
}

fn judge_window(
    window: &SeenWindow,
    owner: Option<&Program>,
    exam: Option<&SeenWindow>,
) -> Option<Sighting> {
    if owner.is_some_and(|owner| owner.of_another) {
        return None;
    }
    let area = window.area;
    let visible = window.shown && area.width >= TINY && area.height >= TINY;
    if !visible && !window.minimised && !window.other_desktop {
        return None;
    }
    let covers = exam.map_or(0, |exam| covers(area, exam.area));
    let above = visible
        && covers > 0
        && exam.is_some_and(|exam| window.height_in_stack > exam.height_in_stack);
    let place = if window.minimised {
        Place::Minimised
    } else if window.other_desktop {
        Place::OtherDesktop
    } else if window.has_keyboard {
        Place::Front
    } else if above {
        Place::OnTop
    } else if exam.is_some() {
        Place::Behind
    } else {
        Place::Unknown
    };
    let in_front = matches!(place, Place::Front | Place::OnTop);
    let known = listed(owner, &window.class, above);
    let counts = match known {
        // Tools for hidden help use small windows and tool windows, so all of theirs
        // count.
        Some(known) if in_front || known.category.works_unseen() => true,
        Some(_) => {
            area.width >= SMALL.0 && area.height >= SMALL.1 && window.purpose == Purpose::Ordinary
        }
        None => {
            let harmless = match window.purpose {
                // It lies below everything. One that does not only says so.
                Purpose::Desktop => !above,
                Purpose::Panel | Purpose::Passing => covers < LITTLE,
                Purpose::Ordinary | Purpose::Tool => false,
            };
            in_front && !harmless
        }
    };
    if !counts {
        return None;
    }
    let mut found = match known {
        Some(known) => Sighting::listed(known, place),
        None => {
            // Not a name somebody gave a script: it could tell about the person.
            let class = window.class.last().map_or("", String::as_str);
            let (identity, name) = owner.map_or((class, class), |owner| {
                (owner.identity.as_str(), owner.name())
            });
            let name = if name.is_empty() { "unknown" } else { name };
            match helps(owner, &window.class) {
                // Nothing in its normal size.
                _ if owner.is_some_and(part_of_the_desktop) => {
                    Sighting::part_of_the_system(identity, place)
                }
                Access::Yes => Sighting::helper(identity, place),
                Access::Perhaps => Sighting::perhaps_helper(identity, place),
                Access::No | Access::False => Sighting::unlisted(identity, name, place),
            }
        }
    };
    let answer = |yes| if yes { Answer::Yes } else { Answer::No };
    if exam.is_some() {
        found.over_exam = answer(above);
        found.covers = above.then_some(covers);
    }
    found.click_through = answer(window.click_through);
    Some(found)
}

/// How much of the exam a window lies over, in percent: 1 also for a corner of it.
fn covers(window: Area, exam: Area) -> u8 {
    match window.shared_with(exam) {
        0 => 0,
        shared => (shared * 100 / exam.size().max(1)).clamp(1, 100) as u8,
    }
}

#[cfg(test)]
#[path = "overlay_rules_tests.rs"]
mod tests;
