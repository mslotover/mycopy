#!/usr/bin/env node
/**
 * Runs before every deploy. A deploy replaces the whole live app, so deploying from an
 * out-of-date copy silently removes everything added since. This refuses unless the code
 * being deployed is this repository's main branch as it is on GitHub now (or newer), with
 * nothing uncommitted.
 *
 * To deploy anyway (for example, to roll back on purpose): ATRIUM_DEPLOY_ANYWAY=1 npm run deploy
 */
import { execSync } from "node:child_process";

const sh = (cmd) => execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const stop = (why) => {
  console.error(`\nNot deploying: ${why}\nSet ATRIUM_DEPLOY_ANYWAY=1 to deploy regardless.\n`);
  process.exit(1);
};

if (process.env.ATRIUM_DEPLOY_ANYWAY === "1") {
  console.log("Deploy checks skipped (ATRIUM_DEPLOY_ANYWAY=1).");
  process.exit(0);
}
try {
  const remote = sh("git remote get-url origin");
  if (!/[/:]mslotover\/atrium(\.git)?$/.test(remote)) stop(`this copy is from ${remote}, not github.com/mslotover/atrium, Atrium's only home.`);
  if (sh("git status --porcelain --untracked-files=no")) stop("there are uncommitted changes. Commit them (and get them onto main) first.");
  sh("git fetch --quiet origin main");
  const behind = Number(sh("git rev-list --count HEAD..origin/main"));
  if (behind > 0) stop(`this copy is ${behind} commit${behind === 1 ? "" : "s"} behind main on GitHub. Run "git pull origin main" (or merge main into your branch) first.`);
  const branch = sh("git rev-parse --abbrev-ref HEAD");
  const ahead = Number(sh("git rev-list --count origin/main..HEAD"));
  if (branch !== "main" || ahead > 0) console.warn(`Note: deploying ${branch === "main" ? "main with" : `branch ${branch},`} ${ahead} commit${ahead === 1 ? "" : "s"} not yet on main. Merge ${ahead === 1 ? "it" : "them"} into main afterwards, or the next deploy from main removes ${ahead === 1 ? "it" : "them"}.`);
  console.log("Deploy checks passed: up to date with main on GitHub.");
} catch (e) {
  stop(`couldn't check this copy against GitHub (${String(e.message ?? e).split("\n")[0]}).`);
}
