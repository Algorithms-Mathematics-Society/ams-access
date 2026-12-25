"""The app asks the exam server which version is current."""

import time

from e2e import candidate, desktop, lab, network
from e2e.waiting import until
from scenarios.exam import CODE, finish, reach_contest, saved_source

OFFER = ("update available", "update now", "download page")


def offered(page):
    text = page.text().casefold()
    return [words for words in OFFER if words in text]


def offered_at_the_next_start(bench, version):
    """The app offers a newer version to somebody who is signed in and has no contest
    now. During one it says nothing."""
    network.exam_server(latest_version=version, started_hours_ago=48)
    page = bench.open_app()
    candidate.sign_in(page)
    desktop.close_app()
    page = bench.open_app()
    page.sees(lab.CANDIDATE_NAME, 30)
    end = time.monotonic() + 15
    while not offered(page) and time.monotonic() < end:
        time.sleep(0.5)
    return offered(page)


def nothing_is_offered(bench, version, package):
    """From the first screen to the end of the exam."""
    desktop.install_package(package)
    name = f"{version}, {package.suffix}"
    with bench.step(f"{name}: without a contest nothing is offered"):
        shown = offered_at_the_next_start(bench, version)
        assert not shown, shown
        checked = bench.page.invoke("update_check")
        print("       the updater:", checked)
        # The .deb is only pointed to the download page. The AppImage could replace itself.
        reason = "up_to_date" if package.suffix == ".AppImage" else "unsupported_package"
        assert checked["ok"]["reason"] == reason, checked
        desktop.close_app()
    with bench.step(f"{name}: sign-in and home before a contest have no offer"):
        bench.begin()
        network.exam_server(latest_version=version)
        desktop.install_package(package)
        page = bench.open_app()
        assert not offered(page), offered(page)
        candidate.sign_in(page)
        assert not offered(page), offered(page)
    with bench.step(f"{name}: setup and the exam go their way"):
        reach_contest(bench, page)
        candidate.write_code(page, CODE)
        until(lambda: saved_source() == CODE, "the draft on the exam server", 45)
        assert not offered(page), offered(page)
        finish(page)
        assert not offered(page), offered(page)
        desktop.close_app()


def next_to_this_version(step):
    """The version of the package, or one before (-1) or after it (1)."""
    major, minor, patch = map(int, desktop.package_version().split("."))
    return f"{major + min(step, 0)}.{minor + max(step, 0)}.{patch}"


def scenario_older_version_is_not_offered(bench):
    nothing_is_offered(bench, next_to_this_version(-1), bench.package)


def scenario_same_version_is_not_offered(bench):
    nothing_is_offered(bench, next_to_this_version(0), bench.package.with_name("ams-access.AppImage"))


def scenario_newer_version_is_offered(bench):
    """Shows that the two scenarios above would see an offer."""
    with bench.step("without a contest it is offered"):
        shown = offered_at_the_next_start(bench, next_to_this_version(1))
        assert shown, "no offer"
        print("       the offer:", shown, bench.page.invoke("update_status"))
