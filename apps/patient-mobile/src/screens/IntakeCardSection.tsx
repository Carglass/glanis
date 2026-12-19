import { encodeIntakeCard } from "@glanis/domain";
import { useState } from "react";
import { Text, TextInput } from "react-native";
import { Button, Card, Muted, s } from "../ui";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Registering at a new clinic: the patient writes the details they choose to share once, and hands
 * the clinic the resulting intake card (read out, shown or pasted). Nothing is sent or stored, and
 * the card names no other clinic, so each clinic still holds its own, unlinkable registration.
 */
export function IntakeCardSection() {
  const [displayName, setDisplayName] = useState("");
  const [birthDate, setBirthDate] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [card, setCard] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const edit = (set: (v: string) => void) => (v: string) => {
    set(v);
    setCard(null);
    setError(null);
  };
  const field = (label: string, value: string, set: (v: string) => void, extra: object = {}) => (
    <TextInput
      style={s.input}
      value={value}
      onChangeText={edit(set)}
      placeholder={label}
      accessibilityLabel={label}
      autoCorrect={false}
      {...extra}
    />
  );
  return (
    <Card>
      <Text style={s.title}>New clinic?</Text>
      <Muted>
        Each clinic registers you separately. Make an intake card with the details you want to share, give it to the
        front desk, then link this app with the code they issue. Only what you type here goes on the card.
      </Muted>
      {field("Full name", displayName, setDisplayName, { maxLength: 200 })}
      {field("Date of birth (YYYY-MM-DD)", birthDate, setBirthDate, {
        keyboardType: "numbers-and-punctuation",
        maxLength: 10,
      })}
      {field("Phone (optional)", phone, setPhone, { keyboardType: "phone-pad", maxLength: 40 })}
      {field("Email (optional)", email, setEmail, {
        keyboardType: "email-address",
        autoCapitalize: "none",
        maxLength: 254,
      })}
      <Button
        label="Make intake card"
        disabled={!displayName.trim() || !birthDate.trim()}
        onPress={() => {
          if (!ISO_DATE_RE.test(birthDate.trim())) return setError("Enter the date of birth as YYYY-MM-DD.");
          try {
            setCard(encodeIntakeCard({ displayName, birthDate: birthDate.trim(), phone, email }));
          } catch {
            setError("Check the details: a real date of birth, and a name, phone and email that are not too long.");
          }
        }}
      />
      {error && <Muted>{error}</Muted>}
      {card && (
        <>
          <Muted>Give the front desk this intake card:</Muted>
          <Text selectable accessibilityLabel="Intake card" style={[s.body, { fontFamily: "monospace" }]}>
            {card}
          </Text>
        </>
      )}
    </Card>
  );
}
