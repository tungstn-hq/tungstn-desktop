import { useTranslation } from "react-i18next";

interface LoadingScreenProps {
  isExiting: boolean;
  onExited: () => void;
}

export function LoadingScreen({ isExiting, onExited }: LoadingScreenProps) {
  const { t } = useTranslation();

  return (
    <div
      className={`fixed inset-0 z-[200] flex flex-col items-center justify-center bg-background ${isExiting ? "app-loading-exit" : ""}`}
      onAnimationEnd={isExiting ? onExited : undefined}
    >
      <div className="flex flex-col items-center gap-6">
        <p className="text-2xl font-semibold tracking-tight text-foreground">
          {t("app.name", { defaultValue: "Tungstn" })}
        </p>
        <div className="flex gap-1.5">
          {[0, 1, 2].map((i) => (
            <span
              key={i}
              className="block h-1.5 w-1.5 rounded-full bg-primary"
              style={{ animation: `loading-dot-pulse 1.2s ease-in-out ${i * 0.18}s infinite` }}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
