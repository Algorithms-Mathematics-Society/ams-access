import assert from "node:assert/strict";
import https from "node:https";
import { readFileSync } from "node:fs";
import test from "node:test";
import { API_HOST, throwawayCertificate } from "./live-host.mjs";
import { startStandInApi } from "./stand-in-api.mjs";

test("answers what the launch screen asks, over TLS a client can verify", async () => {
  const tls = await throwawayCertificate();
  const api = await startStandInApi({ port: 0, tls, version: "7.8.9" });
  try {
    const { status, body } = await get(api.port, "/client/version", tls.authorityFile);
    assert.equal(status, 200);
    assert.equal(JSON.parse(body).latest, "7.8.9");
    assert.equal((await get(api.port, "/contests", tls.authorityFile)).status, 404);
    assert.equal(api.asked("/client/version"), true);
    assert.equal(api.asked("/client/version", Date.now() + 1), false);
    assert.equal(api.asked("/login"), false);
  } finally {
    await api.close();
  }
});

test("lets the app's page read the answer", async () => {
  const api = await startStandInApi({ port: 0, version: "7.8.9" });
  try {
    const response = await fetch(`http://127.0.0.1:${api.port}/client/version`, {
      method: "OPTIONS",
      headers: { origin: "tauri://localhost", "access-control-request-headers": "authorization" },
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), "tauri://localhost");
    assert.equal(response.headers.get("access-control-allow-headers"), "authorization");
  } finally {
    await api.close();
  }
});

function get(port, path, authorityFile) {
  const options = {
    ...{ host: "127.0.0.1", port, path, servername: API_HOST, ca: readFileSync(authorityFile) },
    headers: { host: API_HOST },
  };
  return new Promise((resolve, reject) => {
    https
      .get(options, (response) => {
        let body = "";
        response.setEncoding("utf8").on("data", (text) => (body += text));
        response.on("end", () => resolve({ status: response.statusCode, body }));
      })
      .on("error", reject);
  });
}
