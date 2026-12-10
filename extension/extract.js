// Extracts a post's data from X's DOM. Only what the user sees on screen is read.
// A pure function: the test page loads the same file (test/fixtures/x-dom.html).
//
// X dropped its data-testids in late 2026. A post is still an <article>, but the author sits in
// [data-anchor-to-hovered-child], the text in a div[dir=auto], a quoted post in its own <article> inside
// [data-slot="embedded-tweet-frame"], and there is no <time>. The older data-testid markup (which the
// test page mimics) is still read as a fallback.
(() => {
  const STATUS_PATH = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/;
  const STATUS_ONLY = /^\/[A-Za-z0-9_]{1,15}\/status\/\d+\/?$/;
  const PROFILE_PATH = /^\/([A-Za-z0-9_]{1,15})\/?$/;
  const HANDLE = /@([A-Za-z0-9_]{1,15})/;
  const SNOWFLAKE_EPOCH = 1288834974657n; // ms; X's ids carry their creation time above bit 22

  function statusUrl(href) {
    try {
      const m = STATUS_PATH.exec(new URL(href, location.origin).pathname);
      return m ? `https://x.com/${m[1]}/status/${m[2]}` : null;
    } catch {
      return null;
    }
  }

  function isStatusLink(a) {
    try {
      return STATUS_ONLY.test(new URL(a.href, location.origin).pathname);
    } catch {
      return false;
    }
  }

  // X no longer puts a <time> in posts; the status id says when the post was made.
  function idTime(url) {
    const id = /\/status\/(\d+)$/.exec(url ?? '')?.[1];
    if (!id) return null;
    try {
      return new Date(Number((BigInt(id) >> 22n) + SNOWFLAKE_EPOCH)).toISOString();
    } catch {
      return null;
    }
  }

  // A t.co link's title holds the expanded URL. Older markup showed it as the link text, with "…" added by X.
  function expandedLink(a) {
    if (/^https?:\/\/\S+$/.test(a.title)) return a.title;
    const shown = a.textContent.replace(/…$/, '').trim();
    return /^https:\/\/\S+$/.test(shown) ? shown : a.href;
  }

  // Emoji come as <img alt>, line breaks as <br>, and links with shortened text.
  // A button inside the text is X's "Show more", not part of the post.
  function readText(el) {
    let out = '';
    (function walk(node) {
      for (const n of node.childNodes) {
        if (n.nodeType === Node.TEXT_NODE) out += n.nodeValue;
        else if (n.nodeName === 'IMG') out += n.alt || '';
        else if (n.nodeName === 'BR') out += '\n';
        else if (n.nodeName === 'BUTTON') continue;
        else if (n.nodeName === 'A' && /^https:\/\/t\.co\//.test(n.href)) out += expandedLink(n);
        else if (n.nodeType === Node.ELEMENT_NODE) walk(n);
      }
    })(el);
    return out.trim();
  }

  function largeImage(src) {
    try {
      const u = new URL(src);
      if (u.hostname === 'pbs.twimg.com' && u.searchParams.has('name')) u.searchParams.set('name', 'large');
      return u.href;
    } catch {
      return null;
    }
  }

  function readAuthor(header, userName) {
    if (header) {
      const name = header.querySelector('a div[dir="auto"]');
      const handle =
        HANDLE.exec(header.querySelector('a span[dir="ltr"]')?.textContent ?? '')?.[1] ??
        PROFILE_PATH.exec(header.querySelector('a[href]')?.getAttribute('href') ?? '')?.[1] ??
        null;
      return { name: name ? readText(name) || null : null, handle };
    }
    if (userName) {
      const [nameBlock, handleBlock] = userName.children;
      return {
        name: nameBlock ? readText(nameBlock) || null : null,
        handle: HANDLE.exec((handleBlock ?? userName).textContent)?.[1] ?? null,
      };
    }
    return null;
  }

  function readPost(scope, accept) {
    const pick = (sel) => [...scope.querySelectorAll(sel)].filter(accept);
    const header = pick('[data-anchor-to-hovered-child]')[0];
    const userName = pick('[data-testid="User-Name"]')[0];
    // The post's text: not the author's name (a link in the header). X marks it with lang, except
    // when it shows its own translation.
    const body = (el) => !el.closest('a, [data-anchor-to-hovered-child], [data-testid="User-Name"]');
    const textEl =
      pick('[data-testid="tweetText"]')[0] ??
      pick('div[dir="auto"][lang]').find(body) ??
      pick('div[dir="auto"]').find(body) ??
      null;
    const time = pick('time[datetime]')[0];
    const link = time?.closest('a[href*="/status/"]') ?? (time ? null : pick('a[href*="/status/"]').find(isStatusLink));
    const url = link ? statusUrl(link.href) : null;

    const links = [
      ...(textEl ? [...textEl.querySelectorAll('a[href^="https://t.co/"]')].map(expandedLink) : []),
      ...pick('[data-testid="card.wrapper"] a[href^="http"]').map((a) => a.href),
      // A link card: the t.co links outside the text.
      ...pick('a[href^="https://t.co/"]')
        .filter((a) => !textEl?.contains(a))
        .map((a) => a.href),
    ];
    const media = [
      ...pick('[data-testid="tweetPhoto"] img[src], img[src^="https://pbs.twimg.com/media/"]').map((img) =>
        largeImage(img.src),
      ),
      ...pick('video[poster]').map((v) => v.poster),
      ...pick('img[src*="_video_thumb/"]').map((img) => img.src),
    ];

    return {
      url,
      author: readAuthor(header, userName),
      time: time?.getAttribute('datetime') ?? idTime(url),
      text: textEl ? readText(textEl) : '',
      truncated:
        pick('[data-testid="tweet-text-show-more-link"]').length > 0 || !!textEl?.querySelector(':scope > button'),
      media: [...new Set(media.filter(Boolean))],
      links: [...new Set(links.filter(Boolean))],
    };
  }

  function extractTweet(article) {
    // The quoted post: X's embed frame, or in the older markup the role="link" box holding the second User-Name.
    const names = article.querySelectorAll('[data-testid="User-Name"]');
    const quotedBox =
      article.querySelector('[data-slot="embedded-tweet-frame"]') ?? names[1]?.closest('div[role="link"]') ?? null;
    const post = readPost(article, (el) => !quotedBox || !quotedBox.contains(el));
    post.quoted = quotedBox ? readPost(quotedBox, () => true) : null;

    // If a focused post has no timestamp link, use the page URL when the author matches.
    if (!post.url) {
      const pageUrl = statusUrl(location.href);
      const pageHandle = pageUrl && STATUS_PATH.exec(new URL(pageUrl).pathname)[1];
      if (pageHandle && pageHandle.toLowerCase() === post.author?.handle?.toLowerCase()) {
        post.url = pageUrl;
        post.time ??= idTime(pageUrl);
      }
    }
    return post;
  }

  globalThis.x2cExtract = { extractTweet };
})();
