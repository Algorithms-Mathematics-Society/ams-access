"""What the candidate does on the screen, in the words the screen uses."""

import time

from e2e import lab
from e2e.waiting import NeverHappened, until

EDITOR = "//*[contains(@class,'cm-content')]"
# Buttons that move setup on, in the order to prefer them. The lab
# camera shows no face, so the candidate takes the way the app offers for that.
ONWARD = (
    "Begin setup",
    "Continue",
    "Continue and ask for an invigilator review",
    "Continue with warning",
)


def enter_code(page):
    page.fill("//input[@id='login-email']", lab.CANDIDATE_EMAIL)
    page.press_button("Send code")
    page.fill("//input[@id='login-code']", lab.SIGN_IN_CODE)
    page.press_button("Sign in")


def sign_in(page):
    enter_code(page)
    until(lambda: "/home" in page.url(), "the home screen", 30)
    page.sees("Lab Round")


def sign_in_with_slip(page):
    """What a hall falls back to when the mail with the code does not arrive."""
    page.press_button("Use a login ID and password instead")
    page.fill("//input[@id='login-id']", lab.LOGIN_ID)
    page.fill("//input[@id='login-password']", lab.PASSWORD)
    page.press_button("Sign in")
    until(lambda: "/home" in page.url(), "the home screen", 30)
    page.sees("Lab Round")


def enter_contest(page, button="Enter Contest"):
    page.press_button(button, 30)
    until(lambda: "/session/onboarding" in page.url(), "device setup", 30)


def walk_through_setup(page, seconds=240, on_heading=lambda heading: None):
    """Follow setup to the contest. Returns the headings met and buttons used."""
    seen = []

    def read_headings():
        for heading in page.run(
            "return [...document.querySelectorAll('h1,h2')].map((h) => h.innerText.trim())"
        ):
            if heading and heading not in seen:
                seen.append(heading)
                on_heading(heading)

    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if "/session/contest" in page.url():
            return seen
        read_headings()
        for label in ONWARD:
            if page.has_button(label):
                read_headings()  # The button may be the next screen's.
                page.press_button(label)
                seen.append(f"[{label}]")
                break
        time.sleep(0.3)
    raise NeverHappened(f"Setup did not reach the contest in {seconds}s. Seen: {seen}")


def open_problem(page, title):
    page.click(f"//*[@aria-label='Contest questions']//*[self::button][contains(@aria-label, '{title}')]")


def write_code(page, code):
    page.click(EDITOR)
    page.press("Control", "a")
    page.press("Backspace")
    page.type(code)


def code_on_screen(page):
    return page.run("return document.querySelector('.cm-content')?.innerText ?? ''")
