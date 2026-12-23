import { useId, type CSSProperties } from "react";
import { cn } from "@/lib/utils";

interface TungstnMarkProps {
  className?: string;
  style?: CSSProperties;
}

export function TungstnMark({ className, style }: TungstnMarkProps) {
  const generatedId = useId().replace(/:/g, "");
  const clipPathId = `tungstn-mark-${generatedId}`;

  return (
    <svg
      aria-hidden="true"
      className={cn("block h-9 w-9 shrink-0", className)}
      preserveAspectRatio="xMidYMid meet"
      style={style}
      viewBox="109 86 294 340"
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <clipPath id={clipPathId}>
          <path
            clipRule="evenodd"
            d="M0,-170 L147,-85 L147,85 L0,200 L-147,85 L-147,-85 Z M-115.95,-33.7 H115.95 V16.4 H28.35 V191.3 H-28.35 V16.4 H-115.95 Z"
          />
        </clipPath>
      </defs>
      <g transform="translate(256 256)">
        <polygon
          clipPath={`url(#${clipPathId})`}
          points="0,-170 147,-85 147,85 0,170 -147,85 -147,-85"
          fill="currentColor"
        />
      </g>
    </svg>
  );
}
