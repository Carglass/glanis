import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { ClientContext, clinicianClient, publicClient } from "./api";
import { PatientChart } from "./PatientChart";
import { PatientList } from "./PatientList";

const TOKEN_KEY = "glanis.clinician.token";

function readToken(): string | null {
  try {
    return sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function App() {
  const [token, setToken] = useState<string | null>(readToken);
  const signIn = (t: string | null) => {
    try {
      if (t) sessionStorage.setItem(TOKEN_KEY, t);
      else sessionStorage.removeItem(TOKEN_KEY);
    } catch {}
    setToken(t);
  };
  const client = useMemo(() => (token ? clinicianClient(token) : null), [token]);
  if (!client) return <SignIn onSignIn={signIn} />;
  return (
    <ClientContext.Provider value={client}>
      <Workspace onSignOut={() => signIn(null)} />
    </ClientContext.Provider>
  );
}

function SignIn({ onSignIn }: { onSignIn: (token: string) => void }) {
  const dev = useQuery({ queryKey: ["dev-clinicians"], queryFn: () => publicClient.call("devClinicians") });
  const [token, setToken] = useState("");
  return (
    <main className="signin">
      <div className="signin-card">
        <div className="brand">
          <span className="brand-mark" aria-hidden />
          Glanis
        </div>
        <h1>Clinician sign-in</h1>
        {dev.data && dev.data.clinicians.length > 0 && (
          <>
            <p className="muted">Development node — choose a seeded account:</p>
            <ul className="account-list">
              {dev.data.clinicians.map((c) => (
                <li key={c.token}>
                  <button type="button" onClick={() => onSignIn(c.token)}>
                    <strong>{c.displayName}</strong>
                    <span>{c.organizationName}</span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (token) onSignIn(token);
          }}
        >
          <label>
            API token
            <input value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" />
          </label>
          <button className="primary" type="submit" disabled={!token}>
            Sign in
          </button>
        </form>
      </div>
    </main>
  );
}

function Workspace({ onSignOut }: { onSignOut: () => void }) {
  const [subject, setSubject] = useState<string | null>(null);
  return (
    <div className="workspace">
      <PatientList selected={subject} onSelect={setSubject} onSignOut={onSignOut} />
      <main className="main">
        {subject ? (
          <PatientChart subject={subject} />
        ) : (
          <div className="empty">Select a patient, or register a new one.</div>
        )}
      </main>
    </div>
  );
}
