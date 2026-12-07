import { describe, expect, it } from "vitest";

import {
  generateKeypair,
  KeyNotSharedError,
  MAX_RECORD_ID,
  MemoryRecordStore,
  MissingEncryptionKeyError,
  newRecordId,
  prepareRecord,
  readRecord,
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

describe("record ids", () => {
  it("are random, prefixed and within the contract limit", () => {
    const a = newRecordId("Lab Result!");
    expect(a).toMatch(/^labresult-[0-9a-f]{16}$/);
    expect(a).not.toBe(newRecordId("Lab Result!"));
    expect(newRecordId("x".repeat(200)).length).toBeLessThanOrEqual(MAX_RECORD_ID);
    expect(newRecordId("")).toMatch(/^rec-/);
  });
});

describe("record flows", () => {
  it("prepare -> on-chain -> read, verified", async () => {
    const { chain, store, patient } = world();
    const { id, hash } = await prepareRecord({
      reader: chain,
      store,
      prefix: "upload",
      body: { title: "Allergies", text: "penicillin" },
      readers: [patient.account],
    });
    chain.addRecord(id, hash, patient.account, [patient.account]);
    const r = await readRecord({ reader: chain, store, id, account: patient.account, keypair: patient.kp });
    expect(r.body).toEqual({ title: "Allergies", text: "penicillin" });
    expect(r.verified).toBe(true);
  });

  it("refuses to share with an account that has no published key", async () => {
    const { chain, store, patient } = world();
    await expect(
      prepareRecord({ reader: chain, store, prefix: "x", body: 1, readers: [patient.account, "GNOKEY"] }),
    ).rejects.toBeInstanceOf(MissingEncryptionKeyError);
  });

  it("grant on-chain, then syncShares gives the new viewer a key", async () => {
    const { chain, store, patient, gp } = world();
    const { id, hash } = await prepareRecord({ reader: chain, store, prefix: "lab", body: { hb: 13.1 }, readers: [patient.account] });
    chain.addRecord(id, hash, patient.account, [patient.account]);

    chain.grant(id, gp.account);
    await expect(readRecord({ reader: chain, store, id, account: gp.account, keypair: gp.kp })).rejects.toBeInstanceOf(
      KeyNotSharedError,
    );

    expect(await syncShares({ reader: chain, store, account: patient.account, keypair: patient.kp })).toBe(1);
    const r = await readRecord({ reader: chain, store, id, account: gp.account, keypair: gp.kp });
    expect(r.body).toEqual({ hb: 13.1 });

    // nothing left to share
    expect(await syncShares({ reader: chain, store, account: patient.account, keypair: patient.kp })).toBe(0);
  });

  it("syncShares pages through every record", async () => {
    const { chain, store, patient, gp } = world();
    for (let i = 0; i < 7; i++) {
      const { id, hash } = await prepareRecord({ reader: chain, store, prefix: "r", body: i, readers: [patient.account] });
      chain.addRecord(id, hash, patient.account, [patient.account]);
      chain.grant(id, gp.account);
    }
    expect(await syncShares({ reader: chain, store, account: patient.account, keypair: patient.kp, pageSize: 3 })).toBe(7);
  });

  it("only the patient's own records are re-shared", async () => {
    const { chain, store, patient, gp } = world();
    // a record where the gp is patient and our patient merely a viewer
    const { id, hash } = await prepareRecord({
      reader: chain,
      store,
      prefix: "other",
      body: 1,
      readers: [gp.account, patient.account],
    });
    chain.addRecord(id, hash, gp.account, [gp.account, patient.account]);
    chain.publish("GTHIRD", generateKeypair());
    chain.grant(id, "GTHIRD");
    expect(await syncShares({ reader: chain, store, account: patient.account, keypair: patient.kp })).toBe(0);
  });
});
