/**
 * cn() utility — merges Tailwind classes with conflict resolution.
 * This is the standard shadcn/ui utility.
 */

import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
