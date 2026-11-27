import { describe, expect, test } from "bun:test";
import { carriesStaticKey, gatewayHeaders } from "../src/services/gatewayProxy";

// The public /mcp proxy: a client can neither name the member a tool call is
// for nor use the server's own gateway key.

describe("gateway proxy", () => {
  test("a member id the client sent is dropped", () => {
    const inbound = new Headers({ "X-Maurice-Member-Id": "alice", Authorization: "Bearer oauth-token" });
    const out = gatewayHeaders(inbound, undefined);
    expect(out.get("x-maurice-member-id")).toBeNull();
    expect(out.get("authorization")).toBe("Bearer oauth-token");
  });

  test("the member the server resolved replaces the client's", () => {
    const inbound = new Headers({ "x-maurice-member-id": "alice" });
    expect(gatewayHeaders(inbound, "bob").get("x-maurice-member-id")).toBe("bob");
  });

  test("the static key is recognised, with or without Bearer", () => {
    expect(carriesStaticKey("Bearer s3cret-key", "s3cret-key")).toBe(true);
    expect(carriesStaticKey("s3cret-key", "s3cret-key")).toBe(true);
    expect(carriesStaticKey("Bearer maur_abc", "s3cret-key")).toBe(false);
    expect(carriesStaticKey("Bearer s3cret-ke", "s3cret-key")).toBe(false);
    expect(carriesStaticKey(undefined, "s3cret-key")).toBe(false);
    expect(carriesStaticKey("Bearer ", "")).toBe(false);
  });
});

// INV-ISO-03 — the identity a service behind the server reads is written by
// the server alone, whatever spelling of the header a client sends.
import { staticKeys, withoutServerHeaders } from "../src/services/gatewayProxy";

describe("headers only the server writes", () => {
  test("a variant spelling of the member header is dropped with it", () => {
    const inbound = new Headers({
      "X-Maurice-Member": "someone-else",
      "X_Maurice_Member": "someone-else",
      "x_maurice-MEMBER": "someone-else",
      "X-Other": "kept",
    });
    const out = withoutServerHeaders(inbound, ["X-Maurice-Member"]);
    expect([...out.keys()]).toEqual(["x-other"]);
  });

  test("the gateway's member id cannot arrive under an underscore", () => {
    const out = gatewayHeaders(new Headers({ "X_Maurice_Member_Id": "intruder", "x-maurice-member-id": "intruder" }), "me");
    expect(out.get("x-maurice-member-id")).toBe("me");
    expect(out.get("x_maurice_member_id")).toBeNull();
  });

  test("the static key is refused under either name the gateway reads it by", () => {
    expect(staticKeys({ MAURICE_MCP_TOKEN: "a" })).toEqual(["a"]);
    expect(staticKeys({ AKITA_MCP_TOKEN: "b" })).toEqual(["b"]);
    expect(staticKeys({ MAURICE_MCP_TOKEN: "a", AKITA_MCP_TOKEN: "b" })).toEqual(["a", "b"]);
    expect(staticKeys({})).toEqual([]);
  });
});
