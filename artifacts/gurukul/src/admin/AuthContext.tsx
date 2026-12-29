import { createContext, useContext, useState, useCallback, useEffect, type ReactNode } from "react";
import { SESSION_ENDED_EVENT } from "@/lib/adminApi";
import {
  adminLogin,
  adminLogout,
  clearStoredUser,
  getAuthUser,
  updateStoredUser,
  verifyLoginCode,
  type AccountKind,
  type AuthUser,
  type LoginResult,
} from "./auth";

// Set when a session ends on its own so the login page can explain why the admin is there.
export const SESSION_EXPIRED_FLAG = "gurukul_admin_session_expired";

interface AuthContextValue {
  user:           AuthUser | null;
  login:          (credential: string, secret: string) => Promise<LoginResult>;
  verifyCode:     (kind: AccountKind, code: string) => Promise<AuthUser>;
  logout:         () => Promise<void>;
  markPinChanged: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(() => getAuthUser());

  const verifyCode = useCallback(async (kind: AccountKind, code: string): Promise<AuthUser> => {
    const u = await verifyLoginCode(kind, code);
    setUser(u);
    return u;
  }, []);

  const logout = useCallback(async () => {
    await adminLogout();
    setUser(null);
  }, []);

  // Sign out when the two-hour session ends, or earlier if the server no longer accepts it.
  useEffect(() => {
    if (!user?.sessionExpiresAt) return;
    const expire = () => {
      clearStoredUser();
      try { sessionStorage.setItem(SESSION_EXPIRED_FLAG, "1"); } catch { /* ignore */ }
      setUser(null);
    };
    const remaining = Date.parse(user.sessionExpiresAt) - Date.now();
    if (remaining <= 0) { expire(); return; }
    const timer = window.setTimeout(expire, remaining);
    window.addEventListener(SESSION_ENDED_EVENT, expire);
    return () => { window.clearTimeout(timer); window.removeEventListener(SESSION_ENDED_EVENT, expire); };
  }, [user?.sessionExpiresAt]);

  const markPinChanged = useCallback(() => {
    updateStoredUser({ pinChanged: true });
    setUser(prev => prev ? { ...prev, pinChanged: true } : prev);
  }, []);

  return (
    <AuthContext.Provider value={{ user, login: adminLogin, verifyCode, logout, markPinChanged }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
