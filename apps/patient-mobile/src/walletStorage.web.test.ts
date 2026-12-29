import { makeCryptoNoble, utf8Encode } from "@glanis/domain";
import { recoveryBackupRequired } from "@glanis/patient-core";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { createWalletCustody } from "./walletStorage.web";

afterEach(() => vi.unstubAllGlobals());

it("reports a rotation committed during lock once on unlock, and accepts only the saved new code", async () => {
  let doc: string | null = null;
  let onWrite: (() => void) | undefined;
  vi.stubGlobal("localStorage", {
    getItem: () => doc,
    setItem: (_key: string, value: string) => {
      doc = value;
      onWrite?.();
    },
  });
  const crypto = makeCryptoNoble();
  const custody = createWalletCustody({
    argon2: {
      name: "test",
      derive: async (secret, salt, params) => crypto.hkdf(secret, salt, utf8Encode("test"), params.length),
    },
  });
  const first = await custody.unlock();
  const setup = await first.prepareRecovery();
  await setup.commit();
  const rotation = await first.prepareRecovery();
  let locked: Promise<void> | undefined;
  onWrite = () => {
    onWrite = undefined;
    locked = first.lock();
  };
  await rotation.commit();
  await locked;
  expect(first.wallet.isClosed).toBe(true);
  await expect(custody.unlockWithRecoveryCode(setup.recoveryCode)).rejects.toThrow();
  const second = await custody.unlockWithRecoveryCode(rotation.recoveryCode);
  expect(second.recoveryActivated).toBe(true);
  expect(recoveryBackupRequired(second.wallet.meta)).toBe(true);
  await second.lock();
  const third = await custody.unlock();
  expect(third.recoveryActivated).toBe(false);
  await third.lock();
});
