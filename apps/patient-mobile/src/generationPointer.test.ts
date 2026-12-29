import { describe, expect, it, vi } from "vite-plus/test";
import { type GenerationPointer, publishGeneration, UncertainPublication } from "./generationPointer";

const current = { generationId: "old", seq: 4, slotIndex: 1 } as const;
const next = { generationId: "new", seq: 5, slotIndex: 0 } as const;
const clean = (pointer: GenerationPointer | null) => ({ pointer, hadReadError: false });
const clear = async () => {};

describe("wallet generation publication", () => {
  it("accepts an Android copy followed by a failed unlink only after verifying the active slot", async () => {
    const read = vi.fn().mockResolvedValueOnce(clean(current)).mockResolvedValueOnce(clean(next));
    const stage = vi.fn(async () => async () => {
      throw new Error("unlink failed");
    });
    await publishGeneration({ read, stage, clear }, "new", "old");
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
    await expect(
      publishGeneration({ read, stage: async () => async () => {}, clear }, "new", "old"),
    ).rejects.toBeInstanceOf(UncertainPublication);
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
          clear,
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
      .mockResolvedValueOnce({ pointer: current, hadReadError: true, malformedSlots: [0] })
      .mockResolvedValueOnce(clean(next));
    const clearSlot = vi.fn(clear);
    await publishGeneration({ read, stage, clear: clearSlot }, "new", "old");
    expect(stage).toHaveBeenCalledWith(next);
    expect(clearSlot).not.toHaveBeenCalled();
  });

  it("restores over two torn slots, clearing the second only after the new pointer reads back", async () => {
    const restored = { generationId: "new", seq: 1, slotIndex: 0 } as const;
    const events: string[] = [];
    const read = vi
      .fn()
      .mockResolvedValueOnce({ pointer: null, hadReadError: true, malformedSlots: [0, 1] })
      .mockResolvedValueOnce({ pointer: restored, hadReadError: true, malformedSlots: [1] })
      .mockResolvedValueOnce(clean(restored));
    const stage = vi.fn(async () => async () => {
      events.push("move");
    });
    const clearSlot = vi.fn(async (slot: 0 | 1) => {
      events.push(`clear ${slot} after ${read.mock.calls.length} reads`);
    });
    await publishGeneration({ read, stage, clear: clearSlot }, "new", undefined);
    expect(stage).toHaveBeenCalledWith(restored);
    expect(events).toEqual(["move", "clear 1 after 2 reads"]);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it.each([
    { pointer: null, hadReadError: true, malformedSlots: [0, 1] },
    { pointer: { generationId: "new", seq: 1, slotIndex: 1 }, hadReadError: true, malformedSlots: [0] },
  ])("keeps both torn slots when the restored pointer does not read back %o", async (readback) => {
    const read = vi
      .fn()
      .mockResolvedValueOnce({ pointer: null, hadReadError: true, malformedSlots: [0, 1] })
      .mockResolvedValueOnce(readback);
    const clearSlot = vi.fn(clear);
    await expect(
      publishGeneration({ read, stage: async () => async () => {}, clear: clearSlot }, "new", undefined),
    ).rejects.toBeInstanceOf(UncertainPublication);
    expect(clearSlot).not.toHaveBeenCalled();
  });

  it("never stages over an unreadable or unexpectedly replaced generation", async () => {
    const stage = vi.fn();
    for (const result of [{ pointer: current, hadReadError: true }, clean(next)]) {
      await expect(publishGeneration({ read: async () => result, stage, clear }, "new", "old")).rejects.toThrow(
        /confirm/,
      );
    }
    expect(stage).not.toHaveBeenCalled();
  });
});
