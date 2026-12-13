// What a command the player ran was about, read from its words (the guest's kubectl wrapper logs
// them), and whether a rule's matcher names it. Lenient on purpose: kubectl is the one that
// refuses bad commands; this only has to find the verb, the kind and the names in what ran.

import { kindForArg } from "./kinds.ts";
import type { CommandMatcher } from "./rules.ts";

export interface Command {
  /** As matchers name it: `get`, `set-env`, `rollout-restart`, `cat`, ... */
  verb: string;
  /** The kinds it was about (`kubectl get deploy,svc` is about two). */
  kinds: string[];
  /** The objects it named (`explain`: the dotted path; `cat`: the file paths). */
  names: string[];
  /** It took its objects from files (`-f`, `-k`): it is judged by what it touched. */
  files: boolean;
  /** `--list` was given (`set env --list`). */
  list: boolean;
}

/** An object a command wrote or deleted: `[kind, name]`. */
export type Touched = [string, string];

/** kubectl's flags (global or the verb's) whose value is the next word. */
const VALUE_FLAGS = new Set([
  "-n", "--namespace", "--context", "--cluster", "--user", "--kubeconfig", "-s", "--server", "-v", "--v",
  "--request-timeout", "--as", "--as-group", "--as-uid", "--token", "--username", "--password",
  "--certificate-authority", "--client-certificate", "--client-key", "--tls-server-name", "--cache-dir",
  "-f", "--filename", "-k", "--kustomize", "-l", "--selector", "-o", "--output", "-c", "--container",
  "--field-selector", "--grace-period", "--timeout", "--type", "-p", "--patch", "--patch-file",
  "--tail", "--since", "--since-time", "--sort-by", "--replicas", "--image", "--labels", "--env", "-e",
  "--port", "--target-port", "--protocol", "--name", "--from-literal", "--from-file", "--from-env-file",
  "--restart", "--overrides", "--cascade", "--to-revision", "--current-replicas", "--resource-version",
  "--field-manager", "--docker-server", "--docker-username", "--docker-password", "--docker-email",
]);

/**
 * Short flags that take no value for some verbs although they take one elsewhere: for `logs`,
 * `-p` is `--previous` and `-f` is `--follow` (not `--patch`, `--filename`).
 */
const BOOLEAN_FOR: Record<string, string[]> = { logs: ["-p", "-f"] };

/** Verbs whose first positional word is a kind (or `kind/name`), then names. */
const ON_KIND = new Set([
  "get", "describe", "delete", "scale", "label", "expose", "set-env", "set-image",
  "rollout-restart", "rollout-status", "rollout-history", "rollout-undo", "create",
]);

/** The commands the guest logs file reads for (vm/guest/readlog): all are the matchers' `cat`. */
export const READ_TOOLS = ["cat", "head", "tail", "less", "more", "vi", "vim"];

/**
 * What a command (its words) was about; null if it names no verb. `kubectl ...`, or a read of
 * files (`cat PATH...`), which matchers name `cat`.
 */
export function parseCommand(words: string[]): Command | null {
  if (READ_TOOLS.includes(words[0])) {
    return { verb: "cat", kinds: [], names: words.slice(1), files: false, list: false };
  }
  if (words[0] !== "kubectl") return null;
  const positional: string[] = [];
  let files = false;
  let list = false;
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (word === "--") break; // `exec POD -- cmd`: the rest is the container's
    if (BOOLEAN_FOR[positional[0]]?.includes(word)) continue;
    if (word === "-f" || word === "--filename" || word === "-k" || word === "--kustomize" || /^--(filename|kustomize)=/.test(word)) files = true;
    if (word === "--list") list = true;
    if (VALUE_FLAGS.has(word)) i++;
    else if (!word.startsWith("-")) positional.push(word);
  }
  if (positional.length === 0) return null;
  let [verb, ...rest] = positional;
  if ((verb === "set" || verb === "rollout") && rest.length > 0) verb = `${verb}-${rest.shift()}`;

  const command: Command = { verb, kinds: [], names: [], files, list };
  const named = (word: string) => {
    const slash = word.indexOf("/");
    const kind = slash > 0 ? kindForArg(word.slice(0, slash)) : undefined;
    if (kind) {
      command.kinds.push(kind.kind);
      command.names.push(word.slice(slash + 1));
      return true;
    }
    return false;
  };

  if (ON_KIND.has(verb)) {
    if (rest.length > 0 && !rest[0].includes("/")) {
      const kinds = rest[0].split(",").map(kindForArg);
      if (kinds.every(Boolean)) {
        command.kinds.push(...kinds.map((k) => k!.kind));
        rest.shift();
        // `create secret generic NAME`: the secret's type comes before its name.
        if (verb === "create" && command.kinds[0] === "Secret" && rest.length > 1) rest.shift();
      }
    }
    for (const word of rest) if (!named(word)) command.names.push(word);
  } else if (verb === "logs" || verb === "exec" || verb === "run") {
    // A pod's name, or `kind/name`.
    if (rest.length > 0 && !named(rest[0])) {
      command.kinds.push("Pod");
      command.names.push(rest[0]);
    }
  } else {
    // explain PATH, cat PATH..., apply/replace/patch (judged by what they touched).
    command.names.push(...rest);
  }
  return command;
}

/** Commands judged by the objects they wrote or deleted rather than by their words. */
export const isFileCommand = (c: Command): boolean =>
  c.verb === "apply" || c.verb === "replace" || c.verb === "patch" || ((c.verb === "create" || c.verb === "delete") && c.files);

export function glob(pattern: string, name: string): boolean {
  return pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : pattern === name;
}

/** Whether `touched` holds an object `matcher` names. */
export function touchedMatches(matcher: CommandMatcher, touched: Touched[]): boolean {
  const kind = matcher.resource === undefined ? undefined : kindForArg(matcher.resource)?.kind;
  return touched.some(([k, name]) => (kind === undefined || kind === k) && (matcher.name === undefined || glob(matcher.name, name)));
}

/** Whether `matcher` names `command` (which wrote or deleted `touched`). */
export function matches(matcher: CommandMatcher, command: Command, touched: Touched[]): boolean {
  if (matcher.verb !== command.verb) return false;
  if (isFileCommand(command)) return touchedMatches(matcher, touched);
  const kind = matcher.resource === undefined ? undefined : kindForArg(matcher.resource)?.kind;
  const named = matcher.name === undefined || command.names.some((n) => glob(matcher.name!, n));
  // Paths (`explain`, `cat`) have no resource.
  if (command.verb === "explain" || command.verb === "cat") return matcher.resource === undefined && named;
  const kindOk = kind === undefined || command.kinds.includes(kind);
  const listOk = matcher.list === undefined || matcher.list === command.list;
  return kindOk && named && listOk;
}
