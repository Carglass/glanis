import { describe, expect, it } from "vite-plus/test";
import { base64urlEncode, utf8Encode } from "./encoding";
import { decodeIntakeCard, encodeIntakeCard, INTAKE_CARD_PREFIX } from "./intake";

describe("intake card", () => {
  it("round-trips what the patient chose to share, and nothing else", () => {
    const text = encodeIntakeCard({
      displayName: " Maya Lindqvist ",
      birthDate: "1988-04-12",
      phone: "",
      email: "maya@example.org",
    });
    expect(text.startsWith(INTAKE_CARD_PREFIX)).toBe(true);
    expect(decodeIntakeCard(`  ${text}\n`)).toEqual({
      displayName: "Maya Lindqvist",
      birthDate: "1988-04-12",
      email: "maya@example.org",
    });
  });

  it("rejects text that is not a card", () => {
    expect(decodeIntakeCard("Maya Lindqvist")).toBeNull();
    expect(decodeIntakeCard(`${INTAKE_CARD_PREFIX}not-json`)).toBeNull();
    const bad = (value: unknown) => `${INTAKE_CARD_PREFIX}${base64urlEncode(utf8Encode(JSON.stringify(value)))}`;
    expect(decodeIntakeCard(bad({ displayName: "Maya", birthDate: "12/04/1988" }))).toBeNull();
    expect(decodeIntakeCard(bad({ displayName: "Maya", birthDate: "1988-04-12", subject: "x" }))).toBeNull();
  });
});
