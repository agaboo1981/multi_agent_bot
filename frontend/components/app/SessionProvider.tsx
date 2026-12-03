"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { getSession, signOut as clearSignIn, type MockSession } from "@/lib/api/session";

type SessionContextValue = {
  session: MockSession | null;
  loading: boolean;
  signOut: () => void;
};

const SessionContext = createContext<SessionContextValue>({
  session: null,
  loading: true,
  signOut: () => {},
});

export function SessionProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [state, setState] = useState<{ session: MockSession | null; loading: boolean }>({
    session: null,
    loading: true,
  });

  useEffect(() => {
    const onChange = () => setState({ session: getSession(), loading: false });
    const id = window.setTimeout(onChange, 0);
    window.addEventListener("noa:session", onChange);
    return () => {
      window.clearTimeout(id);
      window.removeEventListener("noa:session", onChange);
    };
  }, []);

  const signOut = useCallback(() => {
    clearSignIn();
    setState({ session: null, loading: false });
    router.replace("/sign-in");
  }, [router]);

  const value = useMemo(
    () => ({ session: state.session, loading: state.loading, signOut }),
    [state, signOut]
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  return useContext(SessionContext);
}
