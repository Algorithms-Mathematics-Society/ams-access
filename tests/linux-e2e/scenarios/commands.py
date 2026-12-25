"""Which native commands the page can reach: all of the app's, and of Tauri's
own exactly those that capabilities/main.json grants."""

import json

from e2e import desktop
from e2e.waiting import until

# These end or replace the process, so they are used in other scenarios.
ENDS_THE_APP = {"relaunch_app"}


def answer_kind(answer):
    """Refusals are what matters here; values differ from computer to computer."""
    if "ok" in answer:
        return "answers"
    reason = str(answer["error"])
    if "not allowed by ACL" in reason:
        return "forbidden"
    if "not found" in reason and "ommand" in reason:
        return "missing"
    if "invalid args" in reason:
        return "wants arguments"
    return "refuses"


def granted(manifests, capability):
    """Tauri commands behind the permissions a capability names, sets included."""

    def commands(plugin, permission):
        manifest = manifests[plugin]
        if permission == "default":
            members = manifest["default_permission"]["permissions"]
        elif permission in manifest["permission_sets"]:
            members = manifest["permission_sets"][permission]["permissions"]
        else:
            allowed = manifest["permissions"][permission]["commands"]["allow"]
            return {f"plugin:{plugin.removeprefix('core:')}|{command}" for command in allowed}
        return set().union(*(resolve(plugin, member) for member in members))

    def resolve(plugin, permission):
        if permission.startswith("core:"):
            plugin, _, permission = permission.rpartition(":")
        return commands(plugin, permission)

    return set().union(*(resolve("core", name) for name in capability["permissions"]))


def scenario_what_the_page_can_reach(bench):
    built = bench.package.parent
    with bench.step("the app is open"):
        page = bench.open_app()
        page.sees("Enter the email you registered with")

    own = (built / "commands.txt").read_text().split()
    kinds = {name: answer_kind(page.invoke(name)) for name in own if name not in ENDS_THE_APP}
    wrong = {name: kind for name, kind in kinds.items() if kind in ("forbidden", "missing")}
    bench.check(f"all {len(kinds)} commands of the app answer", wrong, {})
    bench.observe("own commands", kinds)
    page.invoke("unlock_desktop")

    manifests = json.loads((built / "acl-manifests.json").read_text())
    capability = json.loads((built / "main.json").read_text())
    every = {
        f"plugin:{plugin.removeprefix('core:')}|{command}"
        for plugin, manifest in manifests.items()
        for permission in manifest["permissions"].values()
        for command in permission["commands"]["allow"]
    }
    # A number is no valid value for any argument, so an allowed command is
    # recognised without being carried out.
    nonsense = dict.fromkeys(("label", "value", "rid", "event", "id", "options", "path", "handler"), -1)
    reachable = {name for name in every if answer_kind(page.invoke(name, **nonsense)) != "forbidden"}
    expected = granted(manifests, capability) & every
    bench.check("Tauri's own commands: nothing beyond the capability", sorted(reachable - expected), [])
    bench.check("Tauri's own commands: nothing missing", sorted(expected - reachable), [])
    bench.observe("Tauri commands the page can reach", sorted(reachable))
    bench.check("the page is still alive", page.invoke("is_lockdown_engaged"), {"ok": False})


def scenario_the_app_can_reopen_itself(bench):
    with bench.step("the app is open"):
        page = bench.open_app()
        page.sees("Enter the email you registered with")
        first = desktop.app_pids()
    with bench.step("it closes and opens again by itself"):
        # A moment later, so that WebDriver has its answer before the app is gone.
        page.run("setTimeout(() => window.__TAURI__.core.invoke('relaunch_app'), 500)")
        until(lambda: desktop.app_pids() not in ([], first), "another process", 30)
        until(lambda: desktop.app_window(), "its window", 30)
