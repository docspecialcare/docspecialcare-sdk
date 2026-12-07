import { describe, expect, it } from "vitest";

import {
  DecryptionError,
  demoKeypair,
  exportSecret,
  fromBase64,
  generateKeypair,
  importSecret,
  keyDerivationMessage,
  keypairFromSignature,
  loadOrCreateKeypair,
  MemoryKeyStore,
  open,
  openMessage,
  rewrap,
  seal,
  sealMessage,
  sha256,
  signatureBytes,
  toBase64,
  toHex,
  videoRoomName,
} from "../src/index.js";

const PATIENT = "GPATIENT";
const DOCTOR = "GDOCTOR";

describe("record sealing", () => {
  it("round-trips for every recipient and verifies the hash", async () => {
    const patient = generateKeypair();
    const doctor = generateKeypair();
    const body = { note: "BP 120/80", tags: ["routine"], n: 3 };
    const { sealed, hash } = await seal(body, { [PATIENT]: patient.publicKey, [DOCTOR]: doctor.publicKey });

    expect(Object.keys(sealed.keys).sort()).toEqual([DOCTOR, PATIENT]);
    expect(hash).toEqual(await sha256(fromBase64(sealed.ciphertext)));
    // The plaintext must not appear in the ciphertext bytes. (Checking the base64
    // string for "BP" was flaky: random base64 contains it ~2% of the time.)
    const ct = Buffer.from(fromBase64(sealed.ciphertext));
    expect(ct.includes(Buffer.from("BP 120/80"))).toBe(false);

    for (const [acc, kp] of [[PATIENT, patient], [DOCTOR, doctor]] as const) {
      const r = await open({ ciphertext: sealed.ciphertext, nonce: sealed.nonce, key: sealed.keys[acc]! }, kp, hash);
      expect(r.body).toEqual(body);
      expect(r.verified).toBe(true);
    }
  });

  it("rejects a reader who was not a recipient", async () => {
    const patient = generateKeypair();
    const stranger = generateKeypair();
    const { sealed } = await seal("x", { [PATIENT]: patient.publicKey });
    await expect(
      open({ ciphertext: sealed.ciphertext, nonce: sealed.nonce, key: sealed.keys[PATIENT]! }, stranger),
    ).rejects.toBeInstanceOf(DecryptionError);
  });

  it("flags ciphertext that does not match the on-chain hash", async () => {
    const kp = generateKeypair();
    const a = await seal("a", { [PATIENT]: kp.publicKey });
    const b = await seal("b", { [PATIENT]: kp.publicKey });
    const r = await open({ ciphertext: a.sealed.ciphertext, nonce: a.sealed.nonce, key: a.sealed.keys[PATIENT]! }, kp, b.hash);
    expect(r.verified).toBe(false);
  });

  it("detects tampered ciphertext", async () => {
    const kp = generateKeypair();
    const { sealed } = await seal({ secret: 1 }, { [PATIENT]: kp.publicKey });
    const ct = fromBase64(sealed.ciphertext);
    ct[ct.length - 1]! ^= 1;
    await expect(
      open({ ciphertext: toBase64(ct), nonce: sealed.nonce, key: sealed.keys[PATIENT]! }, kp),
    ).rejects.toBeInstanceOf(DecryptionError);
  });

  it("rewraps a key for a new reader", async () => {
    const patient = generateKeypair();
    const gp = generateKeypair();
    const { sealed } = await seal({ lab: "ok" }, { [PATIENT]: patient.publicKey });
    const gpKey = rewrap(sealed.keys[PATIENT]!, patient, gp.publicKey);
    const r = await open({ ciphertext: sealed.ciphertext, nonce: sealed.nonce, key: gpKey }, gp);
    expect(r.body).toEqual({ lab: "ok" });
  });
});

describe("keys", () => {
  it("derives the same key from the same wallet signature", async () => {
    const sig = new Uint8Array(64).fill(7);
    const a = await keypairFromSignature(sig);
    const b = await keypairFromSignature(sig);
    expect(toHex(a.publicKey)).toBe(toHex(b.publicKey));
    const c = await keypairFromSignature(new Uint8Array(64).fill(8));
    expect(toHex(c.publicKey)).not.toBe(toHex(a.publicKey));
    await expect(keypairFromSignature(new Uint8Array(10))).rejects.toThrow();
  });

  it("accepts wallet signatures as base64, hex or bytes", () => {
    const sig = new Uint8Array(64).map((_, i) => i);
    expect(signatureBytes(toBase64(sig))).toEqual(sig);
    expect(signatureBytes(toHex(sig))).toEqual(sig);
    expect(signatureBytes(sig)).toEqual(sig);
    expect(() => signatureBytes(null)).toThrow();
    expect(() => signatureBytes(toBase64(new Uint8Array(10)))).toThrow();
  });

  it("binds the derivation message to account and contract", () => {
    const m = keyDerivationMessage("GABC", "CXYZ");
    expect(m).toContain("GABC");
    expect(m).toContain("CXYZ");
    expect(m).toMatch(/does not move funds/);
  });

  it("exports and imports secrets", () => {
    const kp = generateKeypair();
    expect(toHex(importSecret(exportSecret(kp)).publicKey)).toBe(toHex(kp.publicKey));
  });

  it("creates a key once and reloads it", async () => {
    const store = new MemoryKeyStore();
    const a = await loadOrCreateKeypair(PATIENT, store);
    const b = await loadOrCreateKeypair(PATIENT, store);
    expect(toHex(a.secretKey)).toBe(toHex(b.secretKey));
  });

  it("demo keys are deterministic per label", async () => {
    expect(toHex((await demoKeypair("gp")).publicKey)).toBe(toHex((await demoKeypair("gp")).publicKey));
    expect(toHex((await demoKeypair("gp")).publicKey)).not.toBe(toHex((await demoKeypair("lab")).publicKey));
  });
});

describe("chat and video", () => {
  it("only the two parties can read a message", () => {
    const p = generateKeypair();
    const d = generateKeypair();
    const m = sealMessage("hello doctor", p, d.publicKey);
    expect(openMessage(m, d, p.publicKey)).toBe("hello doctor");
    expect(openMessage(m, generateKeypair(), p.publicKey)).toBeNull();
  });

  it("both sides derive the same private room name", async () => {
    const p = generateKeypair();
    const d = generateKeypair();
    const a = await videoRoomName(7n, p, d.publicKey);
    expect(a).toBe(await videoRoomName(7, d, p.publicKey));
    expect(a).not.toBe(await videoRoomName(8n, p, d.publicKey));
    expect(a).toMatch(/^DocSpecialCare-[0-9a-f]{32}$/);
  });
});
