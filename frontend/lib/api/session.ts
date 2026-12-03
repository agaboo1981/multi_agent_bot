// Mock session layer.
//
// The backend accepts exactly one credential: a Clerk-issued session token
// (@clerk/fastify). Until Clerk is wired up, this module fakes that session
// locally so the auth UI can be built against the shape the backend really
// returns from GET /api/v1/auth/me.
//
// To go live: replace these functions with Clerk's <SignIn>/<SignUp> (or
// clerkClient) , nothing else in the app reads the session any other way.

const SESSION_KEY = "noa.mock.session.v1";

export interface MockSession {
  /** Local user id , the backend's `user.id` (uuid) once connected. */
  id: string;
  /** Would be `clerkUserId` (user_...) in the real token claims. */
  clerkUserId: string;
  email: string;
  displayName: string;
  workspace: { id: string; slug: string; name: string };
  role: string;
}

function uuid(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function getSession(): MockSession | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as MockSession;
    if (!parsed?.email) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function setSession(session: MockSession): MockSession {
  window.localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  window.dispatchEvent(new Event("noa:session"));
  return session;
}

export function clearSession(): void {
  window.localStorage.removeItem(SESSION_KEY);
  window.dispatchEvent(new Event("noa:session"));
}

/** Field-level validation errors, the kind Clerk's own forms surface. */
export interface AuthFieldErrors {
  email?: string;
  password?: string;
  name?: string;
  form?: string;
}

export interface AuthResult {
  ok: boolean;
  session?: MockSession;
  errors?: AuthFieldErrors;
}

export function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value.trim());
}

function buildSession(email: string, displayName: string): MockSession {
  const name = displayName.trim() || email.split("@")[0];
  return {
    id: uuid(),
    clerkUserId: `user_${uuid().replace(/-/g, "").slice(0, 16)}`,
    email: email.trim().toLowerCase(),
    displayName: name,
    workspace: {
      id: uuid(),
      slug: `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "workspace"}-${uuid().slice(0, 8)}`,
      name: `${name}'s Workspace`,
    },
    role: "owner",
  };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Mock email + password sign-in (Clerk password policy: 8 characters minimum). */
export async function signIn(email: string, password: string): Promise<AuthResult> {
  const errors: AuthFieldErrors = {};
  if (!isValidEmail(email)) errors.email = "Enter a valid email address.";
  if (password.length < 8) errors.password = "Password must be at least 8 characters.";
  if (Object.keys(errors).length > 0) return { ok: false, errors };

  await delay(650);
  return { ok: true, session: setSession(buildSession(email, email.split("@")[0])) };
}

/** Mock sign-up. Creates the session the backend would provision on first request. */
export async function signUp(
  name: string,
  email: string,
  password: string
): Promise<AuthResult> {
  const errors: AuthFieldErrors = {};
  if (!name.trim()) errors.name = "Enter the name your Twin should call you.";
  if (!isValidEmail(email)) errors.email = "Enter a valid email address.";
  if (password.length < 8) errors.password = "Password must be at least 8 characters.";
  if (Object.keys(errors).length > 0) return { ok: false, errors };

  await delay(750);
  return { ok: true, session: setSession(buildSession(email, name)) };
}

/** Mock social connection (Clerk's Google OAuth button). */
export async function signInWithGoogle(): Promise<AuthResult> {
  await delay(700);
  return { ok: true, session: setSession(buildSession("alex.rivera@gmail.com", "Alex Rivera")) };
}

export function signOut(): void {
  clearSession();
}
