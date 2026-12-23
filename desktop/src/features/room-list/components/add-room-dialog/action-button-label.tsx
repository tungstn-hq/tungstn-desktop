import { Loader2 } from "lucide-react";

export function ActionButtonLabel({
  loading,
  label,
}: {
  loading: boolean;
  label: string;
}) {
  if (!loading) return <span>{label}</span>;

  return (
    <>
      <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />
      <span>{label}</span>
    </>
  );
}
