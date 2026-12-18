import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { Sidebar } from "./Sidebar";

afterEach(() => vi.unstubAllGlobals());

it("keeps the desktop rail preference across sessions without changing the active route", async () => {
  const values = new Map<string, string>();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { localStorage: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  } });
  const navigate = vi.fn();
  const sidebar = <Sidebar view="observe" onNavigate={navigate} open={false} onClose={vi.fn()} />;
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(sidebar); });
  const toggle = () => tree.root.findByProps({ className: "icon-button sidebar-toggle" });
  expect(toggle().props["aria-expanded"]).toBe(true);
  await act(async () => toggle().props.onClick());
  expect(navigate).not.toHaveBeenCalled();
  await act(async () => tree.unmount());
  await act(async () => { tree = create(sidebar); });
  expect(toggle().props["aria-expanded"]).toBe(false);
  expect(tree.root.findByProps({ "aria-current": "page" }).props.href).toBe("#sectionObserve");
  await act(async () => toggle().props.onClick());
  expect(toggle().props["aria-expanded"]).toBe(true);
  await act(async () => tree.unmount());
});
