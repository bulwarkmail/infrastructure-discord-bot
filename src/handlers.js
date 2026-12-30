const { postMessage } = require('./discord');

const MAX_TITLE = 256;
const MAX_AUTHOR = 256;
const MAX_DESCRIPTION = 4096;
const MAX_FOOTER = 2048;
const MAX_EMBED_TOTAL = 6000;

const COLOR = {
  push: 0x4c8eda,
  issueOpen: 0x2cbe4e,
  issueClose: 0xcb2431,
  prOpen: 0x2cbe4e,
  prMerge: 0x6f42c1,
  prClose: 0xcb2431,
  release: 0xf5a623,
  prerelease: 0x9e9e9e,
};

function logChannel() {
  return process.env.DISCORD_LOG_CHANNEL_ID;
}

function releaseChannel() {
  return process.env.DISCORD_RELEASE_CHANNEL_ID;
}

function truncate(s, n) {
  if (s == null) return '';
  const str = String(s);
  if (n <= 0) return '';
  return str.length > n ? str.slice(0, n - 1) + '…' : str;
}

function embedLength(e) {
  return (
    (e.title?.length ?? 0) +
    (e.description?.length ?? 0) +
    (e.author?.name?.length ?? 0) +
    (e.footer?.text?.length ?? 0)
  );
}

/** Enforce Discord's per-field and 6000-char total embed limits. */
function fitEmbed(embed) {
  const out = { ...embed };
  if (out.author?.name != null) out.author = { ...out.author, name: truncate(out.author.name, MAX_AUTHOR) };
  if (out.title != null) out.title = truncate(out.title, MAX_TITLE);
  if (out.description != null) out.description = truncate(out.description, MAX_DESCRIPTION);
  if (out.footer?.text != null) out.footer = { ...out.footer, text: truncate(out.footer.text, MAX_FOOTER) };

  let overflow = embedLength(out) - MAX_EMBED_TOTAL;
  if (overflow > 0 && out.description) {
    const keep = Math.max(0, out.description.length - overflow);
    out.description = truncate(out.description, keep);
    overflow = embedLength(out) - MAX_EMBED_TOTAL;
  }
  if (overflow > 0 && out.footer?.text) {
    const keep = Math.max(0, out.footer.text.length - overflow);
    out.footer = { ...out.footer, text: truncate(out.footer.text, keep) };
  }
  return out;
}

function repoAuthor(p) {
  return {
    name: truncate(p.repository?.full_name || 'unknown', MAX_AUTHOR),
    url: p.repository?.html_url,
    icon_url: p.sender?.avatar_url,
  };
}

async function handlePush(p) {
  if (!Array.isArray(p?.commits) || !p.commits.length) return;
  if (p.deleted) return;
  const branch = typeof p.ref === 'string' ? p.ref.replace(/^refs\/heads\//, '') : 'unknown';
  const shown = p.commits.slice(0, 10);
  const lines = shown.map((c) => {
    const msg = typeof c?.message === 'string' ? c.message.split('\n')[0] : '';
    const sha = typeof c?.id === 'string' ? c.id.slice(0, 7) : '???????';
    const author = truncate(c?.author?.name || c?.author?.username || 'unknown', 64);
    const link = c?.url ? `[\`${sha}\`](${c.url})` : `\`${sha}\``;
    return `${link} ${truncate(msg, 70)} — ${author}`;
  });
  if (p.commits.length > shown.length) {
    lines.push(`…and ${p.commits.length - shown.length} more`);
  }
  const embed = fitEmbed({
    color: COLOR.push,
    author: repoAuthor(p),
    title: `${p.commits.length} commit${p.commits.length === 1 ? '' : 's'} to \`${branch}\``,
    url: p.compare,
    description: lines.join('\n'),
    timestamp: new Date().toISOString(),
  });
  await postMessage(logChannel(), { embeds: [embed] });
}

async function handleIssues(p) {
  if (!p?.issue || !p?.repository) return;
  if (!['opened', 'closed', 'reopened'].includes(p.action)) return;
  const isClose = p.action === 'closed';
  const login = p.sender?.login || 'someone';
  const embed = fitEmbed({
    color: isClose ? COLOR.issueClose : COLOR.issueOpen,
    author: {
      name: `${p.repository.full_name} · ${login} ${p.action} issue`,
      url: p.sender?.html_url,
      icon_url: p.sender?.avatar_url,
    },
    title: `#${p.issue.number ?? '?'} ${truncate(p.issue.title || '', 200)}`,
    url: p.issue.html_url,
    description: p.action === 'opened' ? truncate(p.issue.body || '', 500) : undefined,
    timestamp: new Date().toISOString(),
  });
  await postMessage(logChannel(), { embeds: [embed] });
}

async function handlePullRequest(p) {
  if (!p?.pull_request || !p?.repository) return;
  let kind, color;
  if (p.action === 'opened' || p.action === 'reopened') {
    kind = p.action;
    color = COLOR.prOpen;
  } else if (p.action === 'closed') {
    if (p.pull_request.merged) {
      kind = 'merged';
      color = COLOR.prMerge;
    } else {
      kind = 'closed';
      color = COLOR.prClose;
    }
  } else {
    return;
  }
  const login = p.sender?.login || 'someone';
  const embed = fitEmbed({
    color,
    author: {
      name: `${p.repository.full_name} · ${login} ${kind} PR`,
      url: p.sender?.html_url,
      icon_url: p.sender?.avatar_url,
    },
    title: `#${p.pull_request.number ?? '?'} ${truncate(p.pull_request.title || '', 200)}`,
    url: p.pull_request.html_url,
    description: p.action === 'opened' ? truncate(p.pull_request.body || '', 500) : undefined,
    timestamp: new Date().toISOString(),
  });
  await postMessage(logChannel(), { embeds: [embed] });
}

// 'published' fires for stable and pre-releases alike; GitHub additionally
// sends 'prereleased' (or 'released') for the same release, so listening to
// both would post a pre-release twice.
const RELEASE_ACTIONS = new Set(['published']);

async function handleRelease(p) {
  if (!p?.release || !p?.repository) return;
  if (!RELEASE_ACTIONS.has(p.action)) {
    console.log(`[release] skip action=${p.action}`);
    return;
  }
  const r = p.release;
  const embed = fitEmbed({
    color: r.prerelease ? COLOR.prerelease : COLOR.release,
    author: repoAuthor(p),
    title: `🎉 ${r.name || r.tag_name || 'Release'}${r.prerelease ? ' (pre-release)' : ''}`,
    url: r.html_url,
    description: truncate(r.body || '_No changelog provided._', 4000),
    timestamp: r.published_at || new Date().toISOString(),
    footer: { text: `tag ${r.tag_name || 'unknown'}` },
  });
  await postMessage(releaseChannel(), {
    content: '@everyone',
    embeds: [embed],
    allowed_mentions: { parse: ['everyone'] },
  });
}

async function handleEvent(event, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
  const action = payload.action;
  const repo = payload.repository?.full_name || '?';
  console.log(`[event] ${event}${action ? ` action=${action}` : ''} repo=${repo}`);
  switch (event) {
    case 'push':
      return handlePush(payload);
    case 'issues':
      return handleIssues(payload);
    case 'pull_request':
      return handlePullRequest(payload);
    case 'release':
      return handleRelease(payload);
    case 'ping':
      return;
    default:
      return;
  }
}

module.exports = { handleEvent, fitEmbed };
