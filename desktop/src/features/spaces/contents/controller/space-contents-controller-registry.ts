import {
  SpaceContentsController,
  type SpaceContentsControllerOptions,
} from "./space-contents-controller";

interface CachedController {
  controller: SpaceContentsController;
  clientId: string;
  refs: number;
  lastUsed: number;
}

const MAX_CACHED_ROOTS = 6;
const controllers = new Map<string, CachedController>();

function controllerKey(clientId: string, rootSpaceId: string): string {
  return JSON.stringify([clientId, rootSpaceId]);
}

function evictController(key: string, entry: CachedController): void {
  controllers.delete(key);
  // Native branches are keyed by account and space, so two cached roots
  // can share the same open branch, even while both Contents screens are hidden.
  void entry.controller.close((branchId) => {
    for (const owner of controllers.values()) {
      if (owner.clientId === entry.clientId && owner.controller.hasBranch(branchId)) return false;
    }
    return true;
  });
}

function evictInactiveControllers(acquiring?: SpaceContentsController): void {
  const inactive = [...controllers.entries()]
    .filter(([, entry]) => entry.refs === 0 && entry.controller !== acquiring)
    .sort((left, right) => left[1].lastUsed - right[1].lastUsed);

  while (controllers.size > MAX_CACHED_ROOTS && inactive.length > 0) {
    const next = inactive.shift();
    if (!next) break;
    evictController(...next);
  }
}

export function getSpaceContentsController(
  options: SpaceContentsControllerOptions,
): SpaceContentsController {
  const key = controllerKey(options.clientId, options.rootSpaceId);
  const cached = controllers.get(key);
  if (cached) {
    cached.lastUsed = Date.now();
    return cached.controller;
  }

  const controller = new SpaceContentsController(options);
  controllers.set(key, {
    controller,
    clientId: options.clientId,
    refs: 0,
    lastUsed: Date.now(),
  });
  evictInactiveControllers(controller);
  return controller;
}

export function retainSpaceContentsController(
  controller: SpaceContentsController,
): void {
  for (const entry of controllers.values()) {
    if (entry.controller !== controller) continue;
    entry.refs += 1;
    entry.lastUsed = Date.now();
    return;
  }
}

export function releaseSpaceContentsController(
  controller: SpaceContentsController,
): void {
  for (const entry of controllers.values()) {
    if (entry.controller !== controller) continue;
    entry.refs = Math.max(0, entry.refs - 1);
    entry.lastUsed = Date.now();
    evictInactiveControllers();
    return;
  }
}

export function retireSpaceContentsForClient(
  clientId: string,
): void {
  for (const [key, entry] of controllers) {
    if (entry.clientId !== clientId) continue;
    controllers.delete(key);
    // The native runtime owns teardown. A close addressed by client ID here
    // could target a replacement runtime that already opened the same branch.
    entry.controller.retire();
  }
}

export function clearSpaceContentsControllerRegistryForTest(): void {
  for (const [key, entry] of controllers) {
    evictController(key, entry);
  }
}
