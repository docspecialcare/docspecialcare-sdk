import { describe, expect, it, vi } from "vitest";

import {
  generateKeypair,
  KeyNotSharedError,
  MemoryRecordStore,
  MissingEncryptionKeyError,
  prepareRecord,
  readRecord,
  seal,
  syncShares,
} from "../src/index.js";
import { FakeChain } from "./fake-chain.js";

function world() {
  const chain = new FakeChain();
  const store = new MemoryRecordStore();
  const patient = { account: "GPATIENT", kp: generateKeypair() };
  const gp = { account: "GGP", kp: generateKeypair() };
  chain.publish(patient.account, patient.kp);
  chain.publish(gp.account, gp.kp);
  return { chain, store, patient, gp };
}

describe("syncShares edge cases", () => {
  it("skips a viewer without a published key and shares on a later run after they publish", async () => {
    const { chain, store, patient } = world();
    const viewer = { account: "GLATEVIEWER", kp: generateKeypair() };
    const body = { note: "Follow-up visit" };

    const { id, hash } = await prepareRecord({
      reader: chain,
      store,
      prefix: "note",
      body,
      readers: [patient.account],
    });
    chain.addRecord(id, hash, patient.account, [patient.account]);
    chain.grant(id, viewer.account);

    // Viewer has not published an encryption key yet
    expect(await syncShares({ reader: chain, store, account: patient.account, keypair: patient.kp })).toBe(0);
    await expect(
      readRecord({ reader: chain, store, id, account: viewer.account, keypair: viewer.kp }),
    ).rejects.toBeInstanceOf(KeyNotSharedError);

    // After the viewer publishes their key, the next run shares it
    chain.publish(viewer.account, viewer.kp);
    expect(await syncShares({ reader: chain, store, account: patient.account, keypair: patient.kp })).toBe(1);

    const r = await readRecord({ reader: chain, store, id, account: viewer.account, keypair: viewer.kp });
    expect(r.body).toEqual(body);
    expect(r.verified).toBe(true);
  });

  it("skips records where the patient's own stored view has no key", async () => {
    const { chain, store, patient, gp } = world();
    const other = { account: "GOTHER", kp: generateKeypair() };
    chain.publish(other.account, other.kp);

    // Record stored only for gp (patient has no wrapped key in store)
    const { id, hash } = await prepareRecord({
      reader: chain,
      store,
      prefix: "nokey",
      body: { x: 1 },
      readers: [gp.account],
    });
    chain.addRecord(id, hash, patient.account, [patient.account, gp.account]);
    chain.grant(id, other.account);

    expect(await syncShares({ reader: chain, store, account: patient.account, keypair: patient.kp })).toBe(0);
    await expect(
      readRecord({ reader: chain, store, id, account: other.account, keypair: other.kp }),
    ).rejects.toBeInstanceOf(KeyNotSharedError);
  });
});

describe("readRecord edge cases", () => {
  it("rejects with a 'not found in storage' message when the record id is missing from the store", async () => {
    const { chain, store, patient } = world();
    await expect(
      readRecord({ reader: chain, store, id: "missing-1", account: patient.account, keypair: patient.kp }),
    ).rejects.toThrow("Record missing-1 not found in storage");
  });

  it("resolves with verified: false and chain: null when getRecord returns null", async () => {
    const { chain, store, patient } = world();
    const body = { note: "off-chain only" };
    const { id } = await prepareRecord({
      reader: chain,
      store,
      prefix: "offchain",
      body,
      readers: [patient.account],
    });

    const r = await readRecord({ reader: chain, store, id, account: patient.account, keypair: patient.kp });
    expect(r.body).toEqual(body);
    expect(r.verified).toBe(false);
    expect(r.chain).toBeNull();
  });

  it("resolves with verified: false when the on-chain content_hash belongs to another record", async () => {
    const { chain, store, patient } = world();
    const first = await prepareRecord({
      reader: chain,
      store,
      prefix: "first",
      body: { title: "First" },
      readers: [patient.account],
    });
    const second = await prepareRecord({
      reader: chain,
      store,
      prefix: "second",
      body: { title: "Second" },
      readers: [patient.account],
    });

    // Store first's id on-chain with second's content_hash
    chain.addRecord(first.id, second.hash, patient.account, [patient.account]);

    const r = await readRecord({
      reader: chain,
      store,
      id: first.id,
      account: patient.account,
      keypair: patient.kp,
    });
    expect(r.body).toEqual({ title: "First" });
    expect(r.verified).toBe(false);
    expect(r.chain?.id).toBe(first.id);
  });
});

describe("prepareRecord edge cases", () => {
  it("rejects without calling store.put when a reader has no published key", async () => {
    const { chain, store, patient } = world();
    const putSpy = vi.spyOn(store, "put");

    await expect(
      prepareRecord({
        reader: chain,
        store,
        prefix: "lab",
        body: { hb: 14.0 },
        readers: [patient.account, "GNOKEY"],
      }),
    ).rejects.toBeInstanceOf(MissingEncryptionKeyError);

    expect(putSpy).not.toHaveBeenCalled();
  });

  it("de-duplicates readers and calls getEncryptionKey once per unique account", async () => {
    const { chain, store, patient, gp } = world();
    const getKeySpy = vi.spyOn(chain, "getEncryptionKey");

    await prepareRecord({
      reader: chain,
      store,
      prefix: "dedup",
      body: { ok: true },
      readers: [patient.account, patient.account, gp.account],
    });

    expect(getKeySpy).toHaveBeenCalledTimes(2);
    expect(getKeySpy).toHaveBeenCalledWith(patient.account);
    expect(getKeySpy).toHaveBeenCalledWith(gp.account);
  });
});

describe("MemoryRecordStore edge cases", () => {
  it("throws when put is called with an existing id", async () => {
    const store = new MemoryRecordStore();
    const kp = generateKeypair();
    const { sealed } = await seal({ test: true }, { GPATIENT: kp.publicKey });

    await store.put("rec-1", sealed);
    await expect(store.put("rec-1", sealed)).rejects.toThrow("Record rec-1 already exists");
  });

  it("throws when putKey is called for an unknown id", async () => {
    const store = new MemoryRecordStore();
    const kp = generateKeypair();
    const { sealed } = await seal({ test: true }, { GPATIENT: kp.publicKey });

    await expect(store.putKey("rec-unknown", "GPATIENT", sealed.keys["GPATIENT"]!)).rejects.toThrow(
      "Record rec-unknown not found",
    );
  });
});
