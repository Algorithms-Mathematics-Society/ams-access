"""One way to wait: for a stated condition, with a message that names it."""

import time


class NeverHappened(AssertionError):
    pass


class Hopeless(Exception):
    """What is waited for has ended, so waiting longer cannot help."""


def until(probe, what, seconds=20, every=0.1):
    """Return the first truthy result of `probe`, or fail naming `what`.

    An exception from the probe counts as "not yet" and is shown on failure.
    """
    deadline = time.monotonic() + seconds
    last = None
    while True:
        try:
            last = probe()
            if last:
                return last
        except Hopeless:
            raise
        except Exception as error:  # noqa: BLE001 - reported below, never dropped
            last = error
        if time.monotonic() >= deadline:
            raise NeverHappened(f"Waited {seconds}s for {what}. Last seen: {last!r}")
        time.sleep(every)
