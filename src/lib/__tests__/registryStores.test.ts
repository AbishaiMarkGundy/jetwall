import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { newTeam } from "../config";
import { fileStorage } from "../server/registry/file";
import { kubernetesStorage, type KubeRequest } from "../server/registry/kubernetes";
import { docBackend } from "../server/registry/store";
import { parseIncomingTeam, REDACTED_WEBHOOK } from "../teamRegistry";

/** Fake API server holding one Secret, with real resourceVersion semantics. */
function fakeKube(opts: { forbid?: boolean; missing?: boolean } = {}) {
  let secret: Record<string, unknown> | null = opts.missing ? null : { metadata: { name: "jetwall-teams", namespace: "jw", resourceVersion: "1", labels: { a: "b" } } };
  let puts = 0;
  let conflicts = 0;
  const request: KubeRequest = async (method, p, body) => {
    expect(p).toBe("/api/v1/namespaces/jw/secrets/jetwall-teams");
    if (opts.forbid) return { status: 403, json: { message: "secrets is forbidden" } };
    if (!secret) return { status: 404, json: { message: "not found" } };
    if (method === "GET") return { status: 200, json: structuredClone(secret) };
    if (method === "PUT") {
      puts++;
      const b = body as { metadata: { resourceVersion: string } };
      const current = (secret.metadata as { resourceVersion: string }).resourceVersion;
      if (b.metadata.resourceVersion !== current) {
        conflicts++;
        return { status: 409, json: { message: "the object has been modified" } };
      }
      secret = { ...structuredClone(b), metadata: { ...b.metadata, resourceVersion: String(Number(current) + 1) } };
      return { status: 200, json: secret };
    }
    return { status: 405, json: {} };
  };
  return { request, get secret() { return secret; }, get puts() { return puts; }, get conflicts() { return conflicts; } };
}

const team = (id: string, members: string[] = []) => ({ ...newTeam(id, members), id });
const admin = { login: "admin", token: null };

describe("Kubernetes Secret team store", () => {
  it("saves, proposes, approves; keeps other metadata", async () => {
    const k = fakeKube();
    const b = docBackend(kubernetesStorage({ namespace: "jw", name: "jetwall-teams", request: k.request }));
    await b.apply(admin, { kind: "create", teamId: "platform", team: { ...team("platform", ["mira"]), slackWebhookUrl: "https://hooks.slack.com/x" }, note: "" });
    const p = await b.propose({ login: "dex", token: null }, { kind: "update", teamId: "platform", team: { ...team("platform", ["mira", "dex"]), slackWebhookUrl: "(set on server)" }, note: "join" });
    expect((await b.read(null)).proposals).toHaveLength(1);
    await b.decide(admin, p.id, "approve");
    const { teams, proposals } = await b.read(null);
    expect(proposals).toHaveLength(0);
    expect(teams[0].members).toEqual(["mira", "dex"]);
    expect(teams[0].slackWebhookUrl).toBe("https://hooks.slack.com/x"); // placeholder didn't erase the secret
    expect((k.secret!.metadata as { labels: object }).labels).toEqual({ a: "b" });
  });

  it("two replicas writing at once both land (compare-and-swap + retry)", async () => {
    const k = fakeKube();
    const replicaA = docBackend(kubernetesStorage({ namespace: "jw", name: "jetwall-teams", request: k.request }));
    const replicaB = docBackend(kubernetesStorage({ namespace: "jw", name: "jetwall-teams", request: k.request }));
    await Promise.all([
      replicaA.apply(admin, { kind: "create", teamId: "a", team: team("a"), note: "" }),
      replicaB.apply(admin, { kind: "create", teamId: "b", team: team("b"), note: "" }),
      replicaA.apply(admin, { kind: "create", teamId: "c", team: team("c"), note: "" }),
    ]);
    expect((await replicaB.read(null)).teams.map((t) => t.id).sort()).toEqual(["a", "b", "c"]);
    expect(k.conflicts).toBeGreaterThan(0);
  });

  it("explains RBAC and missing-Secret problems", async () => {
    const forbidden = kubernetesStorage({ namespace: "jw", name: "jetwall-teams", request: fakeKube({ forbid: true }).request });
    await expect(forbidden.read()).rejects.toThrow(/needs get\/update/);
    const missing = kubernetesStorage({ namespace: "jw", name: "jetwall-teams", request: fakeKube({ missing: true }).request });
    await expect(missing.read()).rejects.toThrow(/ships an empty/);
  });

  it("non-approvers can only propose", async () => {
    process.env.JETWALL_ADMINS = "admin";
    try {
      const b = docBackend(kubernetesStorage({ namespace: "jw", name: "jetwall-teams", request: fakeKube().request }));
      await expect(b.apply({ login: "kai", token: null }, { kind: "create", teamId: "x", team: team("x"), note: "" })).rejects.toThrow(/Only approvers/);
      const p = await b.propose({ login: "kai", token: null }, { kind: "create", teamId: "x", team: team("x"), note: "" });
      await expect(b.decide({ login: "kai", token: null }, p.id, "approve")).rejects.toThrow(/Only approvers/);
      await b.decide(admin, p.id, "approve");
      expect((await b.read(null)).teams.map((t) => t.id)).toEqual(["x"]);
    } finally {
      delete process.env.JETWALL_ADMINS;
    }
  });
});

describe("file team store", () => {
  let dir = "";
  afterEach(() => rm(dir, { recursive: true, force: true }));
  it("persists atomically and serializes concurrent writes", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "jw-"));
    const b = docBackend(fileStorage(dir));
    await Promise.all(["a", "b", "c", "d"].map((id) => b.apply(admin, { kind: "create", teamId: id, team: team(id), note: "" })));
    const onDisk = JSON.parse(await readFile(path.join(dir, "teams.json"), "utf8"));
    expect(onDisk.teams.map((t: { id: string }) => t.id).sort()).toEqual(["a", "b", "c", "d"]);
  });
});

describe("incoming teams from the browser", () => {
  it("keep the redacted-webhook placeholder through validation (regression)", () => {
    expect(parseIncomingTeam({ id: "p", name: "P", slackWebhookUrl: REDACTED_WEBHOOK })?.slackWebhookUrl).toBe(REDACTED_WEBHOOK);
    expect(parseIncomingTeam({ id: "p", name: "P", slackWebhookUrl: "javascript:alert(1)" })?.slackWebhookUrl).toBe("");
  });
});

describe("shared repo list", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    delete process.env.JETWALL_ADMINS;
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  it("anyone can add (de-duplicated, case-insensitively); only admins can remove; teams are untouched", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "jetwall-repos-"));
    dirs.push(dir);
    process.env.JETWALL_ADMINS = "admin";
    const backend = docBackend(fileStorage(dir));
    await backend.apply(admin, { kind: "create", teamId: "t1", team: team("t1", ["a"]), note: "" });
    const alice = { login: "alice", token: null };
    expect(await backend.addRepos(alice, ["acme/api", "acme/web"])).toEqual(["acme/api", "acme/web"]);
    expect(await backend.addRepos({ login: "bob", token: null }, ["ACME/api", "acme/infra", "not a repo"])).toEqual(["acme/api", "acme/web", "acme/infra"]);
    await expect(backend.removeRepos(alice, ["acme/web"])).rejects.toThrow(/Only admins/);
    expect(await backend.removeRepos(admin, ["ACME/WEB"])).toEqual(["acme/api", "acme/infra"]);
    const read = await backend.read(null);
    expect(read.repos).toEqual(["acme/api", "acme/infra"]);
    expect(read.teams.map((t) => t.id)).toEqual(["t1"]);
    const onDisk = JSON.parse(await readFile(path.join(dir, "teams.json"), "utf8"));
    expect(onDisk.repos).toEqual(["acme/api", "acme/infra"]);
  });

  it("reads documents written before shared repos existed", async () => {
    const kube = fakeKube();
    const backend = docBackend(kubernetesStorage({ namespace: "jw", name: "jetwall-teams", request: kube.request }));
    await backend.apply(admin, { kind: "create", teamId: "t1", team: team("t1"), note: "" });
    expect((await backend.read(null)).repos).toEqual([]);
    expect(await backend.addRepos({ login: "carol", token: null }, ["acme/api"])).toEqual(["acme/api"]);
    expect((await backend.read(null)).teams).toHaveLength(1);
  });
});
