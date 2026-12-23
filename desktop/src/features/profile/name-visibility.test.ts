// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { observeUsername } from "./name-visibility";

afterEach(() => vi.unstubAllGlobals());

function entry(target: Element, visible: boolean): IntersectionObserverEntry {
  return { target, isIntersecting: visible, intersectionRatio: Number(visible), boundingClientRect: target.getBoundingClientRect(), intersectionRect: new DOMRect(), rootBounds: null, time: 0 };
}

it("shares visibility observation and caps animation in stable registration order", () => {
  let callback!: IntersectionObserverCallback;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(next: IntersectionObserverCallback) { callback = next; }
    observe() {} unobserve() {} disconnect() {}
  });
  const labels = Array.from({ length: 30 }, () => document.createElement("span"));
  const states = labels.map(() => ({ visible: false, animated: false }));
  const registrations = labels.map((element, i) => observeUsername(element, true, (visible, animated) => { states[i] = { visible, animated }; }));
  callback(labels.map((target) => entry(target, true)), {} as IntersectionObserver);
  expect(states.filter((state) => state.animated)).toHaveLength(24);
  expect(states[23]?.animated).toBe(true); expect(states[24]?.animated).toBe(false);
  registrations[0]!.eligible(false);
  expect(states[24]?.animated).toBe(true);
  callback([entry(labels[1]!, false)], {} as IntersectionObserver);
  expect(states[1]?.animated).toBe(false); expect(states[25]?.animated).toBe(true);
  registrations.forEach((entry) => entry.eligible(false));
  expect(states.some((state) => state.animated)).toBe(false);
  registrations.forEach((entry) => entry.remove());
});

it("gives authoring previews slots above a busy timeline and releases them on close", () => {
  let callback!: IntersectionObserverCallback;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(next: IntersectionObserverCallback) { callback = next; }
    observe() {} unobserve() {} disconnect() {}
  });
  const labels = Array.from({ length: 26 }, () => document.createElement("span"));
  const states = labels.map(() => false);
  const registrations = labels.map((element, index) => observeUsername(element, true, (_visible, animated) => { states[index] = animated; }, index >= 24));
  callback(labels.map((target) => entry(target, true)), {} as IntersectionObserver);
  expect(states.filter(Boolean)).toHaveLength(24);
  expect(states.slice(22)).toEqual([false, false, true, true]);
  registrations[24]!.remove(); registrations[25]!.remove();
  expect(states.slice(0, 24).every(Boolean)).toBe(true);
  registrations.slice(0, 24).forEach((entry) => entry.remove());
});
