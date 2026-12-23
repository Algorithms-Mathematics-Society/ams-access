import http from "node:http";
import https from "node:https";

/**
 * A local stand-in for the exam server, for the calls the app makes before
 * anyone signs in. It records every request, which is the evidence that the
 * app's page is alive, and answers 404 to anything it does not know.
 */
export async function startStandInApi({ port, tls, version }) {
  const requests = [];
  const answer = (request, response) => {
    const { pathname } = new URL(request.url, "http://stand-in");
    requests.push({
      at: Date.now(),
      method: request.method,
      path: pathname,
      userAgent: request.headers["user-agent"] ?? "",
      origin: request.headers.origin ?? "",
    });
    response.setHeader("access-control-allow-origin", request.headers.origin ?? "*");
    response.setHeader("access-control-allow-methods", "GET, POST, PUT, OPTIONS");
    response.setHeader(
      "access-control-allow-headers",
      request.headers["access-control-request-headers"] ?? "*"
    );
    if (request.method === "OPTIONS") return response.writeHead(204).end();
    const known = {
      "/client/version": {
        minimum: "1.0.0", // Older releases are started too, and must not be turned away.
        latest: version,
        download_url: "https://amsaccess.com/download",
        email_sign_in: false,
      },
    }[pathname];
    response
      .writeHead(known ? 200 : 404, { "content-type": "application/json" })
      .end(JSON.stringify(known ?? { detail: "not part of the stand-in server" }));
  };
  const server = tls ? https.createServer(tls, answer) : http.createServer(answer);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    port: server.address().port,
    requests,
    asked: (path, since = 0) => requests.some((one) => one.path === path && one.at >= since),
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
