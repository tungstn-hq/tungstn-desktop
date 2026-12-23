import type { SVGProps } from "react";
import { Crown, Gavel, User, type LucideIcon } from "lucide-react";
import { MemberRole } from "@/core/types";

function getMemberRoleIcon(role: MemberRole): LucideIcon {
  if (role === MemberRole.Administrator) return Crown;
  if (role === MemberRole.Moderator) return Gavel;
  return User;
}

export function MemberRoleIcon({
  role,
  ...props
}: SVGProps<SVGSVGElement> & { role: MemberRole }) {
  const Icon = getMemberRoleIcon(role);
  return <Icon aria-hidden="true" {...props} />;
}
