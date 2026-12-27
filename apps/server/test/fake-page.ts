import { createContext, runInContext } from "node:vm";

import { widgetScript } from "../src/widget/script.ts";

// The few parts of a browser page that the widget uses, enough to run its script in a test. It has no
// layout: the sizes that decide the scrolling are given by the test.
class FakeElement {
  tag: string;
  attributes = new Map<string, string>();
  children: FakeElement[] = [];
  listeners = new Map<string, (event: unknown) => unknown>();
  parent: FakeElement | undefined;
  text = "";
  value = "";
  checked = false;
  disabled = false;
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;

  constructor(tag: string) {
    this.tag = tag;
  }
  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    this.text = text;
    this.children = [];
  }
  get firstChild(): FakeElement | undefined {
    return this.children[0];
  }
  get childElementCount(): number {
    return this.children.length;
  }
  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.remove();
      node.parent = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes: FakeElement[]): void {
    for (const child of this.children) {
      child.parent = undefined;
    }
    this.children = [];
    this.append(...nodes);
  }
  remove(): void {
    if (this.parent !== undefined) {
      this.parent.children = this.parent.children.filter((child) => child !== this);
      this.parent = undefined;
    }
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  toggleAttribute(name: string, isSet: boolean): void {
    if (isSet) {
      this.attributes.set(name, "");
    } else {
      this.attributes.delete(name);
    }
  }
  addEventListener(name: string, listener: (event: unknown) => unknown): void {
    this.listeners.set(name, listener);
  }
  attachShadow(): FakeElement {
    const root = new FakeElement("shadow");
    this.append(root);
    return root;
  }
  // The elements inside this one that match, in the order of the page.
  all(matches: (element: FakeElement) => boolean): FakeElement[] {
    return this.children.flatMap((child) => [
      ...(matches(child) ? [child] : []),
      ...child.all(matches),
    ]);
  }
}

export interface WidgetPage {
  // What the person reads in the panel.
  read: () => string;
  body: FakeElement;
  click: (label: string) => Promise<void>;
  // Lets this time pass, for the widget to read the conversation again.
  wait: (ms: number) => Promise<void>;
}

// The answers of the test are ready: the widget has read them once the pending promises are done.
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

// Runs the widget in a page whose browser kept these conversations. The test answers its requests.
// Its clock moves only when the test waits.
export function openWidget(
  conversations: { token: string; title: string }[],
  fetchPage: (url: string) => Promise<Response>,
): WidgetPage {
  const page = new FakeElement("body");
  const script = Object.assign(new FakeElement("script"), {
    src: "https://kira.example/widget/widget.js",
    dataset: {},
  });
  let clock = 0;
  let lastTimer = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const context = createContext({
    HTMLScriptElement: FakeElement,
    document: {
      currentScript: script,
      body: page,
      createElement: (tag: string) => new FakeElement(tag),
      createElementNS: (_namespace: string, tag: string) => new FakeElement(tag),
    },
    localStorage: { getItem: () => JSON.stringify(conversations), setItem: () => undefined },
    navigator: {},
    fetch: fetchPage,
    AbortSignal,
    URL,
    URLSearchParams,
    setTimeout: (run: () => void, ms: number) => {
      lastTimer += 1;
      timers.set(lastTimer, { at: clock + ms, run });
      return lastTimer;
    },
    clearTimeout: (id: number) => timers.delete(id),
  });
  runInContext(widgetScript, context);

  const [body] = page.all((element) => element.attributes.get("class") === "body");
  const [panel] = page.all((element) => element.attributes.get("id") === "panel");
  if (body === undefined || panel === undefined) {
    throw new Error("The widget did not start");
  }
  return {
    body,
    read: () => panel.textContent,
    async click(label) {
      const [button] = panel.all(
        (element) => element.tag === "button" && element.textContent === label,
      );
      if (button === undefined) {
        throw new Error(`No button "${label}"`);
      }
      button.listeners.get("click")?.({});
      await settle();
    },
    async wait(ms) {
      clock += ms;
      for (const [id, timer] of timers) {
        if (timer.at <= clock) {
          timers.delete(id);
          timer.run();
        }
      }
      await settle();
    },
  };
}
