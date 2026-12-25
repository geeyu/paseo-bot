import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { ClientRequest, IncomingMessage } from "node:http";
import type { RequestOptions as HttpsRequestOptions } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  extractMarkdownImages,
  isPrivateOrReservedIp,
  materializeExtractedImages,
  prepareOutboundImages,
  type PinnedHttpRequestFn,
} from "../../server/channels/card-renderer.ts";

describe("card-renderer SSRF hardening, streaming byte cap, and DNS rebinding pinning", () => {
  it("blocks newly covered IPv6 reserved ranges while allowing public IPv6 literals", () => {
    // RFC 2765 ::ffff:0:0:0/96 (IPv4-translated)
    assert.equal(isPrivateOrReservedIp("::ffff:0:127.0.0.1"), true);
    assert.equal(isPrivateOrReservedIp("::ffff:0:8.8.8.8"), true);
    assert.equal(isPrivateOrReservedIp("::ffff:0:0:1"), true);
    assert.equal(isPrivateOrReservedIp("0:0:0:0:ffff:0:5db8:d822"), true);

    // RFC 8215 64:ff9b:1::/48 (Local-Use IPv4/IPv6 Translation Prefix)
    assert.equal(isPrivateOrReservedIp("64:ff9b:1::1"), true);
    assert.equal(isPrivateOrReservedIp("64:ff9b:1::8.8.8.8"), true);
    assert.equal(isPrivateOrReservedIp("64:ff9b:1:abcd::42"), true);

    // RFC 3056 2002::/16 (6to4)
    assert.equal(isPrivateOrReservedIp("2002:7f00:0001::1"), true);
    assert.equal(isPrivateOrReservedIp("2002:0a00:0001::1"), true);
    assert.equal(isPrivateOrReservedIp("2002:5db8:d822::1"), true);

    // RFC 6666 100::/64 (Discard-Only Address Block)
    assert.equal(isPrivateOrReservedIp("100::"), true);
    assert.equal(isPrivateOrReservedIp("100::1"), true);
    assert.equal(isPrivateOrReservedIp("100::ffff:ffff:ffff:ffff"), true);

    // Public IPv6 and adjacent non-discard ranges remain allowed
    assert.equal(isPrivateOrReservedIp("2606:4700:4700::1111"), false);
    assert.equal(isPrivateOrReservedIp("2001:4860:4860::8888"), false);
    assert.equal(isPrivateOrReservedIp("100:0:0:1::1"), false);
    assert.equal(isPrivateOrReservedIp("64:ff9b::93.184.216.34"), false);
    assert.equal(isPrivateOrReservedIp("64:ff9b::127.0.0.1"), true);
  });

  it("pre-checks Content-Length and aborts unbounded chunked fetch streams past maxBytes without OOM", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-card-stream-cap-"));
    try {
      // 1. Pre-check rejects declared Content-Length > maxBytes without pulling stream body
      let pullCallsDeclared = 0;
      let cancelledDeclared = false;
      const declaredStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pullCallsDeclared += 1;
          controller.enqueue(new Uint8Array(256));
        },
        cancel() {
          cancelledDeclared = true;
        },
      });
      const { images: img1 } = extractMarkdownImages("![big](https://cdn.example.com/big.png)");
      const res1 = await materializeExtractedImages(img1, dir, {
        maxBytes: 1024,
        fetchImpl: (async () =>
          new Response(declaredStream, {
            status: 200,
            headers: { "content-type": "image/png", "content-length": "4096" },
          })) as unknown as typeof fetch,
      });
      assert.equal(res1.length, 0);
      assert.equal(cancelledDeclared, true);
      assert.ok(pullCallsDeclared <= 1, `should not consume body past Content-Length pre-check (pulls=${pullCallsDeclared})`);

      // 2. Chunked stream without Content-Length exceeding maxBytes is cancelled immediately mid-stream
      let chunksProduced = 0;
      let streamCancelled = false;
      const infiniteStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksProduced += 1;
          // Each chunk is 400 bytes; 3 chunks = 1200 > maxBytes (1024)
          controller.enqueue(new Uint8Array(400).fill(0x41));
        },
        cancel() {
          streamCancelled = true;
        },
      });
      const { images: img2 } = extractMarkdownImages("![stream](https://cdn.example.com/huge-chunked.png)");
      const res2 = await materializeExtractedImages(img2, dir, {
        maxBytes: 1024,
        fetchImpl: (async () =>
          new Response(infiniteStream, {
            status: 200,
            headers: { "content-type": "image/png" },
          })) as unknown as typeof fetch,
      });
      assert.equal(res2.length, 0);
      assert.equal(streamCancelled, true, "reader.cancel() must be invoked immediately when exceeding maxBytes");
      assert.ok(chunksProduced <= 4, `streaming cutoff must stop early without buffering huge stream (chunks=${chunksProduced})`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pins TCP lookup to first verified public IP, preserves TLS SNI & Host, blocks SSRF redirects, and truncates oversized pinned streams", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-card-pinned-"));
    try {
      // Scenario A: DNS Rebinding TOCTOU — second dnsLookup would return 127.0.0.1,
      // but pinned request must resolve only once and pin lookup to 93.184.216.34.
      let dnsCalls = 0;
      const capturedReqOpts: Array<{ protocol: string; opts: HttpsRequestOptions }> = [];
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

      const fakePinnedRequest: PinnedHttpRequestFn = (protocol, opts, callback) => {
        capturedReqOpts.push({ protocol, opts });
        const req = new EventEmitter() as unknown as ClientRequest;
        req.destroy = () => req;
        req.end = () => {
          const res = new EventEmitter() as unknown as IncomingMessage;
          res.statusCode = 200;
          res.headers = { "content-type": "image/png" };
          res.resume = () => res;
          res.destroy = () => res;
          queueMicrotask(() => {
            callback(res);
            res.emit("data", pngBytes);
            res.emit("end");
          });
          return req;
        };
        return req;
      };

      const { images } = extractMarkdownImages("![safe](https://cdn.rebind.test/photo.png)");
      const okItems = await materializeExtractedImages(images, dir, {
        maxBytes: 1024,
        dnsLookup: async () => {
          dnsCalls += 1;
          if (dnsCalls === 1) return [{ address: "93.184.216.34", family: 4 }];
          return [{ address: "127.0.0.1", family: 4 }];
        },
        httpRequestImpl: fakePinnedRequest,
      });

      assert.equal(dnsCalls, 1, "DNS lookup must run only once per hop");
      assert.equal(capturedReqOpts.length, 1);
      assert.equal(capturedReqOpts[0]!.protocol, "https:");
      assert.equal(capturedReqOpts[0]!.opts.servername, "cdn.rebind.test");
      assert.equal((capturedReqOpts[0]!.opts.headers as Record<string, string>).Host, "cdn.rebind.test");

      // Exercise pinned lookup hook with both single-address and `{ all: true }` modes
      const lookupFn = capturedReqOpts[0]!.opts.lookup as unknown as (
        host: string,
        opts: Record<string, unknown>,
        cb: (err: Error | null, addr: unknown, family?: number) => void,
      ) => void;
      assert.equal(typeof lookupFn, "function");
      await new Promise<void>((resolve, reject) => {
        lookupFn("cdn.rebind.test", {}, (err, addr, family) => {
          if (err) return reject(err);
          assert.equal(addr, "93.184.216.34");
          assert.equal(family, 4);
          resolve();
        });
      });
      await new Promise<void>((resolve, reject) => {
        lookupFn("cdn.rebind.test", { all: true }, (err, addrs) => {
          if (err) return reject(err);
          assert.deepEqual(addrs, [{ address: "93.184.216.34", family: 4 }]);
          resolve();
        });
      });

      assert.equal(okItems.length, 1);
      assert.deepEqual(readFileSync(okItems[0]!.path), pngBytes);
      for (const item of okItems) await item.cleanup();

      // Scenario B: 302 redirect to private/reserved IPv6 or loopback is blocked before hop 2 request
      let hopCount = 0;
      const redirectToSsrfRequest: PinnedHttpRequestFn = (_protocol, _opts, callback) => {
        hopCount += 1;
        const req = new EventEmitter() as unknown as ClientRequest;
        req.destroy = () => req;
        req.end = () => {
          const res = new EventEmitter() as unknown as IncomingMessage;
          res.statusCode = 302;
          res.headers = { location: "http://[64:ff9b:1::1]/internal-secret.png" };
          res.resume = () => res;
          res.destroy = () => res;
          queueMicrotask(() => callback(res));
          return req;
        };
        return req;
      };
      const redirectRes = await materializeExtractedImages(
        extractMarkdownImages("![redir](https://cdn.rebind.test/redirect.png)").images,
        dir,
        {
          dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
          httpRequestImpl: redirectToSsrfRequest,
        },
      );
      assert.equal(hopCount, 1, "redirect to reserved IPv6 64:ff9b:1::/48 must be blocked before sending hop 2");
      assert.equal(redirectRes.length, 0);

      // Scenario C: Pinned stream exceeding maxBytes destroys response/request immediately
      let resDestroyed = false;
      let reqDestroyed = false;
      const oversizedPinnedRequest: PinnedHttpRequestFn = (_protocol, _opts, callback) => {
        const req = new EventEmitter() as unknown as ClientRequest;
        req.destroy = () => {
          reqDestroyed = true;
          return req;
        };
        req.end = () => {
          const res = new EventEmitter() as unknown as IncomingMessage;
          res.statusCode = 200;
          res.headers = { "content-type": "image/png" };
          res.resume = () => res;
          res.destroy = () => {
            resDestroyed = true;
            return res;
          };
          queueMicrotask(() => {
            callback(res);
            res.emit("data", Buffer.alloc(600, 0x01));
            res.emit("data", Buffer.alloc(600, 0x02));
            res.emit("end");
          });
          return req;
        };
        return req;
      };
      const oversizedRes = await materializeExtractedImages(
        extractMarkdownImages("![big](https://cdn.rebind.test/oversized.png)").images,
        dir,
        {
          maxBytes: 1024,
          dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
          httpRequestImpl: oversizedPinnedRequest,
        },
      );
      assert.equal(oversizedRes.length, 0);
      assert.equal(resDestroyed, true);
      assert.equal(reqDestroyed, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prepareOutboundImages respects explicit enforceLocalContainment: false while defaulting to true when baseDir is set", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "paseo-img-base-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "paseo-img-outside-"));
    try {
      const outsideImg = join(outsideDir, "outside.png");
      writeFileSync(outsideImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const defaultContained = await prepareOutboundImages(`![out](${outsideImg})`, {
        baseDir,
      });
      assert.equal(defaultContained.images.length, 0, "providing baseDir defaults containment to true");

      const explicitDisabled = await prepareOutboundImages(`![out](${outsideImg})`, {
        baseDir,
        enforceLocalContainment: false,
      });
      assert.equal(explicitDisabled.images.length, 1, "explicit enforceLocalContainment: false must be respected");
      assert.equal(explicitDisabled.images[0]!.source, outsideImg);
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
