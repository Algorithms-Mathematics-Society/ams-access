"""A small window that no window manager controls and that comes back on top, like
those of programs made for hidden help. It ends with SIGTERM."""

import ctypes
import time

x = ctypes.CDLL("libX11.so.6")
x.XOpenDisplay.restype = ctypes.c_void_p
x.XDefaultRootWindow.restype = x.XCreateSimpleWindow.restype = ctypes.c_ulong


class Attributes(ctypes.Structure):
    _fields_ = [
        *((name, ctypes.c_ulong) for name in ("back_pixmap", "back", "border_pixmap", "border")),
        *((name, ctypes.c_int) for name in ("bit_gravity", "win_gravity", "backing_store")),
        *((name, ctypes.c_ulong) for name in ("backing_planes", "backing_pixel")),
        ("save_under", ctypes.c_int),
        *((name, ctypes.c_long) for name in ("event_mask", "do_not_propagate_mask")),
        ("override_redirect", ctypes.c_int),
        *((name, ctypes.c_ulong) for name in ("colormap", "cursor")),
    ]


OVERRIDE_REDIRECT = 1 << 9
display = ctypes.c_void_p(x.XOpenDisplay(None))
root = ctypes.c_ulong(x.XDefaultRootWindow(display))
window = ctypes.c_ulong(x.XCreateSimpleWindow(display, root, 300, 300, 400, 200, 0, 0, 0xFFFFFF))
x.XChangeWindowAttributes(
    display, window, ctypes.c_ulong(OVERRIDE_REDIRECT), ctypes.byref(Attributes(override_redirect=1))
)
x.XMapRaised(display, window)
while True:
    x.XRaiseWindow(display, window)
    x.XSync(display, 0)
    time.sleep(0.1)
