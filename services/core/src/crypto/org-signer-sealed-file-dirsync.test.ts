import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrganizationId } from "@glanis/domain";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { coreCrypto } from "./node";
import { makeOrgSignerSealedFile } from "./org-signer-sealed-file";

// Fails the directory open that makes a keyfile rename durable, while `failDirectoryOf` names that directory.
const fault = vi.hoisted(() => ({ failDirectoryOf: undefined as string | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const openSync = ((path: Parameters<typeof actual.openSync>[0], ...rest: unknown[]) => {
    if (fault.failDirectoryOf !== undefined && path === fault.failDirectoryOf && rest[0] === "r") {
      throw Object.assign(new Error("EIO: injected directory sync failure"), { code: "EIO" });
    }
    return (actual.openSync as (...a: unknown[]) => number)(path, ...rest);
  }) as typeof actual.openSync;
  return { ...actual, default: { ...actual, openSync }, openSync };
});

const dirs: string[] = [];
afterEach(() => {
  fault.failDirectoryOf = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("OrgSignerSealedFile directory sync", () => {
  it("keeps a failed directory sync pending, so an idempotent retry cannot report success before it lands", async () => {
    const dir = mkdtempSync(join(tmpdir(), "glanis-dirsync-"));
    dirs.push(dir);
    const path = join(dir, "org-keys.sealed.json");
    const orgId = OrganizationId.make("org-dirsync");
    const signer = await Effect.runPromise(
      makeOrgSignerSealedFile(coreCrypto, {
        path,
        kekSource: { mode: "raw-kek", kek: new Uint8Array(32).fill(7) },
      }),
    );

    fault.failDirectoryOf = dir;
    const first = await Effect.runPromiseExit(signer.createKey(orgId, "2026-06-01T09:00:00.000Z"));
    expect(first._tag).toBe("Failure");
    // The rename landed: the file and the signer agree on the new key.
    expect(JSON.parse(readFileSync(path, "utf8")).keys).toHaveLength(1);

    // While the sync still fails, the retry fails too instead of returning the existing key.
    const retry = await Effect.runPromiseExit(signer.createKey(orgId, "2026-06-01T09:00:00.000Z"));
    expect(retry._tag).toBe("Failure");

    fault.failDirectoryOf = undefined;
    const key = await Effect.runPromise(signer.createKey(orgId, "2026-06-01T09:00:00.000Z"));

    // The same holds for a revocation: the retry is refused until the sync succeeds.
    fault.failDirectoryOf = dir;
    const revoke = () => Effect.runPromiseExit(signer.revoke(orgId, key.keyId, "2026-06-02T09:00:00.000Z"));
    expect((await revoke())._tag).toBe("Failure");
    expect(JSON.parse(readFileSync(path, "utf8")).keys[0].status).toBe("revoked");
    expect((await revoke())._tag).toBe("Failure");
    fault.failDirectoryOf = undefined;
    const done = await revoke();
    expect(done._tag === "Success" && done.value.status).toBe("revoked");
  });
});
