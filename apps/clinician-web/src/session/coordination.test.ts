import { afterEach, expect, it, vi } from "vitest";
import { openSessionChannel } from "./coordination";

afterEach(() => vi.unstubAllGlobals());

it("signals repeated locks without identifiers when BroadcastChannel is unavailable and unsubscribes on close", () => {
  const target = new EventTarget();
  vi.stubGlobal("window", target);
  vi.stubGlobal("BroadcastChannel", undefined);
  const notify = (key: string, newValue: string | null) =>
    target.dispatchEvent(Object.assign(new Event("storage"), { key, newValue }));
  const storage = { setItem: vi.fn(notify), removeItem: vi.fn((key: string) => notify(key, null)) };
  vi.stubGlobal("localStorage", storage);
  const receive = vi.fn();
  const channel = openSessionChannel(receive);
  notify("glanis.pendingLogout", "ended");
  notify("glanis.session", "unrecognized");
  channel.post({ type: "ended" });
  channel.post({ type: "ended" });
  channel.post({ type: "signed-in" });
  channel.close();
  notify("glanis.session", "ended");
  expect(receive.mock.calls).toEqual([[{ type: "ended" }], [{ type: "ended" }], [{ type: "signed-in" }]]);
  expect(storage.setItem.mock.calls.map(([, v]) => v)).toEqual(["ended", "ended", "signed-in"]);
  expect(storage.removeItem).toHaveBeenCalledTimes(3);
});
