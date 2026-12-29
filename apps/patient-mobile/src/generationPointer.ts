import * as Data from "effect/Data";

export interface GenerationPointer {
  readonly seq: number;
  readonly generationId: string;
  readonly slotIndex: 0 | 1;
}

interface PointerRead {
  readonly pointer: GenerationPointer | null;
  readonly hadReadError: boolean;
  /** Slots whose file exists but holds no valid pointer (a torn write). */
  readonly malformedSlots?: readonly (0 | 1)[];
}

interface PointerStore {
  read(): Promise<PointerRead>;
  stage(next: GenerationPointer): Promise<() => Promise<void>>;
  /** Deletes a slot's file. Called only for a slot that held no valid pointer. */
  clear(slotIndex: 0 | 1): Promise<void>;
}

/** The move may have committed. Neither generation can safely be discarded or used until a fresh unlock. */
export class UncertainPublication extends Data.TaggedError("UncertainPublication")<{ readonly message: string }> {
  constructor() {
    super({
      message: "Could not verify which wallet is active. Both copies were preserved. Unlock again to check the wallet.",
    });
  }
}

/** Called under the custody queue. Publication succeeds only when a clean A/B read selects the staged generation. */
export async function publishGeneration(
  store: PointerStore,
  generationId: string,
  previousId: string | undefined,
): Promise<void> {
  const { pointer: current, hadReadError, malformedSlots = [] } = await store.read();
  // An explicit restore can replace a known torn slot. Never treat an I/O error as an empty slot.
  if ((hadReadError && malformedSlots.length === 0) || current?.generationId !== previousId) {
    throw new Error("Could not confirm the current wallet. Unlock again before restoring.");
  }
  const seq = (current?.seq ?? 0) + 1;
  const slotIndex = malformedSlots[0] ?? (current?.slotIndex === 0 ? 1 : 0);
  // Both slots torn: the other one holds no pointer, but would fail every clean read until cleared.
  const tornOther = malformedSlots.filter((slot) => slot !== slotIndex);
  const move = await store.stage({ seq, generationId, slotIndex });
  // Android can finish copying and then fail to unlink the temporary file. Conversely,
  // a reported success can leave a short write. Read back in both cases.
  await move().catch(() => undefined);
  const selected = (result: PointerRead | undefined) =>
    result?.pointer?.generationId === generationId &&
    result.pointer.seq === seq &&
    result.pointer.slotIndex === slotIndex;
  let result = await store.read().catch(() => undefined);
  if (tornOther.length > 0) {
    // Clear the other torn slot only once the new pointer reads back as selected: two missing
    // slots would read as a clean first launch, and that must never happen.
    const onlyTornOtherLeft = (result?.malformedSlots ?? []).every((slot) => tornOther.includes(slot));
    if (!selected(result) || !onlyTornOtherLeft) throw new UncertainPublication();
    for (const slot of tornOther) await store.clear(slot).catch(() => undefined);
    result = await store.read().catch(() => undefined);
  }
  if (!result || result.hadReadError || !selected(result)) throw new UncertainPublication();
}
