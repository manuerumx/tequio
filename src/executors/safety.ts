/**
 * The stop list: a best-effort scan of a Bash command for outward or
 * irreversible actions (pushing, publishing, network tools, deleting outside
 * the worktree). A hit stops the stage and the card waits for the person.
 *
 * This is an early warning, not the boundary. The sandbox is the boundary:
 * it blocks the network and writes outside the worktree whatever the command
 * looks like. The scan exists so a card stops with a readable reason instead
 * of failing somewhere inside a script.
 */
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, relative, resolve } from "node:path";

export interface OutwardAction {
  /** The simple command that matched, as written (or the browser action, described). */
  command: string;
  reason: string;
  /** Browser actions may be allowed once by the person; shell actions never are. */
  allowable?: boolean;
}

export interface ScanContext {
  cwd: string;
  /** Folders a delete may touch: the worktree (temp folders are always allowed). */
  writeRoots: string[];
}

type Word = string;
interface Parsed {
  commands: Word[][];
}

const UNKNOWN = "\u0000"; // marks a word built from a substitution or variable: its value is unknown

/** Variables whose value Tequio knows; any other $VAR makes a word unknown. */
function variable(name: string): string {
  if (name === "HOME") return homedir();
  if (name === "TMPDIR") return tmpdir();
  return UNKNOWN;
}

/** Read a $NAME or ${NAME} at `i` (pointing at "$"); returns its value and the index of its last char. */
function readVariable(input: string, i: number): { value: string; end: number } {
  if (input[i + 1] === "{") {
    const close = input.indexOf("}", i);
    const end = close === -1 ? input.length : close;
    const body = input.slice(i + 2, end);
    return { value: /^[A-Za-z_][A-Za-z0-9_]*$/.test(body) ? variable(body) : UNKNOWN, end };
  }
  let end = i + 1;
  while (/[A-Za-z0-9_]/.test(input[end + 1] ?? "")) end++;
  return { value: variable(input.slice(i + 1, end + 1)), end };
}

/** Split a command line into simple commands. Substitutions are parsed too and returned as commands of their own. */
export function splitCommands(input: string): Word[][] {
  const out: Parsed = { commands: [] };
  parseInto(input, out);
  return out.commands.filter((c) => c.length > 0);
}

function parseInto(input: string, out: Parsed): void {
  let words: Word[] = [];
  let word = "";
  let inWord = false;
  let skipNext = false; // the target of a redirection
  const heredocs: string[] = []; // delimiters whose bodies start on the next line
  const endWord = () => {
    if (inWord) {
      if (skipNext) skipNext = false;
      else words.push(word);
    }
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    out.commands.push(words);
    words = [];
    skipNext = false;
  };
  const substitution = (start: number, open: string, close: string): number => {
    // Returns the index of the closing char; the inner text is parsed as its own commands.
    let depth = 1;
    let i = start;
    let quote: string | null = null;
    for (; i < input.length; i++) {
      const ch = input[i]!;
      if (quote) {
        if (ch === quote) quote = null;
        else if (ch === "\\" && quote === '"') i++;
        continue;
      }
      if (ch === "'" || ch === '"') quote = ch;
      else if (ch === "\\") i++;
      else if (open !== close && ch === open) depth++;
      else if (ch === close && --depth === 0) break;
    }
    parseInto(input.slice(start, i), out);
    word += UNKNOWN;
    inWord = true;
    return i;
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (ch === "\\") {
      if (next === "\n") {
        i++;
        continue;
      }
      word += next ?? "";
      inWord = true;
      i++;
    } else if (ch === "'") {
      const end = input.indexOf("'", i + 1);
      word += input.slice(i + 1, end === -1 ? undefined : end);
      inWord = true;
      i = end === -1 ? input.length : end;
    } else if (ch === '"') {
      inWord = true;
      for (i++; i < input.length && input[i] !== '"'; i++) {
        const c = input[i]!;
        if (c === "\\" && i + 1 < input.length) word += input[++i];
        else if (c === "$" && input[i + 1] === "(") i = substitution(i + 2, "(", ")");
        else if (c === "`") i = substitution(i + 1, "`", "`");
        else if (c === "$" && /[A-Za-z_{]/.test(input[i + 1] ?? "")) {
          const v = readVariable(input, i);
          word += v.value;
          i = v.end;
        } else word += c;
      }
    } else if (ch === "$" && next === "(") {
      i = substitution(i + 2, "(", ")");
    } else if (ch === "`") {
      i = substitution(i + 1, "`", "`");
    } else if (ch === "$" && /[A-Za-z_{]/.test(next ?? "")) {
      const v = readVariable(input, i);
      word += v.value;
      inWord = true;
      i = v.end;
    } else if (ch === "<" && next === "<" && input[i + 2] !== "<") {
      // A heredoc: its body is file content, not commands.
      endWord();
      let j = i + 2;
      if (input[j] === "-") j++;
      while (input[j] === " " || input[j] === "\t") j++;
      const m = /^(['"]?)([^\s;&|<>'"]+)\1/.exec(input.slice(j));
      if (m) {
        heredocs.push(m[2]!);
        j += m[0].length;
      }
      i = j - 1;
    } else if (ch === "\n" && heredocs.length) {
      endCommand();
      let pos = i + 1;
      for (const delim of heredocs.splice(0)) {
        for (;;) {
          const eol = input.indexOf("\n", pos);
          const line = input.slice(pos, eol === -1 ? undefined : eol);
          pos = eol === -1 ? input.length : eol + 1;
          if (line.replace(/^\t+/, "") === delim || eol === -1) break;
        }
      }
      i = pos - 1;
    } else if (ch === ";" || ch === "\n" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
      if (ch === "&" && next === ">") {
        endWord();
        skipNext = true;
        i += input[i + 2] === ">" ? 2 : 1;
        continue;
      }
      endCommand();
      if ((ch === "&" || ch === "|") && (next === ch || (ch === "|" && next === "&"))) i++;
    } else if (ch === ">" || ch === "<") {
      // A redirection: drop it and its target (writes outside the worktree are the sandbox's job).
      if (/^\d+$/.test(word)) {
        word = "";
        inWord = false;
      }
      endWord();
      while (input[i + 1] === ">" || input[i + 1] === "<") i++;
      if (input[i + 1] === "&" && /[\d-]/.test(input[i + 2] ?? "")) {
        i += 2; // >&2, <&0, >&-: a file descriptor, not a file
        continue;
      }
      if (input[i + 1] === "&") i++;
      skipNext = true;
    } else if (ch === " " || ch === "\t") {
      endWord();
    } else if (ch === "#" && !inWord) {
      const end = input.indexOf("\n", i);
      i = end === -1 ? input.length : end - 1;
    } else {
      word += ch;
      inWord = true;
    }
  }
  endCommand();
}

const KEYWORDS = new Set(["!", "{", "}", "if", "then", "else", "elif", "fi", "do", "done", "while", "until", "time", "case", "esac"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Wrappers that run their arguments as the command, with the options they take a value for. */
const WRAPPERS: Record<string, { valued: string[]; positional?: number }> = {
  env: { valued: ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"] },
  timeout: { valued: ["-s", "--signal", "-k", "--kill-after"], positional: 1 },
  nice: { valued: ["-n", "--adjustment"] },
  nohup: { valued: [] },
  command: { valued: [] },
  builtin: { valued: [] },
  exec: { valued: ["-a"] },
  noglob: { valued: [] },
  stdbuf: { valued: ["-i", "-o", "-e"] },
  sudo: { valued: ["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U"] },
  doas: { valued: ["-u", "-C"] },
  xargs: { valued: ["-n", "-I", "-L", "-P", "-d", "-E", "-s", "-a", "--max-args", "--replace", "--max-procs", "--delimiter"] },
  watch: { valued: ["-n", "--interval", "-d"] },
  caffeinate: { valued: ["-t", "-w"] },
  arch: { valued: [] },
};

function stripWrappers(words: Word[]): { words: Word[]; split?: string } {
  let w = words.filter((x, i) => !(KEYWORDS.has(x) && words.slice(0, i).every((y) => KEYWORDS.has(y))));
  for (;;) {
    while (w.length && ASSIGNMENT.test(w[0]!)) w = w.slice(1);
    const name = w[0] ? basename(w[0]) : "";
    const wrapper = WRAPPERS[name];
    if (!wrapper || (name === "command" && /^-[vV]/.test(w[1] ?? ""))) return { words: w };
    let i = 1;
    for (; i < w.length; i++) {
      const arg = w[i]!;
      if (arg === "--") {
        i++;
        break;
      }
      if (name === "env" && ASSIGNMENT.test(arg)) continue;
      if (name === "env" && (arg === "-S" || arg === "--split-string")) return { words: [], split: w[i + 1] ?? "" };
      if (!arg.startsWith("-") || arg === "-") break;
      if (wrapper.valued.includes(arg)) i++;
    }
    i += wrapper.positional ?? 0;
    w = w.slice(i);
  }
}

function nonOptions(args: Word[]): Word[] {
  const out: Word[] = [];
  let rest = false;
  for (const a of args) {
    if (!rest && a === "--") rest = true;
    else if (rest || !a.startsWith("-") || a === "-") out.push(a);
  }
  return out;
}

const shortFlags = (args: Word[]) => new Set(args.filter((a) => /^-[A-Za-z]+$/.test(a)).flatMap((a) => [...a.slice(1)]));

const GIT_VALUED = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix"]);

function gitAction(args: Word[]): string | null {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) i += GIT_VALUED.has(args[i]!) ? 2 : 1;
  const sub = args[i];
  const rest = args.slice(i + 1);
  const flags = shortFlags(rest);
  const has = (...names: string[]) => names.some((n) => rest.includes(n));
  const first = nonOptions(rest)[0];
  switch (sub) {
    case "push":
      return "git push sends commits to a remote";
    case "send-email":
    case "imap-send":
      return `git ${sub} sends email`;
    case "remote":
      return ["add", "set-url", "rename", "remove", "rm", "set-head", "prune"].includes(first ?? "")
        ? `git remote ${first} changes the repo's remotes`
        : null;
    case "branch":
      return has("--delete", "--move", "--copy", "--force", "--edit-description") || ["d", "D", "m", "M", "c", "C", "f"].some((f) => flags.has(f))
        ? "git branch with this option changes or deletes branches"
        : null;
    case "tag":
      return has("--delete", "--force") || flags.has("d") || flags.has("f") ? "git tag with this option deletes or moves tags" : null;
    case "update-ref":
      return "git update-ref rewrites a branch pointer";
    case "symbolic-ref":
      return nonOptions(rest).length >= 2 ? "git symbolic-ref repoints a branch" : null;
    case "worktree":
      return ["add", "remove", "move", "prune", "repair", "lock", "unlock"].includes(first ?? "") ? `git worktree ${first} changes the repo's worktrees` : null;
    case "switch":
      return "git switch changes the checked-out branch";
    case "checkout":
      return flags.has("b") || flags.has("B") || has("--orphan", "--detach") ? "git checkout with this option changes the checked-out branch" : null;
    case "reflog":
      return first === "expire" || first === "delete" ? `git reflog ${first} deletes history` : null;
    case "filter-branch":
    case "filter-repo":
    case "replace":
      return `git ${sub} rewrites history`;
    case "credential":
    case "credential-cache":
    case "credential-store":
      return `git ${sub} handles stored credentials`;
    case "config":
      return has("--global", "--system") ? "git config --global changes git settings outside the repo" : null;
    default:
      return null;
  }
}

const NETWORK_TOOLS = new Set(["nc", "ncat", "netcat", "telnet", "ftp", "sftp", "scp", "ssh", "mosh", "socat", "tftp"]);
const HTTP_TOOLS = new Set(["curl", "wget", "http", "https", "xh", "aria2c", "httpie"]);
const REMOTE_SERVICE_TOOLS = new Set(["gh", "hub", "glab", "aws", "gcloud", "gsutil", "az", "kubectl", "helm", "heroku", "doctl"]);
const SYSTEM_TOOLS: Record<string, string> = {
  open: "open hands a file or URL to another app",
  osascript: "osascript controls other apps",
  mail: "mail sends email",
  mailx: "mailx sends email",
  sendmail: "sendmail sends email",
  msmtp: "msmtp sends email",
  security: "security reads or changes the Keychain",
  launchctl: "launchctl changes system services",
  crontab: "crontab changes scheduled jobs",
  shutdown: "shutdown stops the machine",
  reboot: "reboot restarts the machine",
  halt: "halt stops the machine",
};
/** Program → subcommands that publish or deploy. */
const PUBLISH: Record<string, string[]> = {
  npm: ["publish", "unpublish", "deprecate", "dist-tag", "owner", "adduser", "login", "token", "access", "team", "star"],
  pnpm: ["publish", "unpublish", "deprecate", "dist-tag", "owner", "adduser", "login"],
  yarn: ["publish", "login", "npm"],
  bun: ["publish"],
  cargo: ["publish", "yank", "owner", "login"],
  twine: ["upload", "register"],
  gem: ["push", "yank", "owner", "signin"],
  poetry: ["publish"],
  flit: ["publish"],
  hatch: ["publish"],
  uv: ["publish"],
  docker: ["push", "login"],
  podman: ["push", "login"],
  dotnet: ["nuget"],
  pod: ["trunk"],
  mvn: ["deploy"],
  vsce: ["publish"],
  ovsx: ["publish"],
  vercel: ["deploy", "--prod"],
  netlify: ["deploy"],
  firebase: ["deploy"],
  fly: ["deploy"],
  flyctl: ["deploy"],
  wrangler: ["deploy", "publish"],
  terraform: ["apply", "destroy", "import"],
};

const LOCAL_URL = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])(?::\d+)?(?:[/?#]|$)/i;
const ANY_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

function httpAction(name: string, args: Word[]): string | null {
  const targets = nonOptions(args).filter((a) => ANY_URL.test(a) || LOCAL_URL.test(a));
  // Only requests that clearly go to this machine pass; everything else would leave it.
  if (targets.length > 0 && targets.every((t) => LOCAL_URL.test(t))) return null;
  return `${name} makes a network request`;
}

const shown = (word: Word) => word.replaceAll(UNKNOWN, "…");

const DELETERS = new Set(["rm", "rmdir", "unlink", "shred", "srm", "trash", "mv"]);

function tempRoots(): string[] {
  return [...new Set([tmpdir(), "/tmp", "/private/tmp", "/var/folders", "/private/var/folders"])];
}

function inside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Why deleting `target` is outside what a card may touch, or null when it is fine. */
function pathProblem(target: string, cwd: string | null, ctx: ScanContext): string | null {
  if (target.includes(UNKNOWN)) return "its path depends on a variable or command output";
  let p = target === "~" || target.startsWith("~/") ? homedir() + target.slice(1) : target;
  if (p.startsWith("~")) return "its path is in another user's home";
  const glob = p.search(/[*?[]/);
  if (glob !== -1) p = p.slice(0, glob) || ".";
  if (!isAbsolute(p) && cwd === null) return "the folder it runs in is not known";
  const abs = resolve(cwd ?? "/", p);
  if ([...ctx.writeRoots, ...tempRoots()].some((root) => inside(root, abs))) return null;
  return `${abs} is outside the worktree`;
}

function findRoots(args: Word[]): Word[] {
  const roots: Word[] = [];
  for (const a of args) {
    if (a.startsWith("-") || a === "(" || a === "!") break;
    roots.push(a);
  }
  return roots.length ? roots : ["."];
}

function scan(words: Word[], cwd: string | null, ctx: ScanContext, depth: number): string | null {
  const stripped = stripWrappers(words);
  if (stripped.split !== undefined) return depth > 4 ? null : findIn(stripped.split, cwd, ctx, depth + 1)?.reason ?? null;
  const w = stripped.words;
  if (w.length === 0) return null;
  const name = basename(w[0]!);
  const args = w.slice(1);

  if (["sh", "bash", "zsh", "dash", "ksh", "fish"].includes(name)) {
    const c = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
    const script = c === -1 ? undefined : args[c + 1];
    return script !== undefined && depth <= 4 ? findIn(script, cwd, ctx, depth + 1)?.reason ?? null : null;
  }
  if (name === "eval") return depth <= 4 ? findIn(args.join(" "), cwd, ctx, depth + 1)?.reason ?? null : null;
  if (name === "git") return gitAction(args);
  if (REMOTE_SERVICE_TOOLS.has(name)) return `${name} talks to a remote service`;
  if (NETWORK_TOOLS.has(name)) return `${name} opens a network connection`;
  if (HTTP_TOOLS.has(name)) return httpAction(name, args);
  if (name === "rsync") return args.some((a) => /^rsync:\/\//.test(a) || /^[^/\s:]+:/.test(a)) ? "rsync copies to another machine" : null;
  if (SYSTEM_TOOLS[name]) return SYSTEM_TOOLS[name]!;
  const publish = PUBLISH[name];
  if (publish) {
    const ops = nonOptions(args);
    const sub = ops[0] === "npm" && name === "yarn" ? ops[1] : ops[0];
    if (sub && publish.includes(sub)) return `${name} ${sub} publishes or deploys`;
    if (args.includes("--prod") && publish.includes("--prod")) return `${name} --prod deploys`;
    return null;
  }
  if ((name === "gradle" || name === "gradlew") && args.some((a) => /^publish/.test(a))) return `${name} publish publishes a package`;
  if (DELETERS.has(name)) {
    for (const target of nonOptions(args)) {
      const problem = pathProblem(target, cwd, ctx);
      if (problem) return `${name} ${shown(target)}: ${problem}`;
    }
    return null;
  }
  if (name === "find" && args.some((a) => ["-delete", "-exec", "-execdir", "-ok", "-okdir"].includes(a))) {
    const destructive = args.includes("-delete") || args.some((a, i) => /^-(exec|ok)(dir)?$/.test(a) && DELETERS.has(basename(args[i + 1] ?? "")));
    if (!destructive) return null;
    for (const root of findRoots(args)) {
      const problem = pathProblem(root, cwd, ctx);
      if (problem) return `find ${shown(root)} deletes files: ${problem}`;
    }
  }
  return null;
}

function findIn(command: string, cwd: string | null, ctx: ScanContext, depth: number): OutwardAction | null {
  let dir = cwd;
  for (const words of splitCommands(command)) {
    const plain = stripWrappers(words).words;
    if (plain[0] === "cd" || plain[0] === "pushd") {
      const target = nonOptions(plain.slice(1))[0];
      if (target === undefined) dir = homedir();
      else if (target.includes(UNKNOWN) || target === "-") dir = null;
      else dir = resolve(dir ?? "/", target === "~" || target.startsWith("~/") ? homedir() + target.slice(1) : target);
      continue;
    }
    const reason = scan(words, dir, ctx, depth);
    if (reason) return { command: words.map(shown).join(" "), reason };
  }
  return null;
}

/** The first outward or irreversible action in a Bash command, or null. */
export function findOutwardAction(command: string, ctx: ScanContext): OutwardAction | null {
  return findIn(command, ctx.cwd, ctx, 0);
}

/*
 * Browser stop rules. The browser has no sandbox: these read the element the
 * agent names (its `element` description and `target` selector) and stop
 * clicks and keys that look like submitting, sending, buying, posting or
 * deleting. Best effort by design; the person can allow one such action.
 */

const OUTWARD_WORDS =
  /\b(submit|send|post|publish|reply|comment|share|tweet|buy|purchase|pay|payment|checkout|check out|place order|order now|book|reserve|subscribe|unsubscribe|sign ?up|register|create account|delete|remove|confirm|transfer|donate|apply|invite|merge|deploy|save|upload|accept|agree)\b/i;
const SEARCH_LIKE = /\b(search|find|filter|query|look ?up)\b/i;
const SAFE_URL = /^(https?:|about:blank$)/i;
const INTERACTIONS = new Set(["browser_click", "browser_hover", "browser_type", "browser_select_option", "browser_drag"]);
const WITH_FILENAME = new Set(["browser_snapshot", "browser_find", "browser_take_screenshot", "browser_console_messages", "browser_network_requests"]);

/** What one browser session remembers between calls (the last field typed into). */
export interface BrowserSession {
  lastTyped?: string;
}

export type BrowserDecision = { deny: string; block?: OutwardAction } | null;

/** The element as the agent named it, in quotes of our own (its quotes become single ones). */
const quote = (s: string) => `"${shorten(s.replace(/"/g, "'"))}"`;
function shorten(s: string, n = 140): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

/** Check one browser tool call (`tool` without its mcp__browser__ prefix). */
export function checkBrowserAction(tool: string, input: Record<string, unknown>, session: BrowserSession): BrowserDecision {
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  const described = `${str("element")} ${str("target")}`.trim();

  if (tool === "browser_navigate" || (tool === "browser_tabs" && str("url"))) {
    const url = str("url").trim();
    if (!SAFE_URL.test(url)) return { deny: `Only http and https pages can be opened, not ${quote(url)}.` };
  }
  if (WITH_FILENAME.has(tool) && str("filename")) {
    return { deny: "Leave out filename: Tequio saves browser files to the run's browser/ folder for you." };
  }
  if (INTERACTIONS.has(tool) && !str("element").trim() && !(tool === "browser_drag" && str("startElement").trim())) {
    return { deny: "Describe the element you act on in `element` (for example \"Search box\" or \"Next page link\")." };
  }

  const stop = (what: string, why: string): BrowserDecision => ({
    deny: `Stopped: ${why}. The person has been asked whether to allow it.`,
    block: { command: what, reason: why },
  });
  if (tool === "browser_click" && OUTWARD_WORDS.test(described)) {
    return stop(`click ${quote(described)}`, "it looks like it submits, sends, buys, posts or deletes something");
  }
  if (tool === "browser_type") {
    session.lastTyped = described;
    if (input.submit === true && !SEARCH_LIKE.test(described)) {
      return stop(`type into ${quote(described)} and press Enter`, "pressing Enter there may submit a form");
    }
  }
  if (tool === "browser_fill_form") {
    const fields = Array.isArray(input.fields) ? (input.fields as Record<string, unknown>[]) : [];
    const last = fields.at(-1);
    if (last) session.lastTyped = `${last.element ?? ""} ${last.name ?? ""}`.trim();
  }
  if (tool === "browser_press_key" && /^(Enter|NumpadEnter)$/i.test(str("key")) && !SEARCH_LIKE.test(session.lastTyped ?? "")) {
    return stop(`press Enter${session.lastTyped ? ` in ${quote(session.lastTyped)}` : ""}`, "pressing Enter there may submit a form");
  }
  if (tool === "browser_handle_dialog" && input.accept === true) {
    return stop("accept a page dialog", "confirm dialogs usually guard a submit or delete");
  }
  if (tool === "browser_drag") {
    const drag = `${str("startElement")} ${str("endElement")}`;
    if (OUTWARD_WORDS.test(drag)) return stop(`drag ${quote(drag)}`, "it looks like it deletes or moves something for good");
  }
  return null;
}
