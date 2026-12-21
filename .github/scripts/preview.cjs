// The PR preview comment and the decisions made from it, for
// actions/github-script steps in preview.yml and preview-cleanup.yml.
// README "PR preview deployments".

const MARKER = "<!-- shorpin-preview -->";
const BOX = /^- \[([ xX])\] Deploy a preview of this PR$/m;
const BOT = "github-actions[bot]";
const IDLE =
  "Tick the box to build a preview in CI and deploy it. Untick it to remove the preview; closing the PR removes it too.";

/** Apps in deploy/apps.json with a `preview` entry, with the PR's URL. */
function previewApps(pr) {
  const apps = require("../../deploy/apps.json");
  return Object.entries(apps)
    .filter(([, app]) => app.preview)
    .map(([name, app]) => ({
      name,
      image: app.preview.image,
      coolifyApp: app.preview.coolifyApp,
      url: `https://${app.preview.host.replace("{pr}", String(pr))}`,
    }));
}

/**
 * Sets the outputs a preview matrix runs over: `apps`, a list of app names,
 * and `config`, each app's settings by name. The matrix holds names only so
 * GitHub's default job names read `deploy (react-router)`, and a skipped job
 * plain `deploy` rather than its unevaluated `name:` template.
 */
function setAppOutputs(core, pr) {
  const apps = previewApps(pr);
  core.setOutput("apps", JSON.stringify(apps.map((app) => app.name)));
  core.setOutput("config", JSON.stringify(Object.fromEntries(apps.map((app) => [app.name, app]))));
}

function isTicked(body) {
  const match = body?.match(BOX);
  return match ? match[1] !== " " : false;
}

function render(ticked, status) {
  return [
    MARKER,
    "### Preview",
    "",
    `- [${ticked ? "x" : " "}] Deploy a preview of this PR`,
    "",
    status,
  ].join("\n");
}

function runLink(context) {
  return `[run](${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId})`;
}

async function findComment({ github, context }, pr) {
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...context.repo,
    issue_number: pr,
    per_page: 100,
  });
  return comments.find((c) => c.user?.login === BOT && c.body?.includes(MARKER));
}

async function writeComment({ github, context }, pr, comment, ticked, status) {
  const body = render(ticked, status);
  if (comment) {
    await github.rest.issues.updateComment({ ...context.repo, comment_id: comment.id, body });
    return comment;
  }
  const { data } = await github.rest.issues.createComment({
    ...context.repo,
    issue_number: pr,
    body,
  });
  return data;
}

/**
 * Works out what a preview.yml run should do and sets its outputs:
 * `action` (none, deploy or remove), `pr`, `sha`, `branch`, `comment` and
 * `apps` (JSON for the matrix).
 */
async function resolve({ github, context, core }) {
  const { eventName, payload } = context;
  const repo = `${context.repo.owner}/${context.repo.repo}`;
  const api = { github, context };
  const done = () => core.setOutput("action", "none");

  let pr;
  let action;
  let comment;

  if (eventName === "pull_request") {
    const { pull_request: pull } = payload;
    // A fork's run gets a read-only token and no secrets.
    if (pull.head.repo?.full_name !== repo) return done();
    pr = pull.number;
    comment = await findComment(api, pr);
    if (!comment) {
      await writeComment(api, pr, undefined, false, IDLE);
      return done();
    }
    if (!isTicked(comment.body)) return done();
    // Dependabot's own pushes run without secrets, so they can't deploy.
    if (context.actor === "dependabot[bot]") {
      await writeComment(
        api,
        pr,
        comment,
        true,
        `⚠️ Dependabot pushed \`${pull.head.sha.slice(0, 7)}\`, and its runs can't deploy. Untick and tick the box to rebuild.`,
      );
      return done();
    }
    action = "deploy";
  } else if (eventName === "issue_comment") {
    comment = payload.comment;
    if (!payload.issue.pull_request || comment.user.login !== BOT) return done();
    if (!comment.body.includes(MARKER)) return done();
    const was = isTicked(payload.changes?.body?.from);
    const now = isTicked(comment.body);
    if (was === now) return done();
    pr = payload.issue.number;

    // Ticking the box builds the PR's code with this repo's secrets, so only
    // people who could push that code themselves may do it.
    const { data: perm } = await github.rest.repos.getCollaboratorPermissionLevel({
      ...context.repo,
      username: payload.sender.login,
    });
    if (!["admin", "write"].includes(perm.permission)) {
      await writeComment(
        api,
        pr,
        comment,
        was,
        `Only collaborators with write access can change the preview (\`${payload.sender.login}\` can't).`,
      );
      return done();
    }
    action = now ? "deploy" : "remove";
  } else if (eventName === "workflow_dispatch") {
    pr = Number(payload.inputs.pr);
    comment = await findComment(api, pr);
    action = "deploy";
  } else {
    return done();
  }

  const { data: pull } = await github.rest.pulls.get({ ...context.repo, pull_number: pr });
  if (action === "deploy" && (pull.state !== "open" || pull.head.repo?.full_name !== repo)) {
    await writeComment(
      api,
      pr,
      comment,
      false,
      `Previews are only built for open PRs from ${repo}.`,
    );
    return done();
  }

  const sha = pull.head.sha;
  comment = await writeComment(
    api,
    pr,
    comment,
    action === "deploy",
    action === "deploy"
      ? `⏳ Building \`${sha.slice(0, 7)}\`… (${runLink(context)})`
      : `⏳ Removing the preview… (${runLink(context)})`,
  );

  core.setOutput("action", action);
  core.setOutput("pr", String(pr));
  core.setOutput("sha", sha);
  core.setOutput("branch", pull.head.ref);
  core.setOutput("comment", String(comment.id));
  setAppOutputs(core, pr);
}

/** Writes a finished run's result into the comment. */
async function report({ github, context }, { pr, sha, action, result }) {
  const api = { github, context };
  const comment = await findComment(api, pr);
  const short = sha.slice(0, 7);
  if (action === "remove") {
    const ok = result === "success";
    await writeComment(
      api,
      pr,
      comment,
      !ok,
      ok ? `Preview removed. ${IDLE}` : `❌ Removing the preview failed (${runLink(context)}).`,
    );
    return;
  }
  if (result !== "success") {
    await writeComment(
      api,
      pr,
      comment,
      true,
      `❌ The preview of \`${short}\` failed (${runLink(context)}).`,
    );
    return;
  }
  const links = previewApps(pr)
    .map((app) => `- ${app.name}: ${app.url}`)
    .join("\n");
  await writeComment(api, pr, comment, true, `✅ Deployed \`${short}\`:\n\n${links}`);
}

/** Unticks the comment once a closed PR's preview is gone. */
async function closed({ github, context }, pr) {
  const api = { github, context };
  const comment = await findComment(api, pr);
  if (comment && isTicked(comment.body)) {
    await writeComment(api, pr, comment, false, "PR closed, so the preview was removed.");
  }
}

module.exports = { previewApps, setAppOutputs, resolve, report, closed };
