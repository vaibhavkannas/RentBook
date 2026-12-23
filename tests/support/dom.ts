/**
 * Just enough of a browser's page for `react-dom/client` to run in the node test environment: a tree of nodes with attributes,
 * focus, and events that go down and up it. Importing this file puts `window` and `document` on the global object, so import it
 * before React's client (tests/support/mount.ts does). It has no layout, no styles and no selectors: a test finds things by
 * walking the tree. What needs a real browser belongs to the end-to-end run.
 */

type Listener = { fn: unknown; capture: boolean };

export type FakeEvent = {
  type: string;
  target: unknown;
  defaultPrevented: boolean;
  [key: string]: unknown;
};

class FakeTarget {
  private listeners = new Map<string, Listener[]>();

  addEventListener(type: string, fn: unknown, options?: boolean | { capture?: boolean }) {
    const capture = options === true || (typeof options === "object" && options.capture === true);
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), { fn, capture }]);
  }
  removeEventListener(type: string, fn: unknown) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((listener) => listener.fn !== fn));
  }
  /** Calls the listeners of one phase, or of both when `capture` is null. */
  fire(event: FakeEvent, capture: boolean | null) {
    for (const { fn, capture: at } of [...(this.listeners.get(event.type) ?? [])]) {
      if (capture !== null && at !== capture) continue;
      if (typeof fn === "function") fn.call(this, event);
      else (fn as { handleEvent(event: FakeEvent): void }).handleEvent(event);
    }
  }
  dispatchEvent(event: FakeEvent) {
    this.fire(event, null);
    return true;
  }
}

class FakeNode extends FakeTarget {
  nodeType = 1;
  nodeName = "";
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  ownerDocument!: FakeDocument;

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): FakeNode | null {
    return this.childNodes.at(-1) ?? null;
  }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get parentElement(): FakeNode | null {
    return this.parentNode;
  }
  get isConnected() {
    return this.ownerDocument.contains(this);
  }
  insertBefore(node: FakeNode, before: FakeNode | null) {
    node.parentNode?.removeChild(node);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, node);
    node.parentNode = this;
    return node;
  }
  appendChild(node: FakeNode) {
    return this.insertBefore(node, null);
  }
  removeChild(node: FakeNode) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    // What had focus has gone, so the page has it.
    if (node.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = this.ownerDocument.body;
    return node;
  }
  contains(node: FakeNode | null) {
    for (let at = node; at; at = at.parentNode) if (at === this) return true;
    return false;
  }
  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    this.childNodes = [];
    if (text) this.appendChild(this.ownerDocument.createTextNode(text));
  }
  /** Every element under this one, in the order of the page. */
  all(): FakeElement[] {
    return this.childNodes.flatMap((child) => (child instanceof FakeElement ? [child, ...child.all()] : []));
  }
}

class FakeText extends FakeNode {
  nodeType = 3;
  nodeValue = "";
  get textContent() {
    return this.nodeValue;
  }
  set textContent(text: string) {
    this.nodeValue = text;
  }
  get data() {
    return this.nodeValue;
  }
  set data(text: string) {
    this.nodeValue = text;
  }
}

export class FakeElement extends FakeNode {
  tagName = "";
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = { setProperty() {} };
  classList = { add() {}, remove() {} };
  type = "text";
  name = "";
  checked = false;
  defaultValue = "";
  defaultChecked = false;
  multiple = false;
  selected = false;
  defaultSelected = false;
  private attributes = new Map<string, string>();
  private typed = "";

  // React follows what is typed through this property, so it is an accessor here as it is in a browser.
  get value() {
    return this.typed;
  }
  set value(value: string) {
    this.typed = String(value);
  }
  get options() {
    return this.all().filter((element) => element.tagName === "OPTION");
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  setAttributeNS(_namespace: string, name: string, value: string) {
    this.setAttribute(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  focus() {
    // A locked button does not take focus, and neither does one that is not on the page.
    if (!this.hasAttribute("disabled") && this.isConnected) this.ownerDocument.activeElement = this;
  }
  blur() {}
  closest() {
    return null;
  }
  matches() {
    return false;
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
}

class FakeDocument extends FakeNode {
  nodeType = 9;
  nodeName = "#document";
  oninput = null;
  hidden = false;
  visibilityState = "visible";
  activeElement: FakeElement | null = null;
  documentElement!: FakeElement;
  body!: FakeElement;
  defaultView: unknown = null;

  private own<T extends FakeNode>(node: T, name: string): T {
    node.nodeName = name;
    node.ownerDocument = this;
    return node;
  }
  createElement(tag: string) {
    const element = this.own(new FakeElement(), tag.toUpperCase());
    element.tagName = tag.toUpperCase();
    return element;
  }
  createElementNS(namespace: string, tag: string) {
    const element = this.own(new FakeElement(), tag);
    element.tagName = tag;
    element.namespaceURI = namespace;
    return element;
  }
  createTextNode(text: string) {
    const node = this.own(new FakeText(), "#text");
    node.nodeValue = text;
    return node;
  }
  getElementById(id: string) {
    return this.all().find((element) => element.getAttribute("id") === id) ?? null;
  }
  /** The app looks for one thing in this way: the open dialog. */
  querySelector(selector: string) {
    return selector.includes("dialog") ? (this.all().find((element) => element.getAttribute("role") === "dialog") ?? null) : null;
  }
}

export const page = new FakeDocument();
page.ownerDocument = page;
page.documentElement = page.createElement("html");
page.body = page.createElement("body");
page.appendChild(page.documentElement);
page.documentElement.appendChild(page.body);
page.activeElement = page.body;

class FakeFrame {}
const location = { search: "", href: "http://localhost/", protocol: "http:" };
const view = Object.assign(new FakeTarget(), {
  document: page,
  Node: FakeNode,
  Element: FakeElement,
  HTMLElement: FakeElement,
  HTMLIFrameElement: FakeFrame,
  location,
  history: {
    replaceState(_state: unknown, _title: string, url: string) {
      location.search = url.includes("?") ? url.slice(url.indexOf("?")) : "";
    },
  },
  getSelection: () => null,
  scrollTo() {},
});
page.defaultView = view;
const { document, Node, Element, HTMLElement, HTMLIFrameElement } = view;
Object.assign(globalThis, { window: Object.assign(view, { window: view }), document, Node, Element, HTMLElement, HTMLIFrameElement, IS_REACT_ACT_ENVIRONMENT: true });

/** Tells the window something: that the connection has gone or is back. */
export const tellWindow = (type: string) =>
  view.dispatchEvent({ type, target: view, defaultPrevented: false });
/** Hides the page or shows it again, as a phone does when the person switches apps. */
export function setVisible(visible: boolean) {
  page.visibilityState = visible ? "visible" : "hidden";
  page.dispatchEvent({ type: "visibilitychange", target: page, defaultPrevented: false });
}

/** Sends an event of this type through the page to `target`: down from the window, then up again. */
export function send(target: FakeElement, type: string): FakeEvent {
  const path: FakeTarget[] = [];
  for (let node: FakeNode | null = target; node; node = node.parentNode) path.push(node);
  path.push(view);
  let stopped = false;
  const event: FakeEvent = {
    type,
    target,
    bubbles: true,
    cancelable: true,
    timeStamp: Date.now(),
    button: 0,
    defaultPrevented: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
  };
  for (const [nodes, capture] of [[[...path].reverse(), true], [path, false]] as const) {
    for (const node of nodes) {
      node.fire(event, capture);
      if (stopped) return event;
    }
  }
  return event;
}
