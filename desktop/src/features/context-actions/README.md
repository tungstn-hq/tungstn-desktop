# Context Action Menus

Context action menus are split into four layers:

- `src/components/context-actions`: generic menu item types and rendering.
- `src/features/*/context-actions`: domain action builders for a target entity.
- `src/features/context-actions`: the global host and store for shared dialogs and app-shell services.
- `src/features/permissions`: cached Matrix permission reads used by action builders.

To add a domain menu:

1. Add a hook that accepts the target entity and returns `ContextAction[]`.
2. Render those actions through `ContextMenuSurface`.
3. Use `useContextActionHost()` for shared invite, leave, settings, or app-shell actions.
4. Use `useRoomPermissions()` for Matrix permission checks and rely on core events for invalidation.
5. Keep row and header components free of shared invite/leave dialog state.

Current inventory:

| Menu | Target | Scope | Dialog owner | Permissions |
| --- | --- | --- | --- | --- |
| `SpaceContextMenu` | `SpaceSummary` | Migrated domain actions: copy address, add to space, invite, settings, leave | `ContextActionHost` | `useRoomPermissions(space.client_id, space.space_id)` |
| `RoomContextMenu` | `RoomSummary` | Migrated domain actions: copy address, invite, settings, notifications, leave | `ContextActionHost` | `room.can_invite` from summary |
| Direct room ignore action | direct room partner | Local row action prepended to `RoomContextMenu` | `IgnoreUserDialog` in `RoomRow` | ignored-users store |
| `ParticipantContextMenu` | room member | Shared DM, copy-MXID, role, ignore, and optional voice playback/session actions | shared room-member action hook owns ignore dialog and pending/error state | caller supplies room role permission; self gates derive from the target |
| Media/message actions | timeline event or media | Local timeline actions | message/media components | timeline event state |
| Space page actions | active space page | Local page toolbar actions | page/shell callbacks | page-level space state |
| Account/footer actions | current account | Local account UI | footer/settings dialogs | client/session state |

Space and room row/header menus should not mount `InvitePeopleDialog` or common leave confirmation dialogs directly. Those are owned by `ContextActionHost` so the same target-driven action path is used from the side rail, active-space header, and room rows.

`ParticipantContextMenu` lives under `src/features/room-members` so timeline and
room-list surfaces use the same member actions without importing each other. Its
optional typed `voice` capability renders structured slider/checkbox controls;
generic member actions do not import LiveKit or voice state. The shared action
hook owns direct-message navigation, clipboard, role mutation, ignore state,
the `IgnoreUserDialog`, and async error handling. Participant rows own only
their presentation, profile trigger, permission input, and any voice commands
they explicitly supply.
