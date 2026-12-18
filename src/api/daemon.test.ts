import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, createRouterTransport } from "@connectrpc/connect";
import { describe, expect, it } from "vitest";

import { makeCapabilities } from "../app/capabilities";
import type { Translate } from "../app/i18n";
import {
  OpenConnectEndpointStatusSchema,
  OpenConnectStatusUpdateSchema,
  OpenVPNChallengeSchema,
  OpenVPNEndpointStatusSchema,
  OpenVPNStatusUpdateSchema,
  ServiceStatusSchema,
  ServiceStatus_Type,
  StartedService,
  VPNAuthChallengeSchema,
  VPNAuthLinksSchema,
  VPNEndpointStatusSchema,
  VPNStatusUpdateSchema,
} from "../gen/daemon/started_service_pb";
import { DaemonApi } from "./daemon";

const identityTranslate: Translate = (key) => key;
const testServer = { id: "test", name: "Test", url: "http://127.0.0.1:8080", secret: "" };

async function waitForCondition(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function failingStream<T>(makeError: () => Error): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]() {
      return {
        next() {
          return Promise.reject(makeError());
        },
      };
    },
  };
}

function emptyStream<T>(onStart: () => void): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]() {
      onStart();
      return {
        next() {
          return Promise.resolve({ done: true as const, value: undefined });
        },
      };
    },
  };
}

describe("DaemonApi legacy reF1nd compatibility", () => {
  it("falls back to legacy VPN streams and actions when unified VPN returns Unimplemented", async () => {
    const calls: string[] = [];
    const transport = createRouterTransport(({ service }) => {
      service(StartedService, {
        getVersion: () => ({ version: "1.15.0-beta.1-reF1nd", apiVersion: 7 }),
        async *subscribeServiceStatus(_req, ctx) {
          yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
          await waitForAbort(ctx.signal);
        },
        subscribeVPNStatus() {
          return failingStream(() => {
            calls.push("subscribeVPNStatus");
            return new ConnectError("unknown method SubscribeVPNStatus", Code.Unimplemented);
          });
        },
        async *subscribeOpenConnectStatus(_req, ctx) {
          calls.push("subscribeOpenConnectStatus");
          yield create(OpenConnectStatusUpdateSchema, {
            endpoints: [create(OpenConnectEndpointStatusSchema, { endpointTag: "oc-1" })],
          });
          await waitForAbort(ctx.signal);
        },
        async *subscribeOpenVPNStatus(_req, ctx) {
          calls.push("subscribeOpenVPNStatus");
          yield create(OpenVPNStatusUpdateSchema, {
            endpoints: [create(OpenVPNEndpointStatusSchema, { endpointTag: "ovpn-1" })],
          });
          await waitForAbort(ctx.signal);
        },
        submitVPNAuthResponse: () => {
          calls.push("submitVPNAuthResponse");
          throw new ConnectError("unknown method SubmitVPNAuthResponse", Code.Unimplemented);
        },
        submitOpenConnectAuthResponse: (req) => {
          calls.push(`submitOpenConnectAuthResponse:${req.endpointTag}:${req.challengeID}`);
          return {};
        },
        submitOpenVPNChallengeResponse: (req) => {
          calls.push(
            `submitOpenVPNChallengeResponse:${req.endpointTag}:${req.challengeID}:${req.username}:${req.password}:${req.secret}`,
          );
          return {};
        },
      });
    });

    const api = new DaemonApi(testServer, "en", identityTranslate, transport);
    const unsubStatus = api.serviceStatus.subscribe(() => {});
    const unsubVPN = api.vpn.subscribe(() => {});

    try {
      await waitForCondition(() => api.vpn.getSnapshot().phase === "active" && api.vpn.getSnapshot().data.loaded);
      expect(api.vpn.getSnapshot().data.endpoints.map((entry) => entry.endpointTag)).toEqual(["oc-1", "ovpn-1"]);

      const ocEndpoint = api.vpn.getSnapshot().data.endpoints[0];
      const ovpnEndpoint = api.vpn.getSnapshot().data.endpoints[1];
      await api.submitVPNAuthResponse(ocEndpoint, "c-1", { case: "form", value: { values: { username: "u" } } });
      await api.submitVPNAuthResponse(ovpnEndpoint, "c-2", {
        case: "form",
        value: { values: { username: "alice", password: "pw", secret: "otp" } },
      });

      expect(calls).toContain("subscribeVPNStatus");
      expect(calls).toContain("subscribeOpenConnectStatus");
      expect(calls).toContain("subscribeOpenVPNStatus");
      expect(calls).toContain("submitOpenConnectAuthResponse:oc-1:c-1");
      expect(calls).toContain("submitOpenVPNChallengeResponse:ovpn-1:c-2:alice:pw:otp");
      expect(calls).not.toContain("submitVPNAuthResponse");
      expect(makeCapabilities(7, api.getUnsupportedCapabilities()).supports("unifiedVPN")).toBe(false);
    } finally {
      unsubVPN();
      unsubStatus();
    }
  });

  it("falls back directly on unary submit Unimplemented and propagates legacy errors", async () => {
    const submitCalls: string[] = [];
    const submitTransport = createRouterTransport(({ service }) => {
      service(StartedService, {
        submitVPNAuthResponse: () => {
          submitCalls.push("submitVPNAuthResponse");
          throw new ConnectError("unknown method SubmitVPNAuthResponse", Code.Unimplemented);
        },
        submitOpenConnectAuthResponse: (req) => {
          submitCalls.push(`submitOpenConnectAuthResponse:${req.endpointTag}:${req.challengeID}`);
          return {};
        },
      });
    });

    const submitApi = new DaemonApi(testServer, "en", identityTranslate, submitTransport);
    const ocEndpoint = create(VPNEndpointStatusSchema, {
      endpointTag: "oc-direct",
      endpointType: "openconnect",
    });

    await submitApi.submitVPNAuthResponse(ocEndpoint, "c-10", {
      case: "form",
      value: { values: { username: "u" } },
    });
    expect(submitCalls).toEqual(["submitVPNAuthResponse", "submitOpenConnectAuthResponse:oc-direct:c-10"]);
    expect(makeCapabilities(7, submitApi.getUnsupportedCapabilities()).supports("unifiedVPN")).toBe(false);

    const ovpnSubmitCalls: string[] = [];
    const ovpnSubmitTransport = createRouterTransport(({ service }) => {
      service(StartedService, {
        submitVPNAuthResponse: () => {
          ovpnSubmitCalls.push("submitVPNAuthResponse");
          throw new ConnectError("unknown method SubmitVPNAuthResponse", Code.Unimplemented);
        },
        submitOpenVPNChallengeResponse: (req) => {
          ovpnSubmitCalls.push(`submitOpenVPNChallengeResponse:${req.endpointTag}:${req.challengeID}`);
          throw new ConnectError("legacy submit unsupported", Code.Unimplemented);
        },
      });
    });

    const ovpnSubmitApi = new DaemonApi(testServer, "en", identityTranslate, ovpnSubmitTransport);
    const ovpnEndpoint = create(VPNEndpointStatusSchema, {
      endpointTag: "ovpn-direct",
      endpointType: "openvpn-client",
    });

    await expect(
      ovpnSubmitApi.submitVPNAuthResponse(ovpnEndpoint, "c-11", {
        case: "form",
        value: { values: { username: "alice", password: "pw" } },
      }),
    ).rejects.toThrow(ConnectError);
    expect(ovpnSubmitCalls).toEqual([
      "submitVPNAuthResponse",
      "submitOpenVPNChallengeResponse:ovpn-direct:c-11",
    ]);
    expect(makeCapabilities(7, ovpnSubmitApi.getUnsupportedCapabilities()).supports("unifiedVPN")).toBe(false);
  });

  it("ignores delayed Unimplemented responses from an older connection generation after reconnect", async () => {
    let upgraded = false;
    const calls: string[] = [];
    let enteredReauth!: () => void;
    let enteredSubmit!: () => void;
    let releaseReauth!: () => void;
    let releaseSubmit!: () => void;
    const startedReauth = new Promise<void>((resolve) => {
      enteredReauth = resolve;
    });
    const startedSubmit = new Promise<void>((resolve) => {
      enteredSubmit = resolve;
    });
    const pendingReauth = new Promise<void>((resolve) => {
      releaseReauth = resolve;
    });
    const pendingSubmit = new Promise<void>((resolve) => {
      releaseSubmit = resolve;
    });

    const transport = createRouterTransport(({ service }) => {
      service(StartedService, {
        getVersion: () =>
          upgraded
            ? { version: "1.15.0-beta.2-reF1nd", apiVersion: 7 }
            : { version: "1.14.0-reF1nd", apiVersion: 6 },
        async *subscribeServiceStatus(_req, ctx) {
          yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
          await waitForAbort(ctx.signal);
        },
        async *subscribeVPNStatus(_req, ctx) {
          yield create(VPNStatusUpdateSchema, {
            endpoints: [create(VPNEndpointStatusSchema, { endpointTag: upgraded ? "unified-new" : "unified-old" })],
          });
          await waitForAbort(ctx.signal);
        },
        async tailscaleReauthenticate() {
          if (!upgraded) {
            enteredReauth();
            await pendingReauth;
            throw new ConnectError("unknown method TailscaleReauthenticate", Code.Unimplemented);
          }
          calls.push("tailscaleReauthenticate:new");
          return {};
        },
        async submitVPNAuthResponse() {
          if (!upgraded) {
            enteredSubmit();
            await pendingSubmit;
            throw new ConnectError("unknown method SubmitVPNAuthResponse", Code.Unimplemented);
          }
          calls.push("submitVPNAuthResponse:new");
          return {};
        },
        submitOpenConnectAuthResponse: () => {
          calls.push("submitOpenConnectAuthResponse:legacy");
          return {};
        },
      });
    });

    const api = new DaemonApi(testServer, "en", identityTranslate, transport);
    const unsubStatus = api.serviceStatus.subscribe(() => {});
    const unsubVPN = api.vpn.subscribe(() => {});
    const ocEndpoint = create(VPNEndpointStatusSchema, {
      endpointTag: "oc-1",
      endpointType: "openconnect",
    });

    try {
      await waitForCondition(
        () => api.vpn.getSnapshot().data.endpoints[0]?.endpointTag === "unified-old",
      );

      const staleReauth = api.tailscaleReauthenticate("ts-1");
      const staleSubmit = api.submitVPNAuthResponse(ocEndpoint, "old-1", {
        case: "form",
        value: { values: { username: "u" } },
      });
      await Promise.all([startedReauth, startedSubmit]);

      upgraded = true;
      api.reconnectNow();
      await waitForCondition(
        () => api.vpn.getSnapshot().data.endpoints[0]?.endpointTag === "unified-new",
      );

      releaseReauth();
      releaseSubmit();

      await expect(staleReauth).rejects.toThrow(ConnectError);
      await expect(staleSubmit).rejects.toThrow(ConnectError);

      expect(
        makeCapabilities(7, api.getUnsupportedCapabilities()).supports("tailscaleReauthenticate"),
      ).toBe(true);
      expect(makeCapabilities(7, api.getUnsupportedCapabilities()).supports("unifiedVPN")).toBe(true);

      await api.submitVPNAuthResponse(ocEndpoint, "new-1", {
        case: "form",
        value: { values: { username: "u" } },
      });
      await api.tailscaleReauthenticate("ts-1");

      expect(calls).toEqual([
        "submitVPNAuthResponse:new",
        "tailscaleReauthenticate:new",
      ]);
    } finally {
      unsubVPN();
      unsubStatus();
    }
  });

  it("clears stale VPN endpoints on reconnect when the legacy fallback fails", async () => {
    let failLegacy = false;
    const transport = createRouterTransport(({ service }) => {
      service(StartedService, {
        getVersion: () => ({ version: "1.15.0-beta.2-reF1nd", apiVersion: 7 }),
        async *subscribeServiceStatus(_req, ctx) {
          yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
          await waitForAbort(ctx.signal);
        },
        async *subscribeVPNStatus(_req, ctx) {
          if (failLegacy) {
            throw new ConnectError("unknown method SubscribeVPNStatus", Code.Unimplemented);
          }
          yield create(VPNStatusUpdateSchema, {
            endpoints: [create(VPNEndpointStatusSchema, { endpointTag: "stale-ep" })],
          });
          await waitForAbort(ctx.signal);
        },
        subscribeOpenConnectStatus() {
          return failingStream(() => new ConnectError("forbidden", Code.PermissionDenied));
        },
        subscribeOpenVPNStatus() {
          return emptyStream(() => {});
        },
      });
    });

    const api = new DaemonApi(testServer, "en", identityTranslate, transport);
    const unsubStatus = api.serviceStatus.subscribe(() => {});
    const unsubVPN = api.vpn.subscribe(() => {});

    try {
      await waitForCondition(
        () => api.vpn.getSnapshot().data.endpoints[0]?.endpointTag === "stale-ep",
      );

      failLegacy = true;
      api.reconnectNow();

      await waitForCondition(() => api.vpn.getSnapshot().phase === "error");
      expect(api.vpn.getSnapshot().errorCode).toBe(Code.PermissionDenied);
      expect(api.vpn.getSnapshot().data.loaded).toBe(false);
      expect(api.vpn.getSnapshot().data.endpoints).toEqual([]);
    } finally {
      unsubVPN();
      unsubStatus();
    }
  });

  it("does not fall back to legacy VPN on non-Unimplemented errors", async () => {
    const calls: string[] = [];
    const transport = createRouterTransport(({ service }) => {
      service(StartedService, {
        getVersion: () => ({ version: "1.15.0-beta.2-reF1nd", apiVersion: 7 }),
        async *subscribeServiceStatus(_req, ctx) {
          yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
          await waitForAbort(ctx.signal);
        },
        subscribeVPNStatus() {
          return failingStream(() => {
            calls.push("subscribeVPNStatus");
            return new ConnectError("forbidden", Code.PermissionDenied);
          });
        },
        subscribeOpenConnectStatus() {
          return emptyStream(() => {
            calls.push("subscribeOpenConnectStatus");
          });
        },
        subscribeOpenVPNStatus() {
          return emptyStream(() => {
            calls.push("subscribeOpenVPNStatus");
          });
        },
      });
    });

    const api = new DaemonApi(testServer, "en", identityTranslate, transport);
    const unsubStatus = api.serviceStatus.subscribe(() => {});
    const unsubVPN = api.vpn.subscribe(() => {});

    try {
      await waitForCondition(() => api.vpn.getSnapshot().phase === "error");
      expect(api.vpn.getSnapshot().errorCode).toBe(Code.PermissionDenied);
      expect(calls).not.toContain("subscribeOpenConnectStatus");
      expect(calls).not.toContain("subscribeOpenVPNStatus");
    } finally {
      unsubVPN();
      unsubStatus();
    }
  });

  it("re-evaluates unified VPN and unsupported capabilities after reconnect", async () => {
    let upgraded = false;
    const transport = createRouterTransport(({ service }) => {
      service(StartedService, {
        getVersion: () =>
          upgraded
            ? { version: "1.15.0-beta.2-reF1nd", apiVersion: 7 }
            : { version: "1.14.0-reF1nd", apiVersion: 6 },
        async *subscribeServiceStatus(_req, ctx) {
          yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
          await waitForAbort(ctx.signal);
        },
        async *subscribeVPNStatus(_req, ctx) {
          if (!upgraded) {
            throw new ConnectError("unknown method SubscribeVPNStatus", Code.Unimplemented);
          }
          yield create(VPNStatusUpdateSchema, {
            endpoints: [create(VPNEndpointStatusSchema, { endpointTag: "unified-1" })],
          });
          await waitForAbort(ctx.signal);
        },
        async *subscribeOpenConnectStatus(_req, ctx) {
          yield create(OpenConnectStatusUpdateSchema, {
            endpoints: [create(OpenConnectEndpointStatusSchema, { endpointTag: "legacy-oc" })],
          });
          await waitForAbort(ctx.signal);
        },
        async *subscribeOpenVPNStatus(_req, ctx) {
          yield create(OpenVPNStatusUpdateSchema, { endpoints: [] });
          await waitForAbort(ctx.signal);
        },
        tailscaleReauthenticate: () => {
          if (!upgraded) {
            throw new ConnectError("unknown method TailscaleReauthenticate", Code.Unimplemented);
          }
          return {};
        },
      });
    });

    const api = new DaemonApi(testServer, "en", identityTranslate, transport);
    const unsubStatus = api.serviceStatus.subscribe(() => {});
    const unsubVPN = api.vpn.subscribe(() => {});

    try {
      await waitForCondition(
        () => api.vpn.getSnapshot().data.endpoints[0]?.endpointTag === "legacy-oc",
      );

      await expect(api.tailscaleReauthenticate("ts-1")).rejects.toThrow(ConnectError);
      expect(
        makeCapabilities(6, api.getUnsupportedCapabilities()).supports("tailscaleReauthenticate"),
      ).toBe(false);

      upgraded = true;
      api.reconnectNow();

      await waitForCondition(
        () => api.vpn.getSnapshot().data.endpoints[0]?.endpointTag === "unified-1",
      );
      expect(
        makeCapabilities(7, api.getUnsupportedCapabilities()).supports("tailscaleReauthenticate"),
      ).toBe(true);
      await expect(api.tailscaleReauthenticate("ts-1")).resolves.toBeUndefined();
    } finally {
      unsubVPN();
      unsubStatus();
    }
  });

  it("ignores delayed Unimplemented responses while replacement getVersion is pending or after unsubscribe", async () => {
    for (const scenario of ["pending-reconnect", "unsubscribed"] as const) {
      let versionCalls = 0;
      const calls: string[] = [];
      let enteredReauth!: () => void;
      let enteredSubmit!: () => void;
      let releaseReauth!: () => void;
      let releaseSubmit!: () => void;
      let releaseSecondVersion!: () => void;
      const startedReauth = new Promise<void>((resolve) => {
        enteredReauth = resolve;
      });
      const startedSubmit = new Promise<void>((resolve) => {
        enteredSubmit = resolve;
      });
      const pendingReauth = new Promise<void>((resolve) => {
        releaseReauth = resolve;
      });
      const pendingSubmit = new Promise<void>((resolve) => {
        releaseSubmit = resolve;
      });
      const pendingSecondVersion = new Promise<void>((resolve) => {
        releaseSecondVersion = resolve;
      });

      const transport = createRouterTransport(({ service }) => {
        service(StartedService, {
          async getVersion() {
            versionCalls += 1;
            if (versionCalls > 1) {
              await pendingSecondVersion;
            }
            return { version: "1.15.0-beta.2-reF1nd", apiVersion: 7 };
          },
          async *subscribeServiceStatus(_req, ctx) {
            yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
            await waitForAbort(ctx.signal);
          },
          async tailscaleReauthenticate() {
            enteredReauth();
            await pendingReauth;
            throw new ConnectError("unknown method TailscaleReauthenticate", Code.Unimplemented);
          },
          async submitVPNAuthResponse() {
            enteredSubmit();
            await pendingSubmit;
            throw new ConnectError("unknown method SubmitVPNAuthResponse", Code.Unimplemented);
          },
          submitOpenConnectAuthResponse: () => {
            calls.push("submitOpenConnectAuthResponse");
            return {};
          },
        });
      });

      const api = new DaemonApi(testServer, "en", identityTranslate, transport);
      let unsubStatus: (() => void) | null = api.serviceStatus.subscribe(() => {});
      const ocEndpoint = create(VPNEndpointStatusSchema, {
        endpointTag: "oc-1",
        endpointType: "openconnect",
      });

      try {
        await waitForCondition(() => api.serviceStatus.getSnapshot().phase === "active");

        const staleReauth = api.tailscaleReauthenticate("ts-1");
        const staleSubmit = api.submitVPNAuthResponse(ocEndpoint, "old-1", {
          case: "form",
          value: { values: { username: "u" } },
        });
        await Promise.all([startedReauth, startedSubmit]);

        if (scenario === "pending-reconnect") {
          api.reconnectNow();
          await waitForCondition(() => versionCalls === 2);
        } else {
          unsubStatus();
          unsubStatus = null;
        }

        releaseReauth();
        releaseSubmit();

        await expect(staleReauth).rejects.toThrow(ConnectError);
        await expect(staleSubmit).rejects.toThrow(ConnectError);

        expect(calls).toEqual([]);
        expect(api.getUnsupportedCapabilities().size).toBe(0);
      } finally {
        releaseSecondVersion();
        unsubStatus?.();
      }
    }
  });

  it("clears stale VPN endpoints on inline fallback failure and preserves them on same-mode reconnect", async () => {
    let throwAfterYield = false;
    let holdNextVPN = false;
    let releaseHeldVPN!: () => void;
    let vpnSubscriptions = 0;
    const pendingHeldVPN = new Promise<void>((resolve) => {
      releaseHeldVPN = resolve;
    });

    const transport = createRouterTransport(({ service }) => {
      service(StartedService, {
        getVersion: () => ({ version: "1.15.0-beta.2-reF1nd", apiVersion: 7 }),
        async *subscribeServiceStatus(_req, ctx) {
          yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
          await waitForAbort(ctx.signal);
        },
        async *subscribeVPNStatus(_req, ctx) {
          vpnSubscriptions += 1;
          if (holdNextVPN) {
            holdNextVPN = false;
            await pendingHeldVPN;
          }
          yield create(VPNStatusUpdateSchema, {
            endpoints: [create(VPNEndpointStatusSchema, { endpointTag: "unified-ep" })],
          });
          if (throwAfterYield) {
            throw new ConnectError("unknown method SubscribeVPNStatus", Code.Unimplemented);
          }
          await waitForAbort(ctx.signal);
        },
        subscribeOpenConnectStatus() {
          return failingStream(() => new ConnectError("forbidden", Code.PermissionDenied));
        },
        subscribeOpenVPNStatus() {
          return emptyStream(() => {});
        },
      });
    });

    const api = new DaemonApi(testServer, "en", identityTranslate, transport);
    const unsubStatus = api.serviceStatus.subscribe(() => {});
    const unsubVPN = api.vpn.subscribe(() => {});

    try {
      await waitForCondition(
        () =>
          api.serviceStatus.getSnapshot().phase === "active" &&
          api.vpn.getSnapshot().data.endpoints[0]?.endpointTag === "unified-ep",
      );

      // Visibility-triggered reconnect staying on unified VPN keeps existing endpoint mounted.
      const beforeReconnect = vpnSubscriptions;
      holdNextVPN = true;
      api.reconnectNow();
      await waitForCondition(() => vpnSubscriptions > beforeReconnect);
      expect(api.vpn.getSnapshot().data.endpoints[0]?.endpointTag).toBe("unified-ep");
      releaseHeldVPN();

      // Inline fallback after unified stream already yielded clears stale endpoint on legacy failure.
      throwAfterYield = true;
      api.reconnectNow();
      await waitForCondition(() => api.vpn.getSnapshot().phase === "error");
      expect(api.vpn.getSnapshot().errorCode).toBe(Code.PermissionDenied);
      expect(api.vpn.getSnapshot().data.loaded).toBe(false);
      expect(api.vpn.getSnapshot().data.endpoints).toEqual([]);
    } finally {
      releaseHeldVPN();
      unsubVPN();
      unsubStatus();
    }
  });

  it("preserves legacy VPN challenges across reconnects on unchanged reF1nd API 6 and 7 servers", async () => {
    for (const apiVersion of [6, 7] as const) {
      let holdUnifiedProbe = false;
      let holdLegacyResponse = false;
      let unifiedCalls = 0;
      let legacyCalls = 0;
      let releaseUnifiedProbe!: () => void;
      let releaseLegacyResponse!: () => void;
      const pendingUnifiedProbe = new Promise<void>((resolve) => {
        releaseUnifiedProbe = resolve;
      });
      const pendingLegacyResponse = new Promise<void>((resolve) => {
        releaseLegacyResponse = resolve;
      });

      const transport = createRouterTransport(({ service }) => {
        service(StartedService, {
          getVersion: () => ({
            version: apiVersion === 6 ? "1.14.0-reF1nd" : "1.15.0-beta.1-reF1nd",
            apiVersion,
          }),
          async *subscribeServiceStatus(_req, ctx) {
            yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
            await waitForAbort(ctx.signal);
          },
          subscribeVPNStatus() {
            return {
              [Symbol.asyncIterator]() {
                unifiedCalls += 1;
                const shouldHold = holdUnifiedProbe;
                if (shouldHold) {
                  holdUnifiedProbe = false;
                }
                return {
                  async next() {
                    if (shouldHold) {
                      await pendingUnifiedProbe;
                    }
                    throw new ConnectError("unknown method SubscribeVPNStatus", Code.Unimplemented);
                  },
                };
              },
            };
          },
          async *subscribeOpenConnectStatus(_req, ctx) {
            legacyCalls += 1;
            if (holdLegacyResponse) {
              holdLegacyResponse = false;
              await pendingLegacyResponse;
            }
            yield create(OpenConnectStatusUpdateSchema, {
              endpoints: [create(OpenConnectEndpointStatusSchema, { endpointTag: "legacy-oc" })],
            });
            await waitForAbort(ctx.signal);
          },
          async *subscribeOpenVPNStatus(_req, ctx) {
            yield create(OpenVPNStatusUpdateSchema, { endpoints: [] });
            await waitForAbort(ctx.signal);
          },
        });
      });

      const api = new DaemonApi(testServer, "en", identityTranslate, transport);
      const unsubStatus = api.serviceStatus.subscribe(() => {});
      const unsubVPN = api.vpn.subscribe(() => {});

      try {
        await waitForCondition(
          () =>
            api.serviceStatus.getSnapshot().phase === "active" &&
            api.vpn.getSnapshot().phase === "active" &&
            api.vpn.getSnapshot().data.endpoints[0]?.endpointTag === "legacy-oc",
        );

        const unifiedBefore = unifiedCalls;
        const legacyBefore = legacyCalls;
        holdUnifiedProbe = true;
        holdLegacyResponse = true;
        api.reconnectNow();

        // While unified probe is pending, existing legacy endpoint stays mounted.
        await waitForCondition(() => unifiedCalls > unifiedBefore);
        expect(api.vpn.getSnapshot().data.endpoints[0]?.endpointTag).toBe("legacy-oc");

        // After unified returns Unimplemented and while replacement legacy stream is pending,
        // existing legacy endpoint still stays mounted.
        releaseUnifiedProbe();
        await waitForCondition(() => legacyCalls > legacyBefore);
        expect(api.vpn.getSnapshot().data.endpoints[0]?.endpointTag).toBe("legacy-oc");

        releaseLegacyResponse();
        await waitForCondition(() => api.vpn.getSnapshot().phase === "active");
        expect(api.vpn.getSnapshot().data.endpoints[0]?.endpointTag).toBe("legacy-oc");
      } finally {
        releaseUnifiedProbe();
        releaseLegacyResponse();
        unsubVPN();
        unsubStatus();
      }
    }
  });

  it("ignores queued legacy sibling updates after the other legacy stream fails terminally", async () => {
    let openConnectFailed = false;
    let releaseOpenVPN!: () => void;
    const pendingOpenVPN = new Promise<void>((resolve) => {
      releaseOpenVPN = resolve;
    });

    const transport = createRouterTransport(({ service }) => {
      service(StartedService, {
        getVersion: () => ({ version: "1.14.0-reF1nd", apiVersion: 6 }),
        async *subscribeServiceStatus(_req, ctx) {
          yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
          await waitForAbort(ctx.signal);
        },
        async *subscribeOpenConnectStatus() {
          yield create(OpenConnectStatusUpdateSchema, {
            endpoints: [create(OpenConnectEndpointStatusSchema, { endpointTag: "oc-1" })],
          });
          openConnectFailed = true;
          throw new ConnectError("forbidden", Code.PermissionDenied);
        },
        async *subscribeOpenVPNStatus() {
          await pendingOpenVPN;
          yield create(OpenVPNStatusUpdateSchema, {
            endpoints: [create(OpenVPNEndpointStatusSchema, { endpointTag: "ovpn-1" })],
          });
        },
      });
    });

    const api = new DaemonApi(testServer, "en", identityTranslate, transport);
    const unsubStatus = api.serviceStatus.subscribe(() => {});
    const unsubVPN = api.vpn.subscribe(() => {});

    try {
      await waitForCondition(() => openConnectFailed && api.vpn.getSnapshot().phase === "error");
      releaseOpenVPN();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(api.vpn.getSnapshot().phase).toBe("error");
      expect(api.vpn.getSnapshot().errorCode).toBe(Code.PermissionDenied);
    } finally {
      releaseOpenVPN();
      unsubVPN();
      unsubStatus();
    }
  });

  it("does not mark tailscaleReauthenticate unsupported on transient errors", async () => {
    const transport = createRouterTransport(({ service }) => {
      service(StartedService, {
        tailscaleReauthenticate: () => {
          throw new ConnectError("temporary outage", Code.Unavailable);
        },
      });
    });

    const api = new DaemonApi(testServer, "en", identityTranslate, transport);
    await expect(api.tailscaleReauthenticate("ts-1")).rejects.toThrow(ConnectError);
    expect(
      makeCapabilities(6, api.getUnsupportedCapabilities()).supports("tailscaleReauthenticate"),
    ).toBe(true);
  });

  it("converts deprecated unified openURL to links and prefers explicit links when both exist", async () => {
    const transport = createRouterTransport(({ service }) => {
      service(StartedService, {
        getVersion: () => ({ version: "1.15.0-beta.7-reF1nd", apiVersion: 7 }),
        async *subscribeServiceStatus(_req, ctx) {
          yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
          await waitForAbort(ctx.signal);
        },
        async *subscribeVPNStatus(_req, ctx) {
          yield create(VPNStatusUpdateSchema, {
            endpoints: [
              create(VPNEndpointStatusSchema, {
                endpointTag: "legacy-url-ep",
                endpointType: "openvpn-client",
                authChallenge: create(VPNAuthChallengeSchema, {
                  id: "c-old",
                  openURL: "https://auth.example.com/old",
                }),
              }),
              create(VPNEndpointStatusSchema, {
                endpointTag: "links-ep",
                endpointType: "netbird",
                authChallenge: create(VPNAuthChallengeSchema, {
                  id: "c-new",
                  openURL: "https://auth.example.com/deprecated-fallback",
                  deadline: 1700000000n,
                  challenge: {
                    case: "links",
                    value: create(VPNAuthLinksSchema, {
                      urls: [
                        { url: "https://auth.example.com/local", local: true },
                        { url: "https://auth.example.com/device", code: "ABCD-1234" },
                      ],
                      canRequestDeviceCode: true,
                    }),
                  },
                }),
              }),
            ],
          });
          await waitForAbort(ctx.signal);
        },
      });
    });

    const api = new DaemonApi(testServer, "en", identityTranslate, transport);
    const unsubStatus = api.serviceStatus.subscribe(() => {});
    const unsubVPN = api.vpn.subscribe(() => {});

    try {
      await waitForCondition(() => api.vpn.getSnapshot().data.endpoints.length === 2);
      const [legacyURLEp, linksEp] = api.vpn.getSnapshot().data.endpoints;

      expect(legacyURLEp.authChallenge?.challenge.case).toBe("links");
      if (legacyURLEp.authChallenge?.challenge.case === "links") {
        expect(legacyURLEp.authChallenge.challenge.value.urls).toHaveLength(1);
        expect(legacyURLEp.authChallenge.challenge.value.urls[0].url).toBe(
          "https://auth.example.com/old",
        );
      }

      expect(linksEp.authChallenge?.deadline).toBe(1700000000n);
      expect(linksEp.authChallenge?.challenge.case).toBe("links");
      if (linksEp.authChallenge?.challenge.case === "links") {
        expect(linksEp.authChallenge.challenge.value.canRequestDeviceCode).toBe(true);
        expect(linksEp.authChallenge.challenge.value.urls).toHaveLength(2);
        expect(linksEp.authChallenge.challenge.value.urls[0]).toMatchObject({
          url: "https://auth.example.com/local",
          local: true,
        });
        expect(linksEp.authChallenge.challenge.value.urls[1]).toMatchObject({
          url: "https://auth.example.com/device",
          code: "ABCD-1234",
        });
      }
    } finally {
      unsubVPN();
      unsubStatus();
    }
  });

  it("converts legacy OpenVPN open-url challenge into links", async () => {
    const transport = createRouterTransport(({ service }) => {
      service(StartedService, {
        getVersion: () => ({ version: "1.14.0-reF1nd", apiVersion: 6 }),
        async *subscribeServiceStatus(_req, ctx) {
          yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
          await waitForAbort(ctx.signal);
        },
        subscribeVPNStatus() {
          return failingStream(
            () => new ConnectError("unknown method SubscribeVPNStatus", Code.Unimplemented),
          );
        },
        async *subscribeOpenConnectStatus(_req, ctx) {
          yield create(OpenConnectStatusUpdateSchema, { endpoints: [] });
          await waitForAbort(ctx.signal);
        },
        async *subscribeOpenVPNStatus(_req, ctx) {
          yield create(OpenVPNStatusUpdateSchema, {
            endpoints: [
              create(OpenVPNEndpointStatusSchema, {
                endpointTag: "ovpn-url",
                challenge: create(OpenVPNChallengeSchema, {
                  id: "ovpn-c1",
                  kind: "open-url",
                  url: "https://ovpn.example.com/sso",
                  deadline: 1800000000n,
                }),
              }),
            ],
          });
          await waitForAbort(ctx.signal);
        },
      });
    });

    const api = new DaemonApi(testServer, "en", identityTranslate, transport);
    const unsubStatus = api.serviceStatus.subscribe(() => {});
    const unsubVPN = api.vpn.subscribe(() => {});

    try {
      await waitForCondition(() => api.vpn.getSnapshot().data.endpoints.length === 1);
      const ep = api.vpn.getSnapshot().data.endpoints[0];
      expect(ep.authChallenge?.deadline).toBe(1800000000n);
      expect(ep.authChallenge?.challenge.case).toBe("links");
      if (ep.authChallenge?.challenge.case === "links") {
        expect(ep.authChallenge.challenge.value.urls).toHaveLength(1);
        expect(ep.authChallenge.challenge.value.urls[0].url).toBe("https://ovpn.example.com/sso");
      }
    } finally {
      unsubVPN();
      unsubStatus();
    }
  });

  it("keeps unifiedVPN and NetBird active when direct requestVPNDeviceCode fails with Unimplemented", async () => {
    const deviceCodeTargets: Array<{ endpointTag: string; challengeID: string }> = [];
    let failDeviceCode = false;
    const transport = createRouterTransport(({ service }) => {
      service(StartedService, {
        getVersion: () => ({ version: "1.15.0-beta.7-reF1nd", apiVersion: 7 }),
        async *subscribeServiceStatus(_req, ctx) {
          yield create(ServiceStatusSchema, { status: ServiceStatus_Type.STARTED });
          await waitForAbort(ctx.signal);
        },
        async *subscribeVPNStatus(_req, ctx) {
          yield create(VPNStatusUpdateSchema, {
            endpoints: [
              create(VPNEndpointStatusSchema, {
                endpointTag: "nb-1",
                endpointType: "netbird",
                protocolName: "NetBird",
              }),
            ],
          });
          await waitForAbort(ctx.signal);
        },
        requestVPNDeviceCode(req) {
          deviceCodeTargets.push({ endpointTag: req.endpointTag, challengeID: req.challengeID });
          if (failDeviceCode) {
            throw new ConnectError("unknown method RequestVPNDeviceCode", Code.Unimplemented);
          }
          return {};
        },
      });
    });

    const api = new DaemonApi(testServer, "en", identityTranslate, transport);
    const unsubStatus = api.serviceStatus.subscribe(() => {});
    const unsubVPN = api.vpn.subscribe(() => {});

    try {
      await waitForCondition(
        () => api.vpn.getSnapshot().data.endpoints[0]?.endpointTag === "nb-1",
      );

      await api.client.requestVPNDeviceCode({ endpointTag: "nb-1", challengeID: "chal-1" });
      expect(deviceCodeTargets).toEqual([{ endpointTag: "nb-1", challengeID: "chal-1" }]);

      failDeviceCode = true;
      await expect(
        api.client.requestVPNDeviceCode({ endpointTag: "nb-1", challengeID: "chal-2" }),
      ).rejects.toThrow(ConnectError);

      // Device code failure must NOT mark unifiedVPN unsupported or drop NetBird endpoints.
      expect(makeCapabilities(7, api.getUnsupportedCapabilities()).supports("unifiedVPN")).toBe(true);
      expect(api.vpn.getSnapshot().data.endpoints[0]?.endpointTag).toBe("nb-1");
    } finally {
      unsubVPN();
      unsubStatus();
    }
  });
});
