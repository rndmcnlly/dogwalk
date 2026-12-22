// Shared by deploy.py and npm run deploy. Bind source to the bundle itself:
// an unstamped build cannot inherit a previous deployment's setting.
import { execFileSync, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function sourceStamp(root = resolve(import.meta.dirname, "..")) {
  const git = (...args) => execFileSync("git", args, {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  });
  try {
    // A source archive unpacked into another checkout has no known revision.
    if (git("rev-parse", "--show-prefix").trim()) return "unknown";
    const status = git("status", "--porcelain=v2", "--branch", "--no-ahead-behind",
      "--untracked-files=normal", "--ignore-submodules=none");
    const revision = /^# branch\.oid ([0-9a-f]{40})$/m.exec(status)?.[1];
    if (revision) return `${/^[^#\n]/m.test(status) ? "dirty" : "clean"}:${revision}`;
  } catch {
    // Git unavailable, unreadable checkout, or output exceeded the buffer.
  }
  return "unknown";
}

export function voiceDeployArgs(stamp) {
  return ["deploy", "--define", `DOGWALK_SOURCE:${JSON.stringify(stamp)}`];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stamp = sourceStamp();
  console.log(`Voice Worker source: ${stamp}`);
  const wrangler = resolve(import.meta.dirname, "node_modules/wrangler/bin/wrangler.js");
  const result = spawnSync(process.execPath, [wrangler, ...voiceDeployArgs(stamp), ...process.argv.slice(2)],
    { cwd: import.meta.dirname, stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
