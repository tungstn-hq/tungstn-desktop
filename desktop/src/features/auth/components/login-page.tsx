import { LoginForm } from "./login-form";
import { LoginHeader, LoginShell } from "./login-shell";

export function LoginPage() {
  return (
    <LoginShell>
      <LoginForm
        renderHeader={(subtitle) => <LoginHeader subtitle={subtitle} />}
      />
    </LoginShell>
  );
}
