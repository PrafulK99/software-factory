import type { InboundDelivery } from "@agentrail/intake";
import { describe, expect, it } from "vitest";
import { createHooksHandler } from "../src/hooks.ts";

function openBody() {
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const init = { method: "POST", body: stream.readable, duplex: "half" } as RequestInit;
  return {
    request: new Request("http://localhost/hooks/v1/alerts", init),
    writer: stream.writable.getWriter(),
  };
}

describe("webhook listener", () => {
  it("passes the original bytes and waits for the intake receipt", async () => {
    const body = new Uint8Array([0xff, 0x0a, 0x00]);
    const committed = Promise.withResolvers<"accepted">();
    const received = Promise.withResolvers<InboundDelivery>();
    const fetch = createHooksHandler({
      sources: new Set(["alerts"]),
      now: () => 42,
      async receive(delivery) {
        received.resolve(delivery);
        return committed.promise;
      },
    });
    const response = fetch(
      new Request("http://localhost/hooks/v1/alerts", {
        method: "POST",
        headers: { "X-Test-Signature": "test-signature" },
        body,
      }),
    );
    const delivery = await received.promise;
    expect({ ...delivery, body: [...delivery.body] }).toEqual({
      transport: "webhook",
      sourceId: "alerts",
      receivedAt: 42,
      headers: { "x-test-signature": "test-signature" },
      body: [...body],
    });
    let answered = false;
    void response.then(() => {
      answered = true;
    });
    await Promise.resolve();
    expect(answered).toBe(false);
    committed.resolve("accepted");
    const accepted = await response;
    expect(accepted.status).toBe(200);
    expect(await accepted.text()).toBe("");
  });

  it("returns a provider reply only after intake accepts the delivery", async () => {
    const fetch = createHooksHandler({
      sources: new Set(["alerts"]),
      async receive() {
        return {
          outcome: "accepted",
          reply: {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
            body: "test-challenge",
          },
        };
      },
    });
    const accepted = await fetch(
      new Request("http://localhost/hooks/v1/alerts", { method: "POST", body: "{}" }),
    );
    expect(accepted.status).toBe(200);
    expect(accepted.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await accepted.text()).toBe("test-challenge");

    const refused = createHooksHandler({
      sources: new Set(["alerts"]),
      async receive() {
        return {
          outcome: "unauthorized",
          reply: { status: 200, body: "test-challenge" },
        };
      },
    });
    const unauthorized = await refused(
      new Request("http://localhost/hooks/v1/alerts", { method: "POST", body: "{}" }),
    );
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.text()).toBe("");
  });

  it("treats unknown routes and oversized bodies as HTTP errors before intake", async () => {
    const fetch = createHooksHandler({
      sources: new Set(["alerts"]),
      async receive() {
        throw Error("Unexpected delivery");
      },
    });
    const request = (path: string, body?: Uint8Array<ArrayBuffer>) =>
      new Request(`http://localhost${path}`, { method: "POST", ...(body ? { body } : {}) });
    expect((await fetch(request("/hooks/v1/unknown"))).status).toBe(404);
    expect((await fetch(request("/api/v0/runs"))).status).toBe(404);
    expect((await fetch(request("/hooks/v1/alerts", new Uint8Array(1024 * 1024 + 1)))).status).toBe(
      413,
    );
  });

  it("limits simultaneous body reads and reuses capacity when a read finishes", async () => {
    const limits = { maxPendingBodies: 1 };
    const fetch = createHooksHandler({
      ...limits,
      sources: new Set(["alerts"]),
      async receive() {
        return "accepted";
      },
    });
    const send = () => fetch(new Request("http://localhost/hooks/v1/alerts", { method: "POST" }));
    const { request, writer } = openBody();
    const pending = fetch(request);
    try {
      expect((await send()).status).toBe(503);
    } finally {
      await writer.close();
      await pending;
    }
    expect((await send()).status).toBe(200);
  });

  it("cancels an expired body read and releases its capacity", async () => {
    const deadline = new AbortController();
    const limits = { maxPendingBodies: 1, bodyDeadline: () => deadline.signal };
    const fetch = createHooksHandler({
      ...limits,
      sources: new Set(["alerts"]),
      async receive() {
        return "accepted";
      },
    });
    const { request, writer } = openBody();
    const pending = fetch(request);
    deadline.abort();
    // Give stream cancellation a turn before closing the test fixture if cancellation failed.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const cancelled = await writer.close().then(
      () => false,
      () => true,
    );
    expect((await pending).status).toBe(408);
    expect(cancelled).toBe(true);
    const response = await fetch(new Request(request.url, { method: "POST" }));
    expect(response.status).toBe(200);
  });
});
