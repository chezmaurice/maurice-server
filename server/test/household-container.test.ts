/**
 * INV-OPS-01 — what the definition of a hosted household's container grants
 * it. Read from the compose file every hosted household is started from: the
 * kernel capabilities are all dropped, none can be gained back, the number of
 * processes is capped, and nothing is published beyond loopback.
 * Run with `bun test`.
 */

import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const COMPOSE = path.resolve(import.meta.dir, "../../infra/container/compose.household.yml");
/** The file without its comments, so a rule described is not a rule set. */
const text = fs.readFileSync(COMPOSE, "utf-8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");

describe("a hosted household's container", () => {
  test("drops every capability and adds none back", () => {
    expect(text).toMatch(/\n    cap_drop:\n      - ALL\n/);
    expect(text).not.toContain("privileged");
  });

  test("cannot gain privileges, and has a cap on processes and on memory", () => {
    expect(text).toMatch(/\n    security_opt:\n      - no-new-privileges:true\n/);
    expect(text).toMatch(/\n    pids_limit: /);
    expect(text).toMatch(/\n    mem_limit: /);
  });

  test("publishes nothing beyond loopback, and is lent none of the host's secrets", () => {
    const published = [...text.matchAll(/^\s+- "([^"]*:\d+)"$/gm)].map((m) => m[1]!);
    expect(published.length).toBeGreaterThan(0);
    for (const port of published) expect(port.startsWith("127.0.0.1:")).toBe(true);
    expect(text).not.toContain("docker.sock");
    expect(text).not.toMatch(/network_mode:\s*host/);
    // No secret of the host is lent to a household: the one volume is its own,
    // and the Apple key that signs for every household stays with the relay.
    expect(text).not.toContain("secrets");
    expect(text).not.toMatch(/APNS_KEY/);
    // Whatever is mounted anywhere in the project is the household's own volume.
    const mounted = [...text.matchAll(/^      - (\S+):\/\S+$/gm)].map((m) => m[1]);
    expect(mounted.length).toBeGreaterThan(0);
    expect([...new Set(mounted)]).toEqual(["home"]);
  });

  test("is on no network but its own; only its door is on the shared one", () => {
    const service = (name: string) => {
      const from = text.indexOf(`\n  ${name}:\n`);
      expect(from).toBeGreaterThan(-1);
      const rest = text.slice(from + 1);
      const next = rest.slice(1).search(/\n(  \S|\S)/);
      return next === -1 ? rest : rest.slice(0, next + 1);
    };
    const household = service("maurice");
    expect(household).toMatch(/\n    networks:\n      own:\n        aliases:\n          - inside-\$\{MAURICE_HOUSEHOLD\}\n/);
    expect(household).not.toContain("maurice-edge");

    const door = service("door");
    expect(door).toMatch(/\n    networks:\n      own: \{\}\n      maurice-edge:\n        aliases:\n          - maurice-\$\{MAURICE_HOUSEHOLD\}\n/);
    // The door is a relay and nothing else: no port published, no volume, no
    // secret, no capability, nobody's rights, nothing to write to.
    expect(door).toContain('entrypoint: ["socat"]');
    // The door names ITS household. `maurice` is the name of every household's
    // service: on a network shared with another household it resolves to
    // both, and the door would hand one household's requests to the other.
    expect(door).toContain('command: ["TCP-LISTEN:3001,fork,reuseaddr", "TCP:inside-${MAURICE_HOUSEHOLD}:3001"]');
    expect(door).not.toMatch(/TCP:maurice:/);
    expect(door).not.toMatch(/\n    (ports|volumes|environment|env_file):/);
    expect(door).toMatch(/\n    cap_drop:\n      - ALL\n/);
    expect(door).toMatch(/\n    security_opt:\n      - no-new-privileges:true\n/);
    expect(door).toContain('user: "65534:65534"');
    expect(door).toContain("read_only: true");
    // Its container must not answer to the household's name.
    expect(door).toContain("container_name: door-${MAURICE_HOUSEHOLD}");

    // The household's network is the project's own, not one shared by name.
    const networks = text.slice(text.lastIndexOf("\nnetworks:\n"));
    expect(networks).toMatch(/\n  own:\n/);
    expect(networks).not.toMatch(/\n  own:\n    (external|name):/);
  });

  test("runs as an ordinary account; only the step that hands it its files is root, with two capabilities and no network", () => {
    const service = (name: string) => {
      const from = text.indexOf(`\n  ${name}:\n`);
      expect(from).toBeGreaterThan(-1);
      const rest = text.slice(from + 1);
      const next = rest.slice(1).search(/\n(  \S|\S)/);
      return next === -1 ? rest : rest.slice(0, next + 1);
    };
    const household = service("maurice");
    expect(household).toContain('user: "10001:10001"');
    expect(household).toMatch(/\n    depends_on:\n      own-files:\n        condition: service_completed_successfully\n/);

    const own = service("own-files");
    expect(own).toContain('user: "0:0"');
    expect(own).toContain("network_mode: none");
    expect(own).toContain('restart: "no"');
    expect(own).toMatch(/\n    cap_drop:\n      - ALL\n    cap_add:\n      - CHOWN\n      - DAC_READ_SEARCH\n/);
    expect(own).toMatch(/\n    security_opt:\n      - no-new-privileges:true\n/);
    expect(own).toContain("chown -R 10001:10001 /v");
    // It is the only service given anything back.
    expect(text.match(/cap_add/g)?.length).toBe(1);

    // The account exists in the image, under that number, and owns its home only.
    const dockerfile = fs.readFileSync(path.resolve(import.meta.dir, "../../infra/container/Dockerfile"), "utf-8");
    expect(dockerfile).toMatch(/useradd --uid 10001 --gid 10001 --home-dir \/home\/maurice/);
    expect(dockerfile).toContain("chown maurice:maurice /home/maurice");
    expect(dockerfile).not.toMatch(/chown[^\n]*\/app/);
    // supervisord must not insist on being root.
    const supervisord = fs.readFileSync(path.resolve(import.meta.dir, "../../infra/container/supervisord.conf"), "utf-8");
    expect(supervisord).not.toMatch(/^user=/m);
  });

  test("a restored archive lands owned by root, which is all the container can read", () => {
    const script = fs.readFileSync(path.resolve(import.meta.dir, "../../scripts/container.sh"), "utf-8");
    const restores = script.split("\n").filter((l) => /busybox tar -\w*x/.test(l));
    expect(restores.length).toBeGreaterThan(0);
    for (const line of restores) expect(line).toMatch(/busybox tar -o/);
  });
});
