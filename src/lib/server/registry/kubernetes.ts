import "server-only";
import { readFileSync } from "node:fs";
import https from "node:https";
import { EMPTY_DOC, parseDoc, type DocStorage, type RegistryDoc } from "./store";

const SA_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";
const KEY = "teams.json";
const MAX_BYTES = 900 * 1024; // Secrets cap at 1 MiB

export type KubeRequest = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: Record<string, unknown> }>;

/** In-cluster API access with the pod's ServiceAccount token (no extra dependencies). */
export function inClusterRequest(): KubeRequest {
  const host = process.env.KUBERNETES_SERVICE_HOST;
  const port = process.env.KUBERNETES_SERVICE_PORT || "443";
  const ca = readFileSync(`${SA_DIR}/ca.crt`);
  return (method, path, body) =>
    new Promise((resolve, reject) => {
      // Re-read the token each call: projected tokens rotate.
      const token = readFileSync(`${SA_DIR}/token`, "utf8").trim();
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = https.request(
        {
          host, port, method, path, ca,
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/json",
            ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
          },
          timeout: 10_000,
        },
        (res) => {
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (data += c));
          res.on("end", () => {
            let json: Record<string, unknown> = {};
            try {
              json = data ? JSON.parse(data) : {};
            } catch {
              json = { message: data.slice(0, 200) };
            }
            resolve({ status: res.statusCode ?? 0, json });
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("Kubernetes API timed out")));
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
}

export function inClusterNamespace(): string {
  return process.env.JETWALL_NAMESPACE || readFileSync(`${SA_DIR}/namespace`, "utf8").trim();
}

/** True when this pod can talk to the Kubernetes API with its own identity. */
export function canUseInCluster(): boolean {
  try {
    readFileSync(`${SA_DIR}/token`);
    return !!process.env.KUBERNETES_SERVICE_HOST;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Teams live in a dedicated Secret (they can hold Slack webhook URLs) that the
 * app reads and writes through the Kubernetes API:
 *  - survives pod restarts and rollouts (it's in etcd, backed up with the cluster)
 *  - safe with many replicas: every write is a compare-and-swap on resourceVersion,
 *    retried on 409 Conflict
 *  - RBAC lets the pod touch only this one Secret
 * The manifest ships the Secret without `data`, so `kubectl apply` never wipes teams.
 */
export function kubernetesStorage(opts: { namespace: string; name: string; request: KubeRequest }): DocStorage {
  const { namespace, name, request } = opts;
  const path = `/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets/${encodeURIComponent(name)}`;

  const fail = (what: string, r: { status: number; json: Record<string, unknown> }) => {
    const hint =
      r.status === 403 ? ` (the jetwall ServiceAccount needs get/update on secret "${name}": see deploy/k8s/base/rbac.yaml)`
      : r.status === 404 ? ` (create it: kubectl apply -k your overlay, which ships an empty "${name}" Secret)`
      : "";
    return new Error(`Kubernetes ${what} secret ${namespace}/${name}: ${String(r.json.message ?? r.status)}${hint}`);
  };

  async function get() {
    const r = await request("GET", path);
    if (r.status !== 200) throw fail("read", r);
    const data = (r.json.data ?? {}) as Record<string, string>;
    const doc = data[KEY] ? parseDoc(JSON.parse(Buffer.from(data[KEY], "base64").toString("utf8"))) : { ...EMPTY_DOC };
    return { obj: r.json, doc };
  }

  return {
    kind: "kubernetes",
    location: `secret ${namespace}/${name}`,
    read: async () => (await get()).doc,
    async update(fn): Promise<RegistryDoc> {
      for (let attempt = 0; attempt < 8; attempt++) {
        const { obj, doc } = await get();
        const next = fn(doc);
        const encoded = Buffer.from(JSON.stringify(next), "utf8").toString("base64");
        if (encoded.length > MAX_BYTES) throw new Error("Team registry is too large for a Kubernetes Secret (1 MiB)");
        const body = { ...obj, data: { ...((obj.data as Record<string, string>) ?? {}), [KEY]: encoded } };
        // PUT carries metadata.resourceVersion from the GET: the API server rejects
        // it with 409 if anyone else wrote in between, and we retry on fresh data.
        const r = await request("PUT", path, body);
        if (r.status === 200 || r.status === 201) return next;
        if (r.status !== 409) throw fail("update", r);
        await sleep(25 * 2 ** attempt + Math.random() * 25);
      }
      throw new Error(`Kubernetes update of secret ${namespace}/${name} kept conflicting; try again`);
    },
  };
}
