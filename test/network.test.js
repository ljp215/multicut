import assert from "node:assert/strict";
import test from "node:test";
import {
  assertPublicHttpUrl,
  fetchPublicUrl,
  isPrivateAddress,
  releasePublicResponse
} from "../src/network.js";

test("blocks IPv4, IPv6, and IPv4-mapped private network targets", async () => {
  for (const address of ["127.0.0.1", "10.1.2.3", "100.64.1.1", "169.254.1.1", "172.16.0.1", "192.168.1.1", "192.0.2.1", "198.51.100.1", "203.0.113.1", "::1", "fc00::1", "fe80::1", "2001:db8::1", "::ffff:7f00:1", "::ffff:192.168.1.1"]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  await assert.rejects(
    assertPublicHttpUrl("http://user:password@example.com/", { resolveDns: false }),
    (error) => error.code === "url_credentials_blocked"
  );
  await assert.rejects(
    assertPublicHttpUrl("http://service.internal/", { resolveDns: false }),
    (error) => error.code === "private_url_blocked"
  );
});

test("pins the validated DNS result into the actual request dispatcher", async () => {
  let lookupCalls = 0;
  let pinnedAddresses;
  let closed = false;
  const dispatcher = { close: async () => { closed = true; } };
  const response = await fetchPublicUrl(
    "https://controlled.example/article",
    {},
    async (_url, options) => {
      assert.equal(options.dispatcher, dispatcher);
      return new Response("ok", { status: 200 });
    },
    {
      pinDns: true,
      lookupImpl: async () => {
        lookupCalls += 1;
        return lookupCalls === 1
          ? [{ address: "93.184.216.34", family: 4 }]
          : [{ address: "127.0.0.1", family: 4 }];
      },
      dispatcherFactory: (addresses) => {
        pinnedAddresses = addresses;
        return dispatcher;
      }
    }
  );
  assert.equal(lookupCalls, 1);
  assert.deepEqual(pinnedAddresses, [{ address: "93.184.216.34", family: 4 }]);
  await response.text();
  await releasePublicResponse(response);
  assert.equal(closed, true);
});
