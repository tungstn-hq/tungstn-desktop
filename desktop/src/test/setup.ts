import { vi } from "vitest";

class MemoryStorage implements Storage {
  private readonly store = new Map<string, string>();

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }

  get length(): number {
    return this.store.size;
  }
}

// Keep tests independent from Node's WebStorage CLI flags.
vi.stubGlobal("localStorage", new MemoryStorage());
vi.stubGlobal("sessionStorage", new MemoryStorage());

// React 19 expects this flag in test environments that use act().
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Work around happy-dom's Node.prototype.nodeName returning "" instead of
// dispatching per the DOM Living Standard (breaks DOMPurify 3.5+, which
// caches Object.getOwnPropertyDescriptor(Node.prototype, "nodeName").get).
if (typeof Node !== "undefined" && typeof document !== "undefined") {
  const nodeNameDescriptor = Object.getOwnPropertyDescriptor(Node.prototype, "nodeName");
  const probe = document.createElement("div");
  if (nodeNameDescriptor?.get && nodeNameDescriptor.get.call(probe) === "") {
    const getNodeType = Object.getOwnPropertyDescriptor(Node.prototype, "nodeType")?.get;
    const getElementNodeName = typeof Element !== "undefined"
      ? Object.getOwnPropertyDescriptor(Element.prototype, "nodeName")?.get
      : undefined;
    const getAttrNodeName = typeof Attr !== "undefined"
      ? Object.getOwnPropertyDescriptor(Attr.prototype, "nodeName")?.get
      : undefined;
    const getPiNodeName = typeof ProcessingInstruction !== "undefined"
      ? Object.getOwnPropertyDescriptor(ProcessingInstruction.prototype, "nodeName")?.get
      : undefined;
    const getDocTypeNodeName = typeof DocumentType !== "undefined"
      ? Object.getOwnPropertyDescriptor(DocumentType.prototype, "nodeName")?.get
      : undefined;
    Object.defineProperty(Node.prototype, "nodeName", {
      configurable: true,
      enumerable: nodeNameDescriptor.enumerable ?? false,
      get(this: Node): string {
        const nodeType = getNodeType ? getNodeType.call(this) : this.nodeType;
        switch (nodeType) {
          case 1:
            return getElementNodeName ? getElementNodeName.call(this) : "";
          case 2:
            return getAttrNodeName ? getAttrNodeName.call(this) : "";
          case 3:
            return "#text";
          case 4:
            return "#cdata-section";
          case 7:
            return getPiNodeName ? getPiNodeName.call(this) : "";
          case 8:
            return "#comment";
          case 9:
            return "#document";
          case 10:
            return getDocTypeNodeName ? getDocTypeNodeName.call(this) : "";
          case 11:
            return "#document-fragment";
          default:
            return nodeNameDescriptor.get!.call(this);
        }
      },
    });
  }
}

const { initializeI18n } = await import("@/i18n");
await initializeI18n();
