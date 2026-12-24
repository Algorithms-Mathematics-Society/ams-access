// Checks a Tauri update signature with nothing but Node.
//
// Tauri signs with minisign: a base64 text file that holds one signature over
// the file and a second one over the first signature plus a comment line. The
// Tauri command line 2.12.0 and later writes the app version into that comment,
// so the version is covered by the key too.
//
// Read-only on purpose: this file can check a signature and cannot make one.

import { createPublicKey, verify } from "node:crypto";

const KEY_LENGTH = 2 + 8 + 32;
const SIGNATURE_LENGTH = 2 + 8 + 64;
const COMMENT = "trusted comment: ";

/** Base64 as the app reads it. Node alone would skip characters it does not know. */
function strictBase64(text, what) {
  const bytes = Buffer.from(text, "base64");
  if (text === "" || bytes.toString("base64") !== text) throw new Error(`${what} is not base64`);
  return bytes;
}

/** Reads the public key in the form `tauri.conf.json` holds it. */
export function parsePublicKey(text) {
  const box = strictBase64(text.trim(), "the public key").toString("utf8").trimEnd().split("\n");
  if (box.length !== 2) throw new Error("the public key is not a minisign public key");
  const raw = strictBase64(box[1].trim(), "the public key");
  if (raw.length !== KEY_LENGTH || raw.subarray(0, 2).toString("latin1") !== "Ed") {
    throw new Error("the public key is not a minisign public key");
  }
  return {
    id: raw.subarray(2, 10),
    key: createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: raw.subarray(10).toString("base64url") },
      format: "jwk",
    }),
  };
}

/**
 * Checks `signatureText` (the content of a `.sig` file) against the BLAKE2b-512
 * digest of a file, and returns the version it was signed for.
 */
export function signedVersion(digest, signatureText, publicKey) {
  const lines = strictBase64(signatureText.trim(), "the signature")
    .toString("utf8")
    .trimEnd()
    .split("\n");
  if (lines.length !== 4 || !lines[2].startsWith(COMMENT)) {
    throw new Error("the signature is not a minisign signature");
  }
  const raw = strictBase64(lines[1], "the signature");
  // "ED" means the hash of the file was signed. The older "Ed" form is refused:
  // no supported tool writes it.
  if (raw.length !== SIGNATURE_LENGTH || raw.subarray(0, 2).toString("latin1") !== "ED") {
    throw new Error("the signature is not a minisign signature");
  }
  if (!raw.subarray(2, 10).equals(publicKey.id)) {
    throw new Error("the signature was made with a different key");
  }
  const signature = raw.subarray(10);
  if (!verify(null, digest, publicKey.key, signature)) {
    throw new Error("the signature does not fit the file");
  }
  const comment = lines[2].slice(COMMENT.length);
  const commentSignature = strictBase64(lines[3], "the signature");
  if (
    commentSignature.length !== 64 ||
    !verify(null, Buffer.concat([signature, Buffer.from(comment)]), publicKey.key, commentSignature)
  ) {
    throw new Error("the signed comment was changed");
  }
  const versions = comment
    .split("\t")
    .filter((field) => field.startsWith("version:"))
    .map((field) => field.slice("version:".length));
  if (versions.length !== 1) throw new Error("the signature does not carry one version");
  return versions[0];
}
