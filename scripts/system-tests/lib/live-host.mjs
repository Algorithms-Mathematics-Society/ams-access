import { lookup } from "node:dns/promises";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { macRedirect } from "../macos/redirect.mjs";
import { expect, run, until } from "./process.mjs";
import { startStandInApi } from "./stand-in-api.mjs";

/** The address compiled into every release build. */
export const API_HOST = "api.amsaccess.com";

/**
 * Put the stand-in server where the app looks for the live one, for this
 * machine only: a hosts entry, and a certificate from a throwaway authority.
 * The app under test stays exactly the build that ships, and nothing it does
 * can reach the live server.
 *
 * On macOS the result's `trust` says how the system came to trust that
 * authority, or that it does not: then every other part still works, but no
 * request of the app arrives. `serve` starts another server than the stand-in,
 * such as the one of room/exam-server.mjs.
 */
export async function replaceLiveApi({ version, defer, serve = startStandInApi }) {
  const windows = process.platform === "win32";
  const tls = await throwawayCertificate();
  const trust = await (windows ? windowsRedirect : macRedirect)({ host: API_HOST, tls, defer });
  await until("the exam server's name leads to this machine", nameLeadsHere);

  // Without root, macOS gives out a port below 1024 only for all addresses at once.
  const host = windows ? "127.0.0.1" : "0.0.0.0";
  const api = await serve({ port: 443, host, tls, version });
  defer("stop the stand-in server", api.close);
  await askByName(tls.authorityFile);
  return Object.assign(api, { trust });
}

/** Whether a program that asks for the exam server gets to this machine. Throws if not. */
export async function nameLeadsHere() {
  const { address } = await lookup(API_HOST, { family: 4 });
  expect(address === "127.0.0.1", `${API_HOST} still leads to ${address}, not to this machine`);
  return true;
}

/** Ask the stand-in the way the app does, but with the authority given by hand. */
function askByName(authorityFile) {
  const options = { ca: readFileSync(authorityFile), timeout: 10_000, agent: false };
  return new Promise((resolve, reject) => {
    https
      .get(`https://${API_HOST}/self-test`, options, (response) => {
        response.resume();
        resolve();
      })
      .on("timeout", function () {
        this.destroy(new Error("the stand-in server does not answer under the exam server's name"));
      })
      .on("error", reject);
  });
}

/** A certificate authority that lives for one job, and one certificate from it. */
export async function throwawayCertificate() {
  const dir = mkdtempSync(path.join(tmpdir(), "ams-stand-in-"));
  const file = (name) => path.join(dir, name);
  const openssl = (...args) => run("openssl", args, { timeoutMs: 30_000 });
  writeFileSync(
    file("leaf.cnf"),
    [
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature,keyEncipherment",
      "extendedKeyUsage=serverAuth",
      `subjectAltName=DNS:${API_HOST}`,
    ].join("\n")
  );
  writeFileSync(
    file("authority.cnf"),
    [
      "[req]",
      "distinguished_name=name",
      "x509_extensions=authority",
      "prompt=no",
      "[name]",
      "CN=AMS system test authority",
      "[authority]",
      "basicConstraints=critical,CA:TRUE",
      "keyUsage=critical,keyCertSign,cRLSign",
      "subjectKeyIdentifier=hash",
    ].join("\n")
  );
  await openssl(
    ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "2"],
    ...["-config", file("authority.cnf")],
    ...["-keyout", file("authority.key"), "-out", file("authority.pem")]
  );
  await openssl(
    ...["req", "-newkey", "rsa:2048", "-nodes", "-sha256", "-config", file("authority.cnf")],
    ...["-subj", `/CN=${API_HOST}`, "-keyout", file("leaf.key"), "-out", file("leaf.csr")]
  );
  await openssl(
    ...["x509", "-req", "-sha256", "-days", "2", "-in", file("leaf.csr")],
    ...["-CA", file("authority.pem"), "-CAkey", file("authority.key"), "-CAcreateserial"],
    ...["-extfile", file("leaf.cnf"), "-out", file("leaf.pem")]
  );
  return {
    authorityFile: file("authority.pem"),
    certificateFile: file("leaf.pem"),
    key: readFileSync(file("leaf.key")),
    cert: readFileSync(file("leaf.pem")),
  };
}

async function windowsRedirect({ tls: { authorityFile }, defer }) {
  const hostsFile = path.join(process.env.SystemRoot, "System32", "drivers", "etc", "hosts");
  const hosts = readFileSync(hostsFile);
  defer("give the exam server's name back", () => writeFileSync(hostsFile, hosts));
  appendFileSync(hostsFile, `\r\n127.0.0.1 ${API_HOST}\r\n`);
  await run("ipconfig", ["/flushdns"]);
  await run("certutil", ["-addstore", "-f", "Root", authorityFile]);
  defer("stop trusting the test authority", () =>
    run("certutil", ["-delstore", "Root", "AMS system test authority"])
  );
}
