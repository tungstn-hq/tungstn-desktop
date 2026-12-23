import { ExternalLink, MapPin } from "lucide-react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/core/platform/external";

const LOCATION_LINK_CLASS_NAME = "inline-flex max-w-full items-center gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2 text-sm text-primary hover:bg-muted";
const GEO_COORDINATES = /^geo:([+-]?\d{1,2}(?:\.\d+)?),([+-]?\d{1,3}(?:\.\d+)?)(?:,-?\d+(?:\.\d+)?)?$/i;
const GEO_UNCERTAINTY = /^u=\d+(?:\.\d+)?$/i;
const GEO_EXTENSION_PARAMETER = /^(?!(?:crs|u)(?:=|$))[a-z0-9-]+(?:=(?:[\w.!~*'()[\]:&+$-]|%[\da-f]{2})+)?$/i;

function coordinateInRange(coordinate: string, limit: number): boolean {
  // Compare the fraction separately so rounding cannot move a coordinate onto the boundary.
  const [degrees, fraction = ""] = coordinate.split(".");
  const magnitude = Math.abs(Number(degrees));
  return magnitude < limit || (magnitude === limit && !/[1-9]/.test(fraction));
}

function locationHrefFromGeoUri(geoUri: string): string | null {
  const [coordinates = "", ...parameters] = geoUri.split(";");
  const match = GEO_COORDINATES.exec(coordinates);
  const latitude = match?.[1];
  const longitude = match?.[2];
  if (!latitude || !longitude || !coordinateInRange(latitude, 90) || !coordinateInRange(longitude, 180)) return null;

  // RFC 5870 places the optional CRS and uncertainty before any extension parameters.
  if (parameters[0]?.toLowerCase() === "crs=wgs84") parameters.shift();
  if (GEO_UNCERTAINTY.test(parameters[0] ?? "")) parameters.shift();
  if (!parameters.every((parameter) => GEO_EXTENSION_PARAMETER.test(parameter))) return null;

  const lat = encodeURIComponent(latitude);
  const lon = encodeURIComponent(longitude);
  return `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`;
}

export function LocationMessage({
  body,
  geoUri,
}: {
  body: string;
  geoUri: string;
}) {
  const { t } = useTranslation();
  const location = geoUri.trim();
  const href = locationHrefFromGeoUri(location);
  const label = body.trim() || t("timeline.location.fallbackName", { defaultValue: "Location" });

  if (!href) {
    return (
      <div className="break-words pt-1 text-sm">
        {label}{location && !label.includes(location) && ` (${location})`}
      </div>
    );
  }

  return (
    <div className="pt-1">
      <a
        href={href}
        className={LOCATION_LINK_CLASS_NAME}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(event) => {
          event.preventDefault();
          openExternalUrl(href);
        }}
      >
        <MapPin className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="truncate">{label}</span>
        <ExternalLink className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      </a>
    </div>
  );
}
