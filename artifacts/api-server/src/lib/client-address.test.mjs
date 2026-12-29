import assert from "node:assert/strict";
import test from "node:test";
import { addressGroup, proxyHops } from "./client-address.ts";

test("one visitor is one group, whatever port or IPv6 suffix is used", () => {
  assert.equal(addressGroup("203.0.113.7"), "203.0.113.7");
  assert.equal(addressGroup("203.0.113.7:51234"), "203.0.113.7");
  assert.equal(addressGroup("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(addressGroup("[2001:db8::1]:51234"), "2001:db8:0:0::/64");
  assert.equal(addressGroup("2001:0DB8:0:0:aaaa:bbbb:cccc:dddd"), "2001:db8:0:0::/64");
  assert.notEqual(addressGroup("2001:db8:0:1::1"), addressGroup("2001:db8:0:2::1"));
});

test("this machine and unreadable addresses have no group", () => {
  for (const value of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "", undefined, "unknown", "not an ip"]) assert.equal(addressGroup(value), null);
});

test("production needs TRUST_PROXY_HOPS; development trusts the local proxy", () => {
  assert.equal(proxyHops({ NODE_ENV: "production" }), null);
  assert.equal(proxyHops({ NODE_ENV: "production", TRUST_PROXY_HOPS: "x" }), null);
  assert.equal(proxyHops({ NODE_ENV: "production", TRUST_PROXY_HOPS: "0" }), 0);
  assert.equal(proxyHops({ NODE_ENV: "production", TRUST_PROXY_HOPS: "2" }), 2);
  assert.equal(proxyHops({}), 1);
});
