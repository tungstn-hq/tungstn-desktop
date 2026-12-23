import { describe, expect, it } from "vitest";

const sourceModules = import.meta.glob("/src/features/room-list/components/**/*.{ts,tsx}", {
    query: "?raw",
    import: "default",
    eager: true,
});

function source(relativePath: string): string {
    const value = sourceModules[`/src/${relativePath}`];
    if (typeof value !== "string") throw new Error(`Missing source module: ${relativePath}`);
    return value;
}

describe("context action architecture guardrails", () => {
    const migratedMenuOwners = [
        "features/room-list/components/room-list.tsx",
        "features/room-list/components/room-list-sections.tsx",
        "features/room-list/components/room-list-sections/room-list-body.tsx",
        "features/room-list/components/room-list-sections/room-row.tsx",
        "features/room-list/components/sidebar.tsx",
    ];

    it("keeps shared invite and leave dialogs out of migrated row and header owners", () => {
        for (const file of migratedMenuOwners) {
            expect(source(file), file).not.toMatch(/InvitePeopleDialog|AlertDialog|leaveDialog/);
        }
    });

    it("keeps migrated menus target-driven instead of callback-adapter driven", () => {
        for (const file of migratedMenuOwners) {
            const content = source(file);
            expect(content, file).not.toMatch(/<SpaceContextMenu[\s\S]*?\bon(?:AddToSpace|OpenSettings)=/);
            expect(content, file).not.toMatch(/<RoomContextMenu[\s\S]*?\bonOpenSettings=/);
        }
    });
});
