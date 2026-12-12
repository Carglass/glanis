import { describe, expect, it, vi } from "vitest";
import { type GenerationPointer, publishGeneration, UncertainPublication } from "./generationPointer";

const current = { generationId: "old", seq: 4, slotIndex: 1 } as const;
const next = { generationId: "new", seq: 5, slotIndex: 0 } as const;
const clean = (pointer: GenerationPointer | null) => ({ pointer, hadReadError: false });

describe("wallet generation publication", () => {
  it("accepts an Android copy followed by a failed unlink only after verifying the active slot", async () => {
    const read = vi.fn().mockResolvedValueOnce(clean(current)).mockResolvedValueOnce(clean(next));
    const stage = vi.fn(async () => async () => {
      throw new Error("unlink failed");
    });
    await publishGeneration({ read, stage }, "new", "old");
    expect(stage).toHaveBeenCalledWith(next);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each([
    clean(null),
    clean(current),
    clean({ ...next, seq: 6 }),
    clean({ ...next, slotIndex: 1 }),
    { pointer: next, hadReadError: true },
  ])("rejects a successful move with uncertain readback %o", async (result) => {
    const read = vi.fn().mockResolvedValueOnce(clean(current)).mockResolvedValueOnce(result);
    await expect(publishGeneration({ read, stage: async () => async () => {} }, "new", "old")).rejects.toBeInstanceOf(
      UncertainPublication,
    );
  });

  it("also preserves a first launch when the move and readback both fail", async () => {
    const read = vi.fn().mockResolvedValueOnce(clean(null)).mockRejectedValueOnce(new Error("unreadable"));
    await expect(
      publishGeneration(
        {
          read,
          stage: async () => async () => {
            throw new Error("move failed");
          },
        },
        "new",
        undefined,
      ),
    ).rejects.toBeInstanceOf(UncertainPublication);
  });

  it("repairs the inactive slot after a short write without overwriting the surviving pointer", async () => {
    const stage = vi.fn(async () => async () => {});
    const read = vi
      .fn()
      .mockResolvedValueOnce({ pointer: current, hadReadError: true, malformedSlot: 0 })
      .mockResolvedValueOnce(clean(next));
    await publishGeneration({ read, stage }, "new", "old");
    expect(stage).toHaveBeenCalledWith(next);
  });

  it("never stages over an unreadable or unexpectedly replaced generation", async () => {
    const stage = vi.fn();
    for (const result of [{ pointer: current, hadReadError: true }, clean(next)]) {
      await expect(publishGeneration({ read: async () => result, stage }, "new", "old")).rejects.toThrow(/confirm/);
    }
    expect(stage).not.toHaveBeenCalled();
  });
});
