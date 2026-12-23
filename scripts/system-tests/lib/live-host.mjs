import { lookup } from "node:dns/promises";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, run } from "./process.mjs";
import { startStandInApi } from "./stand-in-api.mjs";

/** The address compiled into every release build. */
export const API_HOST = "api.amsaccess.com";
const HOSTS_LINE = `127.0.0.1 ${API_HOST}`;

/**
 * Put the stand-in server where the app looks for the live one, for this
 * machine only: a hosts entry, and a certificate from a throwaway authority.
 * The app under test stays exactly the build that ships, and nothing it does
 * can reach the live server.
 */
export async function replaceLiveApi({ version, defer }) {
  const redirect = process.platform === "win32" ? windowsRedirect : macRedirect;
  const tls = await throwawayCertificate();
  const undo = await redirect(tls.authorityFile);
  defer("give the exam server's name back", undo);
  const { address } = await lookup(API_HOST, { family: 4 });
  expect(address === "127.0.0.1", `${API_HOST} still leads to ${address}, not to this machine`);

  const api = await startStandInApi({ port: 443, tls, version });
  defer("stop the stand-in server", api.close);
  return api;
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
    key: readFileSync(file("leaf.key")),
    cert: readFileSync(file("leaf.pem")),
  };
}

async function macRedirect(authorityFile) {
  const sudo = (...args) => run("sudo", ["-n", ...args]);
  const hosts = readFileSync("/etc/hosts", "utf8");
  const setHosts = async (text) => {
    await run("sudo", ["-n", "/usr/bin/tee", "/etc/hosts"], { input: text });
    await sudo("/usr/bin/dscacheutil", "-flushcache");
  };
  await setHosts(`${hosts.trimEnd()}\n${HOSTS_LINE}\n`);
  // Changing trust settings asks at the screen, even as root, unless allowed first.
  await sudo("security", "authorizationdb", "write", "com.apple.trust-settings.admin", "allow");
  await sudo(
    ...["security", "add-trusted-cert", "-d", "-r", "trustRoot"],
    ...["-k", "/Library/Keychains/System.keychain", authorityFile]
  );
  return async () => {
    await setHosts(hosts);
    await sudo("security", "remove-trusted-cert", "-d", authorityFile);
  };
}

async function windowsRedirect(authorityFile) {
  const hostsFile = path.join(process.env.SystemRoot, "System32", "drivers", "etc", "hosts");
  const hosts = readFileSync(hostsFile);
  appendFileSync(hostsFile, `\r\n${HOSTS_LINE}\r\n`);
  await run("ipconfig", ["/flushdns"]);
  await run("certutil", ["-addstore", "-f", "Root", authorityFile]);
  return async () => {
    writeFileSync(hostsFile, hosts);
    await run("certutil", ["-delstore", "Root", "AMS system test authority"]);
  };
}
