import { lazy, Suspense, type ReactNode } from "react";

const LoginPage = lazy(async () => {
  const { LoginPage } = await import("@/features/auth/components/login-page");
  return { default: LoginPage };
});

const MainPage = lazy(async () => {
  const { MainPage } = await import("@/features/shell/components/main-page");
  return { default: MainPage };
});

interface AppViewProps {
  isLoggedIn: boolean;
  activeClientId: string | null;
  sessionRestoreNotice?: ReactNode;
}

export function AppView({ isLoggedIn, activeClientId, sessionRestoreNotice }: AppViewProps) {
  return (
    <Suspense fallback={<div className="h-screen bg-background" />}>
      {isLoggedIn && activeClientId ? (
        <MainPage key={activeClientId} sessionRestoreNotice={sessionRestoreNotice} />
      ) : (
        <LoginPage />
      )}
    </Suspense>
  );
}
