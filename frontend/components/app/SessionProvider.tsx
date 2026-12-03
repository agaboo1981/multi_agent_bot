"use client";

import { useAuth, useClerk } from "@clerk/nextjs";
import { usePathname, useRouter } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import type { TokenGetter } from "@/lib/api/client";
import { api, ApiError, type AuthMeResponse } from "@/lib/api/milestone";

export type AppSession = AuthMeResponse;

type SessionContextValue = {
  session: AppSession | null;
  loading: boolean;
  error: ApiError | null;
  getToken: TokenGetter;
  signOut: () => Promise<void>;
  refresh: () => Promise<void>;
};

const noopToken: TokenGetter = async () => null;

const SessionContext = createContext<SessionContextValue>({
  session: null,
  loading: true,
  error: null,
  getToken: noopToken,
  signOut: async () => {},
  refresh: async () => {},
});

export function SessionProvider({ children }: { children: React.ReactNode }) {
  const { isLoaded, isSignedIn, getToken: clerkGetToken } = useAuth();
  const { signOut: clerkSignOut } = useClerk();
  const router = useRouter();
  const pathname = usePathname();

  const [session, setSession] = useState<AppSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | null>(null);

  const getToken: TokenGetter = useCallback(
    async (options) => {
      if (!isLoaded) return null;
      return clerkGetToken(options);
    },
    [isLoaded, clerkGetToken]
  );

  const signOut = useCallback(async () => {
    setSession(null);
    await clerkSignOut({ redirectUrl: "/sign-in" });
  }, [clerkSignOut]);

  const refresh = useCallback(async () => {
    if (!isLoaded) return;
    if (!isSignedIn) {
      setSession(null);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const me = await api.getMe(getToken);
      setSession(me);
    } catch (err) {
      const apiErr =
        err instanceof ApiError
          ? err
          : new ApiError(500, "session_error", "Unable to load your workspace session.");
      setError(apiErr);
      setSession(null);
    } finally {
      setLoading(false);
    }
  }, [isLoaded, isSignedIn, getToken]);

  useEffect(() => {
    if (!isLoaded) return;
    let cancelled = false;

    if (!isSignedIn) {
      queueMicrotask(() => {
        if (cancelled) return;
        setSession(null);
        setError(null);
        setLoading(false);
      });
      return () => {
        cancelled = true;
      };
    }

    api
      .getMe(getToken)
      .then((me) => {
        if (cancelled) return;
        setSession(me);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const apiErr =
          err instanceof ApiError
            ? err
            : new ApiError(500, "session_error", "Unable to load your workspace session.");
        setError(apiErr);
        setSession(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [isLoaded, isSignedIn, getToken]);

  useEffect(() => {
    const onUnauthorized = () => {
      const redirectUrl =
        typeof window !== "undefined"
          ? `${window.location.pathname}${window.location.search}`
          : pathname || "/app";
      setSession(null);
      void clerkSignOut({
        redirectUrl: `/sign-in?redirect_url=${encodeURIComponent(redirectUrl)}`,
      }).catch(() => {
        router.replace(`/sign-in?redirect_url=${encodeURIComponent(redirectUrl)}`);
      });
    };

    window.addEventListener("noa:unauthorized", onUnauthorized);
    return () => {
      window.removeEventListener("noa:unauthorized", onUnauthorized);
    };
  }, [clerkSignOut, pathname, router]);

  const value = useMemo<SessionContextValue>(
    () => ({
      session,
      loading,
      error,
      getToken,
      signOut,
      refresh,
    }),
    [session, loading, error, getToken, signOut, refresh]
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  return useContext(SessionContext);
}
