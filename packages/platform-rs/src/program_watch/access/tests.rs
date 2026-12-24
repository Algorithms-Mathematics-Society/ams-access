use super::*;
use crate::program_watch::list;

const SYSTEMS: [System; 3] = [System::Windows, System::Mac, System::Linux];

fn named(name: &str) -> Named<'_> {
    Named {
        names: vec![name],
        ..Default::default()
    }
}

fn signed(signer: Signer) -> Proof {
    Proof { signer, path: None }
}

fn at(path: &str) -> Proof<'_> {
    Proof {
        path: Some(path),
        ..Default::default()
    }
}

fn names_on(tool: &Tool, system: System) -> &'static [&'static str] {
    match system {
        System::Windows => tool.windows,
        System::Mac => tool.mac_names,
        System::Linux => tool.linux,
    }
}

#[test]
fn every_tool_is_known_with_its_second_sign_and_not_with_a_wrong_one() {
    for tool in TOOLS.iter().filter(|tool| tool.confirmed) {
        for name in tool.windows {
            for maker in tool.makers {
                let maker = format!("{maker}, Inc.");
                let file = format!(r"C:\Windows\System32\{name}.exe");
                let proof = Proof {
                    signer: Signer::By(&maker),
                    path: Some(&file),
                };
                let file = format!("{name}.exe");
                assert_eq!(check(System::Windows, &named(&file), proof), Access::Yes);
            }
            for signer in [Signer::By("Somebody Else Ltd"), Signer::Broken] {
                let answer = check(System::Windows, &named(name), signed(signer));
                assert_eq!(answer, Access::False, "{name} {signer:?}");
            }
        }
        for name in tool.mac_names {
            for team in tool.teams {
                let answer = check(System::Mac, &named(name), signed(Signer::By(team)));
                assert_eq!(answer, Access::Yes, "{name}");
            }
            let other = signed(Signer::By("ABCDE12345"));
            assert_eq!(check(System::Mac, &named(name), other), Access::False);
        }
        for name in tool.linux {
            let package = format!("/usr/bin/{name}");
            let answer = check(System::Linux, &named(name), at(&package));
            assert_eq!(answer, Access::Yes, "{name}");
            let home = format!("/home/a/Downloads/{name}");
            let answer = check(System::Linux, &named(name), at(&home));
            assert_eq!(answer, Access::False, "{name}");
        }
    }
}

#[test]
fn without_an_answer_about_the_second_sign_it_may_be_one() {
    for tool in TOOLS {
        for system in SYSTEMS {
            for name in names_on(tool, system) {
                let answer = check(system, &named(name), Proof::default());
                assert_eq!(answer, Access::Perhaps, "{name}");
            }
        }
    }
    // Only its installer is known to be signed, and one nobody knows enough about.
    for name in ["OptiKeyPro", "Grid 3"] {
        let answer = check(System::Windows, &named(name), signed(Signer::Nobody));
        assert_eq!(answer, Access::Perhaps, "{name}");
    }
    let nvda = check(System::Windows, &named("nvda"), signed(Signer::Nobody));
    assert_eq!(nvda, Access::False);
}

#[test]
fn whatever_else_the_makers_of_such_tools_sign_is_one_too() {
    for (name, signer, expected) in [
        ("fsreader.exe", "Freedom Scientific Inc.", Access::Yes),
        ("snova.exe", "Dolphin Computer Access Ltd", Access::Yes),
        ("anything.exe", "Tobii AB", Access::Yes),
        ("anything.exe", "Tobiison AB", Access::No),
        ("powerpdf.exe", "Nuance Communications, Inc.", Access::No),
        ("notepad.exe", "Microsoft Corporation", Access::No),
    ] {
        let answer = check(System::Windows, &named(name), signed(Signer::By(signer)));
        assert_eq!(answer, expected, "{name} {signer}");
    }
}

/// As their makers sign them.
#[test]
fn dictation_programs_are_never_named() {
    let on_mac = |name, id, team| {
        let program = Named {
            bundle_id: Some(id),
            ..named(name)
        };
        check(System::Mac, &program, signed(Signer::By(team)))
    };
    for (name, id, team) in [
        ("Wispr Flow", "com.electron.wispr-flow", "C9VQZ78H85"),
        (
            "Wispr Flow Helper",
            "com.electron.wispr-flow.accessibility-mac-app",
            "C9VQZ78H85",
        ),
        ("superwhisper", "com.superduper.superwhisper", "XDP69BYUP9"),
        ("VoiceInk", "com.prakashjoshipax.VoiceInk", "V6J6A3VWY2"),
        ("MacWhisper", "com.goodsnooze.MacWhisper", "8Q7TMPA46J"),
    ] {
        assert_eq!(on_mac(name, id, team), Access::Yes, "{name}");
    }
    let other = on_mac("Wispr Flow", "com.electron.wispr-flow", "ABCDE12345");
    assert_eq!(other, Access::False);
    for (name, signer) in [
        ("Wispr Flow.exe", "Wispr AI, Inc."),
        ("superwhisper.exe", "SuperUltra, Inc."),
    ] {
        let answer = check(System::Windows, &named(name), signed(Signer::By(signer)));
        assert_eq!(answer, Access::Yes, "{name}");
    }
}

#[test]
fn a_part_of_windows_lies_in_a_folder_of_windows() {
    for (path, expected) in [
        (r"C:\Windows\System32\Magnify.exe", Access::Yes),
        (r"\\?\D:\WINDOWS\system32\magnify.exe", Access::Yes),
        (r"C:\Users\a\Magnify.exe", Access::False),
        (r"C:\Windows\..\Users\a\Magnify.exe", Access::False),
    ] {
        let proof = Proof {
            signer: Signer::By("Microsoft Windows"),
            path: Some(path),
        };
        let answer = check(System::Windows, &named("Magnify.exe"), proof);
        assert_eq!(answer, expected, "{path}");
    }
}

#[test]
fn on_linux_the_file_counts_and_not_what_a_window_says() {
    let chrome = at("/opt/google/chrome/chrome");
    let both = Named {
        names: vec!["orca", "chrome"],
        ..Default::default()
    };
    assert_eq!(check(System::Linux, &both, chrome), Access::No);
    for (path, expected) in [
        ("/var/lib/flatpak/app/x/files/bin/orca", Access::Yes),
        (
            "/home/a/.local/share/flatpak/app/x/bin/orca",
            Access::Perhaps,
        ),
        ("/usr/local/bin/orca", Access::Perhaps),
        ("/home/a/talon/talon", Access::Perhaps),
        ("/usr/bin/../../home/a/orca", Access::False),
    ] {
        let answer = check(System::Linux, &named("x"), at(path));
        assert_eq!(answer, expected, "{path}");
    }
}

#[test]
fn no_tool_is_on_the_list_of_programs() {
    for tool in TOOLS {
        for system in SYSTEMS {
            for name in names_on(tool, system) {
                for maker in tool.makers.iter().map(Some).chain([None]) {
                    let program = Named {
                        names: vec![name],
                        maker: maker.copied(),
                        second_sign: true,
                        ..Default::default()
                    };
                    let found = list::find(system, &program).map(|listed| listed.key);
                    assert_eq!(found, None, "{name}");
                }
            }
        }
        for id in tool.mac_ids {
            let program = Named {
                bundle_id: Some(id),
                ..Default::default()
            };
            assert!(list::find(System::Mac, &program).is_none(), "{id}");
        }
    }
}
