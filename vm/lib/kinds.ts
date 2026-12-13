// The Kubernetes kinds rules can name, and the ways kubectl names them. Built in, so rules are
// checked and commands matched the same way with or without a cluster to ask.

export interface KindInfo {
  kind: string;
  group: string;
  plural: string;
  singular: string;
  shortNames: string[];
  namespaced: boolean;
}

const kind = (kind: string, group: string, plural: string, shortNames: string[], namespaced = true): KindInfo => ({
  kind,
  group,
  plural,
  singular: kind.toLowerCase(),
  shortNames,
  namespaced,
});

export const KINDS: KindInfo[] = [
  kind("ConfigMap", "", "configmaps", ["cm"]),
  kind("CronJob", "batch", "cronjobs", ["cj"]),
  kind("DaemonSet", "apps", "daemonsets", ["ds"]),
  kind("Deployment", "apps", "deployments", ["deploy"]),
  kind("Endpoints", "", "endpoints", ["ep"]),
  kind("EndpointSlice", "discovery.k8s.io", "endpointslices", []),
  kind("Event", "", "events", ["ev"]),
  kind("Ingress", "networking.k8s.io", "ingresses", ["ing"]),
  kind("Job", "batch", "jobs", []),
  kind("Namespace", "", "namespaces", ["ns"], false),
  kind("NetworkPolicy", "networking.k8s.io", "networkpolicies", ["netpol"]),
  kind("Node", "", "nodes", ["no"], false),
  kind("PersistentVolume", "", "persistentvolumes", ["pv"], false),
  kind("PersistentVolumeClaim", "", "persistentvolumeclaims", ["pvc"]),
  kind("Pod", "", "pods", ["po"]),
  kind("ReplicaSet", "apps", "replicasets", ["rs"]),
  kind("Secret", "", "secrets", []),
  kind("Service", "", "services", ["svc"]),
  kind("ServiceAccount", "", "serviceaccounts", ["sa"]),
  kind("StatefulSet", "apps", "statefulsets", ["sts"]),
];

/** The kind a kubectl resource argument names (`deploy`, `pods`, `deployments.apps`, `Pod`), if any. */
export function kindForArg(arg: string): KindInfo | undefined {
  const lower = arg.toLowerCase();
  const dot = lower.indexOf(".");
  const name = dot < 0 ? lower : lower.slice(0, dot);
  const group = dot < 0 ? null : lower.slice(dot + 1);
  return KINDS.find(
    (k) =>
      (group === null || group === k.group) &&
      (name === k.plural || name === k.singular || name === k.kind.toLowerCase() || k.shortNames.includes(name)),
  );
}

/** Whether objects of `kind` live in a namespace (unknown kinds are assumed to). */
export const isNamespaced = (kind: string): boolean => KINDS.find((k) => k.kind === kind)?.namespaced ?? true;
