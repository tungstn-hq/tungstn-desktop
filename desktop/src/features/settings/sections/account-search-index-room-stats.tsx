import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import { Separator } from "@/components/ui/separator";
import type { SearchIndexStatus } from "@/core/types";

export function SearchIndexRoomStats({ rows }: { rows: SearchIndexStatus["roomBreakdown"] }) {
  const { t } = useTranslation();
  const labels = {
    direct: t("settings.account.developer.searchIndex.roomTypes.direct", { defaultValue: "Direct chats" }),
    invite: t("settings.account.developer.searchIndex.roomTypes.invite", { defaultValue: "Invite-only rooms" }),
    public: t("settings.account.developer.searchIndex.roomTypes.public", { defaultValue: "Public rooms" }),
    restricted: t("settings.account.developer.searchIndex.roomTypes.restricted", { defaultValue: "Restricted rooms" }),
    knock: t("settings.account.developer.searchIndex.roomTypes.knock", { defaultValue: "Knock rooms" }),
    knock_restricted: t("settings.account.developer.searchIndex.roomTypes.knockRestricted", { defaultValue: "Knock-restricted rooms" }),
    private: t("settings.account.developer.searchIndex.roomTypes.private", { defaultValue: "Private rooms (reserved)" }),
    unknown: t("settings.account.developer.searchIndex.roomTypes.unknown", { defaultValue: "Unknown" }),
  };
  const visibleRows = rows.filter((row) => ["direct", "invite", "public"].includes(row.kind)
    || row.searchableRooms > 0 || row.deferredEvents > 0);
  return (
    <div className="space-y-2">
      <table className="w-full table-fixed text-sm">
        <caption className="mb-3 text-left font-medium">
          {t("settings.account.developer.searchIndex.roomTypes.title", { defaultValue: "Encrypted search by room type" })}
        </caption>
        <thead>
          <tr className="text-muted-foreground">
            <th scope="col" className="pb-2 pr-3 text-left font-normal">
              {t("settings.account.developer.searchIndex.roomTypes.roomType", { defaultValue: "Room type" })}
            </th>
            <th scope="col" className="w-28 px-2 pb-2 text-right font-normal">
              {t("settings.account.developer.searchIndex.roomTypes.searchable", { defaultValue: "Searchable rooms" })}
            </th>
            <th scope="col" className="w-32 pb-2 pl-2 text-right font-normal">
              {t("settings.account.developer.searchIndex.roomTypes.deferred", { defaultValue: "Messages awaiting decryption" })}
            </th>
          </tr>
        </thead>
        <tbody>
          {visibleRows.map((row) => (
            <Fragment key={row.kind}>
              <tr aria-hidden="true"><td colSpan={3}><Separator /></td></tr>
              <tr>
                <th scope="row" className="py-2 pr-3 text-left font-normal">{labels[row.kind]}</th>
                <td className="px-2 py-2 text-right tabular-nums">{row.searchableRooms}</td>
                <td className="py-2 pl-2 text-right tabular-nums">{row.deferredEvents}</td>
              </tr>
            </Fragment>
          ))}
        </tbody>
      </table>
      <p className="text-sm text-muted-foreground">
        {t("settings.account.developer.searchIndex.roomTypes.hint", {
          defaultValue: "Direct chats follow your Matrix account's direct-chat list and can include more than two people. Remaining rooms are grouped by their join rule. Unencrypted rooms use server search and are not included here.",
        })}
      </p>
      {visibleRows.some((row) => row.kind === "unknown") && (
        <p className="text-sm text-muted-foreground">
          {t("settings.account.developer.searchIndex.roomTypes.unknownHint", {
            defaultValue: "Some indexed rooms have missing or unrecognized metadata, so their category is unknown.",
          })}
        </p>
      )}
    </div>
  );
}
