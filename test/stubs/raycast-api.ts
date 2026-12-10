// Stands in for @raycast/api when the tests run outside Raycast. No preferences are set
// by default: the live tests pass their connection explicitly (setExplicitConnection).

const stores = new Map<string, Map<string, string>>();

export class Cache {
  private readonly store: Map<string, string>;

  constructor(options?: { namespace?: string }) {
    const key = options?.namespace ?? "";
    let store = stores.get(key);
    if (!store) {
      store = new Map();
      stores.set(key, store);
    }
    this.store = store;
  }

  get(key: string): string | undefined {
    return this.store.get(key);
  }

  has(key: string): boolean {
    return this.store.has(key);
  }

  get isEmpty(): boolean {
    return this.store.size === 0;
  }

  set(key: string, data: string): void {
    this.store.set(key, data);
  }

  remove(key: string): boolean {
    return this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }
}

let preferences = { serverKey: "", serverPort: "" };

export function getPreferenceValues() {
  return preferences;
}

export function setPreferenceValuesForTests(next: { serverKey?: string; serverPort?: string }) {
  preferences = { serverKey: next.serverKey ?? "", serverPort: next.serverPort ?? "" };
}
