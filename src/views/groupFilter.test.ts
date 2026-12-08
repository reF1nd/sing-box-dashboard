import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";

import { GroupItemSchema } from "../gen/daemon/started_service_pb";
import { filterGroupItems, normalizeUrlTestTimeMs } from "./groupFilter";

function makeItem(tag: string, type = "shadowsocks", urlTestDelay = 0) {
  return create(GroupItemSchema, { tag, type, urlTestDelay });
}

describe("filterGroupItems", () => {
  const items = [
    makeItem("HK-01", "shadowsocks", 42),
    makeItem("HK-02", "vless", 68),
    makeItem("US-01", "vless", 180),
    makeItem("Direct", "direct", 0),
  ];

  it("returns all items when search is empty", () => {
    expect(filterGroupItems(items, "   ").map((item) => item.tag)).toEqual([
      "HK-01",
      "HK-02",
      "US-01",
      "Direct",
    ]);
  });

  it("matches by node tag case-insensitively", () => {
    expect(filterGroupItems(items, "hk").map((item) => item.tag)).toEqual(["HK-01", "HK-02"]);
  });

  it("matches by protocol type and type: prefix", () => {
    expect(filterGroupItems(items, "vless").map((item) => item.tag)).toEqual(["HK-02", "US-01"]);
    expect(filterGroupItems(items, "type:shadowsocks").map((item) => item.tag)).toEqual(["HK-01"]);
  });

  it("requires all space-separated tokens to match", () => {
    expect(filterGroupItems(items, "hk vless").map((item) => item.tag)).toEqual(["HK-02"]);
  });

  it("returns empty array when nothing matches", () => {
    expect(filterGroupItems(items, "nonexistent")).toEqual([]);
  });
});

describe("normalizeUrlTestTimeMs", () => {
  it("returns null for non-positive timestamps", () => {
    expect(normalizeUrlTestTimeMs(0n)).toBeNull();
    expect(normalizeUrlTestTimeMs(-1)).toBeNull();
  });

  it("converts unix seconds to milliseconds and preserves millisecond timestamps", () => {
    expect(normalizeUrlTestTimeMs(1_700_000_000n)).toBe(1_700_000_000_000);
    expect(normalizeUrlTestTimeMs(1_700_000_000_000n)).toBe(1_700_000_000_000);
  });
});
