const assert = require('node:assert/strict');
const { after, before, describe, it } = require('node:test');

process.env.DISCORD_LOG_CHANNEL_ID = 'chan-log';
process.env.DISCORD_RELEASE_CHANNEL_ID = 'chan-rel';
process.env.DISCORD_BOT_TOKEN = 'test-token';

const posted = [];
const discord = require('../src/discord');
const origPost = discord.postMessage;

before(() => {
  discord.postMessage = async (channelId, payload) => {
    posted.push({ channelId, payload });
    return { id: 'msg-1' };
  };
  delete require.cache[require.resolve('../src/handlers')];
});

after(() => {
  discord.postMessage = origPost;
});

function totalEmbedLen(e) {
  return (
    (e.title?.length ?? 0) +
    (e.description?.length ?? 0) +
    (e.author?.name?.length ?? 0) +
    (e.footer?.text?.length ?? 0)
  );
}

describe('handlers Discord limits and malformed payloads', () => {
  it('caps push title, author, and description within Discord limits', async () => {
    const { handleEvent } = require('../src/handlers');
    posted.length = 0;
    const longBranch = 'feature/' + 'b'.repeat(400);
    const commits = Array.from({ length: 10 }, (_, i) => ({
      id: String(i).repeat(40).slice(0, 40),
      url: `https://github.com/org/${'r'.repeat(180)}/commit/${'a'.repeat(40)}`,
      message: 'x'.repeat(300),
      author: { name: 'A'.repeat(400) },
    }));
    await handleEvent('push', {
      ref: `refs/heads/${longBranch}`,
      repository: { full_name: `org/${'r'.repeat(300)}`, html_url: 'https://github.com/org/repo' },
      sender: { avatar_url: 'https://example.org/a.png' },
      compare: 'https://github.com/org/repo/compare/a...b',
      commits,
    });
    assert.equal(posted.length, 1);
    const e = posted[0].payload.embeds[0];
    assert.ok(e.title.length <= 256, `title ${e.title.length} > 256`);
    assert.ok(e.author.name.length <= 256, `author ${e.author.name.length} > 256`);
    assert.ok(e.description.length <= 4096, `description ${e.description.length} > 4096`);
    assert.ok(totalEmbedLen(e) <= 6000, `total ${totalEmbedLen(e)} > 6000`);
  });

  it('caps release title, footer, and total embed size within Discord 6000-char limit', async () => {
    const { handleEvent } = require('../src/handlers');
    posted.length = 0;
    await handleEvent('release', {
      action: 'published',
      repository: { full_name: 'org/' + 'n'.repeat(280), html_url: 'https://github.com/org/repo' },
      sender: { avatar_url: 'https://example.org/a.png' },
      release: {
        name: 'Release ' + 'v'.repeat(400),
        tag_name: 't'.repeat(2500),
        html_url: 'https://github.com/org/repo/releases/tag/v1',
        body: 'B'.repeat(5000),
        prerelease: true,
        published_at: '2026-01-01T00:00:00Z',
      },
    });
    assert.equal(posted.length, 1);
    const e = posted[0].payload.embeds[0];
    assert.ok(e.title.length <= 256, `title ${e.title.length} > 256`);
    assert.ok(e.author.name.length <= 256, `author ${e.author.name.length} > 256`);
    assert.ok(e.footer.text.length <= 2048, `footer ${e.footer.text.length} > 2048`);
    assert.ok(e.description.length <= 4096, `description ${e.description.length} > 4096`);
    assert.ok(totalEmbedLen(e) <= 6000, `total ${totalEmbedLen(e)} > 6000`);
  });

  it('does not crash on malformed or partial GitHub webhook payloads', async () => {
    const { handleEvent } = require('../src/handlers');
    posted.length = 0;
    await handleEvent('push', null);
    await handleEvent('push', { commits: [{}] });
    await handleEvent('issues', { action: 'opened' });
    await handleEvent('pull_request', { action: 'opened' });
    await handleEvent('release', { action: 'published' });
    assert.equal(posted.length, 1); // only push with 1 empty commit posts safely
  });
});
