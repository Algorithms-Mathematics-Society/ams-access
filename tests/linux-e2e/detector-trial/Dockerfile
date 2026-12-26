# A web view of one version of Ubuntu, and nothing else. Built by trial.py, which also
# hands over the folders `scripts` and `docker`.
ARG UBUNTU=22.04
FROM ubuntu:${UBUNTU} AS build
ENV DEBIAN_FRONTEND=noninteractive
ARG WEBKIT=
COPY --from=scripts ci-apt-update.sh /usr/local/lib/
COPY --from=docker webkit-version.sh /usr/local/lib/
RUN sh /usr/local/lib/webkit-version.sh "${WEBKIT}"
RUN sh /usr/local/lib/ci-apt-update.sh \
 && apt-get install -y --no-install-recommends gcc libc6-dev pkg-config libwebkit2gtk-4.1-dev
COPY viewer.c watch.c /tmp/
RUN gcc -Wall -Werror -O2 -o /tmp/viewer /tmp/viewer.c $(pkg-config --cflags --libs webkit2gtk-4.1) \
 && gcc -Wall -Werror -O2 -shared -fPIC -o /tmp/watch.so /tmp/watch.c -ldl -lrt

FROM ubuntu:${UBUNTU}
ENV DEBIAN_FRONTEND=noninteractive
ARG WEBKIT=
COPY --from=scripts ci-apt-update.sh /usr/local/lib/
COPY --from=docker webkit-version.sh /usr/local/lib/
RUN sh /usr/local/lib/webkit-version.sh "${WEBKIT}"
RUN sh /usr/local/lib/ci-apt-update.sh \
 && apt-get install -y --no-install-recommends libwebkit2gtk-4.1-0 xvfb xauth dbus python3 procps
COPY --from=build /tmp/viewer /tmp/watch.so /opt/trial/
COPY inside.py /opt/trial/
ENTRYPOINT ["python3", "/opt/trial/inside.py"]
