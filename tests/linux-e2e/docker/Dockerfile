# `build` compiles the package candidates install. `desktop` is a clean desktop
# without a compiler, also for scripts/system-tests/linux. `run` adds what drives the
# package in the lab. `gnome` is the desktop of scripts/system-tests/gnome-overview.
#
# Built by docker/image.sh, which also hands over the folder `scripts`.
ARG UBUNTU=22.04

FROM ubuntu:${UBUNTU} AS build
ENV DEBIAN_FRONTEND=noninteractive
# Goes on with the other mirror when one stalls.
COPY --from=scripts ci-apt-update.sh /usr/local/lib/
# The same list as "Install Linux system deps" in .github/workflows/ci.yml.
RUN sh /usr/local/lib/ci-apt-update.sh && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl file git pkg-config rsync xz-utils \
      libgtk-3-dev libwebkit2gtk-4.1-dev librsvg2-dev libunwind-dev \
      libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev libgstreamer-plugins-bad1.0-dev \
      gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-plugins-bad \
      gstreamer1.0-nice gstreamer1.0-pulseaudio gstreamer1.0-tools \
      libnss3 patchelf libxdo-dev libssl-dev libayatana-appindicator3-dev \
      clang cmake libclang-dev \
 && ln -sf nss/libsoftokn3.so /usr/lib/x86_64-linux-gnu/libsoftokn3.so \
 && ln -sf nss/libfreeblpriv3.so /usr/lib/x86_64-linux-gnu/libfreeblpriv3.so
ARG NODE=24.11.1
RUN curl -fsSL "https://nodejs.org/dist/v${NODE}/node-v${NODE}-linux-x64.tar.xz" \
      | tar -xJ -C /usr/local --strip-components=1 \
 && npm install -g pnpm@10.30.3
# As in the workflows, which scripts/workflow-rules.test.mjs compares.
ARG RUST=1.101.0
ENV RUSTUP_HOME=/opt/rustup PATH=/opt/cargo/bin:$PATH
RUN curl -fsSL https://sh.rustup.rs \
      | CARGO_HOME=/opt/cargo sh -s -- -y --profile minimal --default-toolchain "${RUST}" --no-modify-path \
 && CARGO_HOME=/opt/cargo cargo install tauri-driver --version 2.0.6 --locked --jobs 4 \
 && chmod -R a+rwX /opt/cargo /opt/rustup
# release.yml installs recommended packages too, so the released AppImage carries this
# one. With it WebKit hands camera frames to the graphics driver instead of copying them.
RUN apt-get install -y --no-install-recommends gstreamer1.0-gl
COPY stand_ins/*.c /tmp/
# GLib 2.72: the AppImage from 22.04 has to load the camera in a newer container too.
RUN mkdir /opt/lab-camera /opt/lab-gsettings \
 && gcc -Wall -Werror -shared -fPIC -o /opt/lab-camera/libgstlabcamera.so \
      -DGLIB_VERSION_MIN_REQUIRED=GLIB_VERSION_2_72 -DGLIB_VERSION_MAX_ALLOWED=GLIB_VERSION_2_72 \
      /tmp/labcamera.c /tmp/labdmabuf.c \
      $(pkg-config --cflags --libs gstreamer-video-1.0 gstreamer-allocators-1.0) \
 && gcc -Wall -Werror -O2 -static -o /opt/lab-gsettings/gsettings /tmp/gsettings-client.c \
 && gcc -Wall -Werror -O2 -o /opt/lab-gsettings/gsettings-server /tmp/gsettings-server.c \
      $(pkg-config --cflags --libs gio-unix-2.0)

FROM ubuntu:${UBUNTU} AS desktop
ENV DEBIAN_FRONTEND=noninteractive
ARG WEBKIT=
ARG MESA=
COPY --from=scripts ci-apt-update.sh /usr/local/lib/
COPY docker/webkit-version.sh /usr/local/lib/
RUN sh /usr/local/lib/webkit-version.sh "${WEBKIT}" "${MESA}"
# First block: what the .deb depends on, so the sealed container can install it
# with no mirror. Second block: the virtual desktop and the test tools.
RUN sh /usr/local/lib/ci-apt-update.sh && apt-get install -y --no-install-recommends \
      libwebkit2gtk-4.1-0 libgtk-3-0 libglib2.0-bin ca-certificates xdotool wmctrl xinput procps \
      policykit-1 iptables kmod gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
      gstreamer1.0-plugins-bad gstreamer1.0-nice gstreamer1.0-pulseaudio libnice10 \
 && apt-get install -y --no-install-recommends \
      webkit2gtk-driver xvfb xauth dbus-x11 openbox imagemagick x11-utils x11-xserver-utils \
      gsettings-desktop-schemas dconf-gsettings-backend dconf-cli gnome-settings-daemon-common \
      mutter-common gnome-shell-common epiphany-browser xclip fonts-dejavu-core pulseaudio pulseaudio-utils \
      dnsmasq-base iproute2 openssl python3 sudo libglib2.0-bin strace
# From 24.04 on, polkit reads the lab's .pkla rule only with a package of its own,
# and the image already has an account with the candidate's number.
RUN if apt-cache show polkitd-pkla >/dev/null 2>&1; then apt-get install -y polkitd-pkla; fi \
 && if id ubuntu >/dev/null 2>&1; then userdel --remove ubuntu; fi \
 && useradd --create-home --uid 1000 candidate

FROM desktop AS run
COPY --from=build /opt/cargo/bin/tauri-driver /usr/local/bin/tauri-driver
COPY --from=build /opt/lab-camera /opt/lab-camera
COPY --from=build /opt/lab-gsettings /opt/lab-gsettings

# To look into a page that stands still, see e2e/still.py: a debugger, the names of
# WebKit's functions, and the GL sink ready to be installed without a network.
FROM run AS still
RUN apt-get install -y --no-install-recommends gdb ubuntu-dbgsym-keyring \
 && . /etc/os-release \
 && printf 'deb http://ddebs.ubuntu.com %s main\ndeb http://ddebs.ubuntu.com %s-updates main\n' \
      "$VERSION_CODENAME" "$VERSION_CODENAME" >/etc/apt/sources.list.d/ddebs.list \
 && apt-get update \
 && { apt-get install -y --no-install-recommends libwebkit2gtk-4.1-0-dbgsym libjavascriptcoregtk-4.1-0-dbgsym \
      || echo "No names of functions: the archive has none yet for this version of WebKit."; } \
 && apt-get install -y --download-only --no-install-recommends gstreamer1.0-gl

FROM desktop AS gnome
# With Ubuntu's own dock and theme, as candidates have it.
RUN apt-get install -y --no-install-recommends \
      gnome-shell gnome-shell-extension-ubuntu-dock yaru-theme-gnome-shell \
      xwayland python3-gi gir1.2-gtk-3.0 dbus-user-session
