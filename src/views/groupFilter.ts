import { proxyDisplayType } from "../api/format";
import type { GroupItem } from "../gen/daemon/started_service_pb";

export function normalizeUrlTestTimeMs(urlTestTime: bigint | number): number | null {
  const raw = Number(urlTestTime);
  if (!Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  return raw > 1e12 ? raw : raw * 1000;
}

function matchItemToken(item: GroupItem, token: string): boolean {
  const separator = token.indexOf(":");
  if (separator > 0) {
    const key = token.slice(0, separator).toLowerCase();
    const value = token.slice(separator + 1).toLowerCase();
    if (key === "type") {
      return (
        item.type.toLowerCase().includes(value) ||
        proxyDisplayType(item.type).toLowerCase().includes(value)
      );
    }
  }
  const lower = token.toLowerCase();
  return (
    item.tag.toLowerCase().includes(lower) ||
    item.type.toLowerCase().includes(lower) ||
    proxyDisplayType(item.type).toLowerCase().includes(lower)
  );
}

export function filterGroupItems(items: GroupItem[], search: string): GroupItem[] {
  const query = search.trim();
  if (query === "") {
    return items;
  }
  const tokens = query.split(/\s+/);
  return items.filter((item) => tokens.every((token) => matchItemToken(item, token)));
}
