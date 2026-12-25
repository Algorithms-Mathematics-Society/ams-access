"""What a candidate, or bad luck, does with the app. See e2e/suite.py."""


def needs_ubuntu(version):
    """The scenario shows nothing in an older container, so it does not run there."""

    def mark(function):
        function.needs_ubuntu = version
        return function

    return mark
