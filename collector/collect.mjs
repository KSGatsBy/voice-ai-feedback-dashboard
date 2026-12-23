import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import gplay from 'google-play-scraper';
import { weeklyWindow, inWindow, readJSON, atomic, staticRecords, key, contentKey } from '../lib/data.mjs';

const root = process.cwd();
const testMode = process.env.TEST_MODE === 'true';
const runRoot = testMode ? path.join(root, 'data/test') : root;
const daysFlagIdx = process.argv.indexOf('--days');
const collectDays = Number((daysFlagIdx >= 0 ? process.argv[daysFlagIdx + 1] : process.env.COLLECT_DAYS) || 0);

const now = new Date();
const activeWindow = testMode
  ? { start: new Date(process.env.TEST_START).toISOString(), end: new Date(process.env.TEST_END).toISOString(), timezone: 'Asia/Shanghai' }
  : collectDays > 0
    ? { start: new Date(now.getTime() - collectDays * 86400000).toISOString(), end: now.toISOString(), timezone: 'Asia/Shanghai' }
    : weeklyWindow(now);

const windowStartMs = Date.parse(activeWindow.start);
const windowEndMs = Date.parse(activeWindow.end);
const config = JSON.parse(await readFile(path.join(root, 'config/products.json'), 'utf8'));
const fetchedAt = now.toISOString();
const runId = fetchedAt.replace(/[:.]/g, '-');
const rawDir = path.join(runRoot, 'data/raw', runId);
let rawDirReady = false;

const sha256 = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const cleanText = value => String(value || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const iso = value => new Date(value).toISOString();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const testTag = testMode ? { is_test: true, test_run_id: runId } : {};

function normalizeRule(entry) {
  if (typeof entry === 'string') return { product: entry, query: `"${entry}"`, must_match: entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') };
  return entry;
}

function matchesProductContext(rule, text, extraContext = '') {
  const combined = `${text}\n${extraContext}`;
  if (rule.exclude_match && new RegExp(rule.exclude_match, 'i').test(combined)) return false;
  if (rule.must_match && !new RegExp(rule.must_match, 'i').test(combined)) return false;
  if (rule.context_match && !new RegExp(rule.context_match, 'i').test(combined)) return false;
  return true;
}

// Preload existing records in production mode so we never write raw evidence files for known duplicates.
const knownKeys = new Set();
const knownContents = new Set();
if (!testMode) {
  const baseline = await staticRecords(root).catch(() => []);
  const published = (await readJSON(path.join(root, 'comments.json'), { records: [] })).records || [];
  const queued = (await readJSON(path.join(root, 'data/analysis-queue.json'), { records: [] })).records || [];
  const existingPending = (await readJSON(path.join(root, 'data/pending-review.json'), { records: [] })).records || [];
  for (const r of [...baseline, ...published, ...queued, ...existingPending]) {
    if (r?.source && r?.source_id) knownKeys.add(key(r));
    if (r?.product && r?.content_original) knownContents.add(contentKey(r));
  }
}

const seenRunKeys = new Set();
const seenRunContents = new Set();
const records = [];
const pending = [];
const collectionErrors = [];
let attemptedSources = 0;
let succeededSources = 0;

const platformStatus = {
  'Google Play': { mode: 'public_scraper', status: 'idle', attempted: 0, succeeded: 0, new_records: 0, errors: [] },
  'App Store': { mode: 'public_itunes_rss', status: 'idle', attempted: 0, succeeded: 0, new_records: 0, errors: [] },
  Reddit: { mode: (process.env.REDDIT_CLIENT_ID && process.env.REDDIT_CLIENT_SECRET) ? 'oauth_api' : 'public_json_api', status: 'idle', attempted: 0, succeeded: 0, new_records: 0, errors: [] },
  'Hacker News': { mode: 'public_algolia_api', status: 'idle', attempted: 0, succeeded: 0, new_records: 0, errors: [] },
  'Product Hunt': { mode: 'graphql_v2_token', status: 'idle', attempted: 0, succeeded: 0, new_records: 0, errors: [] },
  'X (Twitter)': { mode: 'x_api_v2_bearer', status: 'idle', attempted: 0, succeeded: 0, new_records: 0, errors: [] }
};

function shouldAccept(source, sourceId, product, text, publishedAt) {
  if (!sourceId || !text) return false;
  if (!inWindow({ published_at: publishedAt }, activeWindow)) return false;
  const candidate = { source, source_id: sourceId, product, content_original: text };
  const k = key(candidate);
  const ck = contentKey(candidate);
  if (seenRunKeys.has(k) || seenRunContents.has(ck)) return false;
  if (!testMode && (knownKeys.has(k) || knownContents.has(ck))) return false;
  seenRunKeys.add(k);
  seenRunContents.add(ck);
  return true;
}

async function saveEvidence(source, id, raw) {
  if (!rawDirReady) {
    await mkdir(rawDir, { recursive: true });
    rawDirReady = true;
  }
  const safeId = String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
  const relative = `${testMode ? 'data/test/' : ''}data/raw/${runId}/${source}-${safeId}.json`;
  await atomic(path.join(root, relative), raw);
  return relative;
}

async function runSource(platformName, target, fn) {
  attemptedSources++;
  const st = platformStatus[platformName];
  if (st) st.attempted++;
  try {
    await fn();
    succeededSources++;
    if (st) st.succeeded++;
  } catch (error) {
    const message = String(error?.message || error);
    collectionErrors.push({ platform: platformName, target, message, at: new Date().toISOString() });
    if (st) st.errors.push(`${target}: ${message}`);
    console.warn(`[collect] ${target} failed (isolated): ${message}`);
  }
}

// 1. Google Play (official Play Store scraper, no key required)
for (const app of config.google_play || []) {
  const locales = Array.isArray(app.locales) && app.locales.length
    ? app.locales
    : (app.countries || []).flatMap(country => (app.languages || ['en']).map(lang => ({ country, lang })));

  for (const { country, lang } of locales) {
    await runSource('Google Play', `google_play:${app.product}:${country}:${lang}`, async () => {
      let nextToken;
      for (let page = 0; page < 3; page++) {
        const result = await gplay.reviews({
          appId: app.app_id,
          sort: gplay.sort.NEWEST,
          num: 200,
          country,
          lang,
          ...(nextToken ? { paginate: true, nextPaginationToken: nextToken } : {})
        });
        const list = result.data || [];
        if (!list.length) break;
        let oldestMs = Infinity;
        for (const review of list) {
          const sourceId = String(review.id || '');
          const text = cleanText(review.text);
          const publishedAt = iso(review.date);
          const ts = Date.parse(publishedAt);
          if (Number.isFinite(ts) && ts < oldestMs) oldestMs = ts;
          if (!shouldAccept('google_play', sourceId, app.product, text, publishedAt)) continue;
          const evidenceRef = await saveEvidence('google-play', `${country}-${sourceId}`, review);
          records.push({
            source: 'google_play',
            source_id: sourceId,
            product_id: app.app_id,
            product: app.product,
            platform: 'Google Play',
            context: `Google Play Store official review (${country.toUpperCase()})`,
            author: cleanText(review.userName) || 'Google Play user',
            published_at: publishedAt,
            date: publishedAt.replace('T', ' ').slice(0, 16),
            rating: Number(review.score),
            content_original: text,
            content_translation: '',
            sentiment: Number(review.score) >= 4 ? 'Positive' : Number(review.score) <= 2 ? 'Negative' : 'Neutral',
            sentimentLabel: Number(review.score) >= 4 ? '正向好评' : Number(review.score) <= 2 ? '负面/痛点' : '中立讨论',
            tag: '待分类',
            category_lvl1: '待分类',
            category_lvl2: '待分类',
            category_lvl3: '待分类',
            fetched_at: fetchedAt,
            raw_sha256: sha256(review),
            evidence_ref: evidenceRef,
            verification_status: 'official_api_verified',
            risk_status: 'Verified',
            risk_label: '官方商店响应已留证',
            url: `https://play.google.com/store/apps/details?id=${encodeURIComponent(app.app_id)}&reviewId=${encodeURIComponent(sourceId)}`,
            id: `GP-${sourceId}`,
            ...testTag
          });
          platformStatus['Google Play'].new_records++;
        }
        nextToken = result.nextPaginationToken;
        if (!nextToken || oldestMs < windowStartMs) break;
      }
    });
  }
}

// 2. Apple App Store RSS JSON (official Apple feed, no key required)
for (const app of config.app_store || []) {
  for (const country of app.countries) {
    await runSource('App Store', `app_store:${app.product}:${country}`, async () => {
      for (let page = 1; page <= 10; page += 1) {
        const endpoint = `https://itunes.apple.com/${country}/rss/customerreviews/page=${page}/id=${app.app_id}/sortby=mostrecent/json`;
        const response = await fetch(endpoint, { signal: AbortSignal.timeout(30000) });
        if (response.status === 404 || response.status === 400) break;
        if (!response.ok) throw new Error(`App Store reviews failed for ${app.product}/${country}: ${response.status}`);
        const textBody = await response.text();
        if (!textBody.trim()) break;
        const payload = JSON.parse(textBody);
        const rawEntry = payload.feed?.entry;
        const entries = Array.isArray(rawEntry) ? rawEntry : (rawEntry ? [rawEntry] : []);
        if (entries.length === 0) break;
        let allBeforeWindow = true;
        let sawReviewEntry = false;
        for (const review of entries) {
          if (!review['im:rating']) continue;
          sawReviewEntry = true;
          const sourceId = cleanText(review.id?.label);
          const text = cleanText(`${review.title?.label ? review.title.label + ' - ' : ''}${review.content?.label || ''}`);
          const publishedAt = iso(review.updated?.label);
          if (Date.parse(publishedAt) >= windowStartMs) allBeforeWindow = false;
          if (!shouldAccept('app_store', sourceId, app.product, text, publishedAt)) continue;
          const evidenceRef = await saveEvidence('app-store', `${country}-${sourceId}`, review);
          const rating = Number(review['im:rating']?.label);
          records.push({
            source: 'app_store',
            source_id: sourceId,
            product_id: app.app_id,
            bundle_id: app.bundle_id,
            product: app.product,
            platform: 'App Store',
            context: `Apple App Store official customer review (${country.toUpperCase()})`,
            author: cleanText(review.author?.name?.label) || 'App Store user',
            published_at: publishedAt,
            date: publishedAt.replace('T', ' ').slice(0, 16),
            updated_at: publishedAt,
            rating,
            app_version: cleanText(review['im:version']?.label),
            country,
            content_original: text,
            content_translation: '',
            sentiment: rating >= 4 ? 'Positive' : rating <= 2 ? 'Negative' : 'Neutral',
            sentimentLabel: rating >= 4 ? '正向好评' : rating <= 2 ? '负面/痛点' : '中立讨论',
            tag: '待分类',
            category_lvl1: '待分类',
            category_lvl2: '待分类',
            category_lvl3: '待分类',
            fetched_at: fetchedAt,
            raw_sha256: sha256(review),
            evidence_ref: evidenceRef,
            verification_status: 'official_api_verified',
            risk_status: 'Verified',
            risk_label: 'Apple 官方评论响应已留证',
            url: cleanText(review.link?.attributes?.href) || `https://apps.apple.com/${country}/app/id${app.app_id}`,
            id: `AS-${country}-${sourceId}`,
            ...testTag
          });
          platformStatus['App Store'].new_records++;
        }
        if (sawReviewEntry && allBeforeWindow) break;
      }
    });
  }
}

// 3. Product Hunt GraphQL v2 (honest credential status; never faked)
if (process.env.PRODUCT_HUNT_TOKEN) {
  const query = `query VerifiedComments($slug: String!, $after: String) {
    post(slug: $slug) {
      id slug url
      makers { id username }
      comments(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        edges { node { id body createdAt votesCount user { id username name } } }
      }
    }
  }`;
  for (const item of config.product_hunt || []) {
    await runSource('Product Hunt', `product_hunt:${item.product}`, async () => {
      let after = null;
      for (let page = 0; page < 10; page++) {
        const response = await fetch('https://api.producthunt.com/v2/api/graphql', {
          method: 'POST',
          signal: AbortSignal.timeout(30000),
          headers: { Authorization: `Bearer ${process.env.PRODUCT_HUNT_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ query, variables: { slug: item.slug, after } })
        });
        if (!response.ok) throw new Error(`Product Hunt API failed for ${item.product}: ${response.status}`);
        const payload = await response.json();
        if (payload.errors) throw new Error(`Product Hunt GraphQL error for ${item.product}: ${JSON.stringify(payload.errors)}`);
        const post = payload.data?.post;
        if (!post) break;
        const makerIds = new Set((post.makers || []).map(maker => String(maker?.id || '')));
        for (const edge of post.comments?.edges || []) {
          const comment = edge.node;
          const sourceId = String(comment?.id || '');
          const text = cleanText(comment?.body);
          const authorId = String(comment?.user?.id || '');
          if (!authorId || makerIds.has(authorId)) continue;
          const publishedAt = iso(comment.createdAt);
          if (!shouldAccept('product_hunt', sourceId, item.product, text, publishedAt)) continue;
          const evidence = { post_id: post.id, post_slug: post.slug, comment };
          const evidenceRef = await saveEvidence('product-hunt', sourceId, evidence);
          records.push({
            source: 'product_hunt',
            source_id: sourceId,
            product_id: String(post.id),
            product: item.product,
            platform: 'Product Hunt',
            context: 'Product Hunt official GraphQL user comment',
            author_id: authorId,
            author: cleanText(comment.user?.name || comment.user?.username) || 'Product Hunt user',
            published_at: publishedAt,
            date: publishedAt.replace('T', ' ').slice(0, 16),
            rating: null,
            content_original: text,
            content_translation: '',
            sentiment: 'Unclassified',
            sentimentLabel: '待分类',
            tag: '待分类',
            category_lvl1: '待分类',
            category_lvl2: '待分类',
            category_lvl3: '待分类',
            fetched_at: fetchedAt,
            raw_sha256: sha256(evidence),
            evidence_ref: evidenceRef,
            verification_status: 'official_api_verified',
            risk_status: 'Verified',
            risk_label: 'Product Hunt 官方用户评论响应已留证',
            url: `${post.url || `https://www.producthunt.com/posts/${item.slug}`}#comment-${sourceId}`,
            id: `PH-${sourceId}`,
            ...testTag
          });
          platformStatus['Product Hunt'].new_records++;
        }
        if (!post.comments?.pageInfo?.hasNextPage || !post.comments?.pageInfo?.endCursor) break;
        after = post.comments.pageInfo.endCursor;
      }
    });
  }
} else {
  platformStatus['Product Hunt'].status = 'skipped_missing_token';
  platformStatus['Product Hunt'].note = '未配置 PRODUCT_HUNT_TOKEN（Product Hunt 官方 GraphQL 接口要求开发者 Token），已如实跳过。';
}

// 4. X API v2 (honest credential status; never faked)
if (process.env.X_BEARER_TOKEN) {
  for (const item of config.x || []) {
    await runSource('X (Twitter)', `x:${item.product}`, async () => {
      let nextToken = null;
      const official = new Set((item.official_usernames || []).map(name => name.toLowerCase()));
      for (let page = 0; page < 5; page++) {
        const endpoint = new URL('https://api.x.com/2/tweets/search/recent');
        endpoint.searchParams.set('query', `${item.query} -is:retweet`);
        endpoint.searchParams.set('max_results', '100');
        endpoint.searchParams.set('tweet.fields', 'author_id,created_at,lang,public_metrics,conversation_id');
        endpoint.searchParams.set('expansions', 'author_id');
        endpoint.searchParams.set('user.fields', 'id,name,username,verified');
        if (nextToken) endpoint.searchParams.set('pagination_token', nextToken);
        const response = await fetch(endpoint, {
          signal: AbortSignal.timeout(30000),
          headers: { Authorization: `Bearer ${process.env.X_BEARER_TOKEN}` }
        });
        if (!response.ok) throw new Error(`X API failed for ${item.product}: ${response.status}`);
        const payload = await response.json();
        const tweets = payload.data || [];
        if (!tweets.length) break;
        const users = new Map((payload.includes?.users || []).map(user => [String(user.id), user]));
        let oldestMs = Infinity;
        for (const tweet of tweets) {
          const user = users.get(String(tweet.author_id));
          if (!tweet.id || official.has(String(user?.username || '').toLowerCase())) continue;
          const text = cleanText(tweet.text);
          const publishedAt = iso(tweet.created_at);
          const ts = Date.parse(publishedAt);
          if (Number.isFinite(ts) && ts < oldestMs) oldestMs = ts;
          if (!shouldAccept('x', String(tweet.id), item.product, text, publishedAt)) continue;
          const evidence = { tweet, user };
          const evidenceRef = await saveEvidence('x', tweet.id, evidence);
          records.push({
            source: 'x',
            source_id: String(tweet.id),
            product_id: item.product,
            product: item.product,
            platform: 'X (Twitter)',
            context: 'X API v2 original public user post',
            author_id: String(tweet.author_id),
            author: cleanText(user?.username || user?.name) || 'X user',
            published_at: publishedAt,
            date: publishedAt.replace('T', ' ').slice(0, 16),
            rating: null,
            content_original: text,
            content_translation: '',
            sentiment: 'Unclassified',
            sentimentLabel: '待分类',
            tag: '待分类',
            category_lvl1: '待分类',
            category_lvl2: '待分类',
            category_lvl3: '待分类',
            fetched_at: fetchedAt,
            raw_sha256: sha256(evidence),
            evidence_ref: evidenceRef,
            verification_status: 'official_api_verified',
            risk_status: 'Verified',
            risk_label: 'X API v2 原创公开帖子已留证',
            url: `https://x.com/${encodeURIComponent(user?.username || 'i')}/status/${tweet.id}`,
            id: `X-${tweet.id}`,
            ...testTag
          });
          platformStatus['X (Twitter)'].new_records++;
        }
        nextToken = payload.meta?.next_token;
        if (!nextToken || oldestMs < windowStartMs) break;
      }
    });
  }
} else {
  platformStatus['X (Twitter)'].status = 'skipped_missing_token';
  platformStatus['X (Twitter)'].note = '未配置 X_BEARER_TOKEN（X 官方 recent search 接口需付费开发者权限），已如实跳过。';
}

// 5. Hacker News Algolia Public API (stories + comments, disambiguated against homonyms)
for (const rawEntry of config.hacker_news || []) {
  const rule = normalizeRule(rawEntry);
  const product = rule.product;
  await runSource('Hacker News', `hacker_news:${product}`, async () => {
    const startSec = Math.floor(windowStartMs / 1000);
    const endSec = Math.ceil(windowEndMs / 1000);
    for (let page = 0; page < 5; page++) {
      const endpoint = new URL('https://hn.algolia.com/api/v1/search_by_date');
      endpoint.searchParams.set('query', rule.query || product);
      endpoint.searchParams.set('tags', '(story,comment)');
      endpoint.searchParams.set('hitsPerPage', '100');
      endpoint.searchParams.set('page', String(page));
      endpoint.searchParams.set('numericFilters', `created_at_i>=${startSec},created_at_i<${endSec}`);
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw new Error(`Hacker News API failed for ${product}: ${response.status}`);
      const payload = await response.json();
      const hits = payload.hits || [];
      if (!hits.length) break;
      for (const hit of hits) {
        const isStory = Array.isArray(hit._tags) && hit._tags.includes('story');
        const text = isStory
          ? cleanText(`${hit.title || ''} ${hit.story_text || ''}`)
          : cleanText(hit.comment_text);
        const sourceId = String(hit.objectID || '');
        const extraContext = `${cleanText(hit.story_title || '')} ${cleanText(hit.story_url || hit.url || '')}`;
        if (!testMode && !matchesProductContext(rule, text, extraContext)) continue;
        const publishedAt = iso(hit.created_at);
        if (!shouldAccept('hacker_news', sourceId, product, text, publishedAt)) continue;
        const evidenceRef = await saveEvidence('hacker-news', sourceId, hit);
        pending.push({
          source: 'hacker_news',
          source_id: sourceId,
          product_id: product,
          product,
          platform: 'Hacker News',
          context: isStory ? 'Hacker News official Algolia API story' : 'Hacker News official Algolia API comment',
          author: cleanText(hit.author) || 'Hacker News user',
          published_at: publishedAt,
          date: publishedAt.replace('T', ' ').slice(0, 16),
          rating: null,
          content_original: text,
          content_translation: '',
          sentiment: 'Unclassified',
          sentimentLabel: '待分类',
          tag: '待分类',
          category_lvl1: '待分类',
          category_lvl2: '待分类',
          category_lvl3: '待分类',
          fetched_at: fetchedAt,
          raw_sha256: sha256(hit),
          evidence_ref: evidenceRef,
          verification_status: 'public_api_candidate',
          risk_status: 'Pending',
          risk_label: 'HN 官方 API 原文已留证，待相关性复核',
          url: `https://news.ycombinator.com/item?id=${encodeURIComponent(sourceId)}`,
          id: `HN-${sourceId}`,
          ...testTag
        });
        platformStatus['Hacker News'].new_records++;
      }
      if (page + 1 >= (payload.nbPages || 1)) break;
    }
  });
}

// 6. Reddit (Dual-mode: OAuth API when credentials exist, automatic public .json API fallback otherwise!)
{
  const useOAuth = Boolean(process.env.REDDIT_CLIENT_ID && process.env.REDDIT_CLIENT_SECRET);
  const userAgent = process.env.REDDIT_USER_AGENT || 'macos:ai-voice-voc-collector:v2.1';
  let redditHeaders = { 'User-Agent': userAgent, Accept: 'application/json' };
  let redditBase = 'https://www.reddit.com';
  let oauthReady = !useOAuth;

  if (useOAuth) {
    await runSource('Reddit', 'reddit:oauth', async () => {
      const basic = Buffer.from(`${process.env.REDDIT_CLIENT_ID}:${process.env.REDDIT_CLIENT_SECRET}`).toString('base64');
      const tokenResponse = await fetch('https://www.reddit.com/api/v1/access_token', {
        method: 'POST',
        signal: AbortSignal.timeout(30000),
        headers: {
          Authorization: `Basic ${basic}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': userAgent
        },
        body: 'grant_type=client_credentials'
      });
      if (!tokenResponse.ok) throw new Error(`Reddit OAuth failed: ${tokenResponse.status}`);
      const { access_token: token } = await tokenResponse.json();
      redditHeaders = { Authorization: `Bearer ${token}`, 'User-Agent': userAgent, Accept: 'application/json' };
      redditBase = 'https://oauth.reddit.com';
      oauthReady = true;
    });
  }

  if (oauthReady) {
    for (const rawEntry of config.reddit || []) {
      const rule = normalizeRule(rawEntry);
      const product = rule.product;
      await runSource('Reddit', `reddit:${product}`, async () => {
        let after = null;
        const matchedThreads = [];
        for (let page = 0; page < 2; page++) {
          const searchPath = useOAuth ? '/search' : '/search.json';
          const endpoint = new URL(redditBase + searchPath);
          endpoint.searchParams.set('q', rule.query || `"${product}"`);
          endpoint.searchParams.set('sort', 'new');
          endpoint.searchParams.set('limit', '100');
          endpoint.searchParams.set('restrict_sr', 'false');
          endpoint.searchParams.set('raw_json', '1');
          if (after) endpoint.searchParams.set('after', after);
          const response = await fetch(endpoint, { signal: AbortSignal.timeout(30000), headers: redditHeaders });
          if (!response.ok) throw new Error(`Reddit search failed for ${product}: ${response.status}`);
          const payload = await response.json();
          const children = payload.data?.children || [];
          if (!children.length) break;
          let oldestMs = Infinity;
          for (const child of children) {
            const post = child.data;
            if (!post?.id) continue;
            const text = cleanText(`${post.title || ''}\n${post.selftext || ''}`);
            const publishedAt = iso(post.created_utc * 1000);
            const ts = Date.parse(publishedAt);
            if (Number.isFinite(ts) && ts < oldestMs) oldestMs = ts;
            if (!matchesProductContext(rule, text, `r/${post.subreddit || ''}`)) continue;
            if (ts >= windowStartMs - 30 * 86400000 && Number(post.num_comments) > 0 && matchedThreads.length < 8) {
              matchedThreads.push(post);
            }
            if (!shouldAccept('reddit', String(post.id), product, text, publishedAt)) continue;
            const evidenceRef = await saveEvidence('reddit', post.id, post);
            pending.push({
              source: 'reddit',
              source_id: String(post.id),
              product_id: product,
              product,
              platform: 'Reddit',
              context: `Reddit r/${post.subreddit} post`,
              author: cleanText(post.author) || 'Reddit user',
              published_at: publishedAt,
              date: publishedAt.replace('T', ' ').slice(0, 16),
              rating: null,
              content_original: text,
              content_translation: '',
              sentiment: 'Unclassified',
              sentimentLabel: '待分类',
              tag: '待分类',
              category_lvl1: '待分类',
              category_lvl2: '待分类',
              category_lvl3: '待分类',
              fetched_at: fetchedAt,
              raw_sha256: sha256(post),
              evidence_ref: evidenceRef,
              verification_status: 'public_api_candidate',
              risk_status: 'Pending',
              risk_label: 'Reddit 接口原文已留证，待相关性复核',
              url: `https://www.reddit.com${post.permalink}`,
              id: `RD-${post.id}`,
              ...testTag
            });
            platformStatus.Reddit.new_records++;
          }
          after = payload.data?.after;
          if (!after || oldestMs < windowStartMs - 30 * 86400000) break;
          if (!useOAuth) await sleep(600);
        }

        // Fetch reply comments under matched product threads
        for (const post of matchedThreads) {
          if (!useOAuth) await sleep(600);
          const commentsPath = useOAuth
            ? `/comments/${encodeURIComponent(post.id)}?sort=new&limit=100&depth=3&raw_json=1`
            : `/comments/${encodeURIComponent(post.id)}.json?sort=new&limit=100&depth=3&raw_json=1`;
          const res = await fetch(redditBase + commentsPath, { signal: AbortSignal.timeout(30000), headers: redditHeaders });
          if (!res.ok) continue;
          const listings = await res.json().catch(() => null);
          const commentListing = Array.isArray(listings) ? listings[1]?.data?.children : null;
          if (!Array.isArray(commentListing)) continue;

          const walk = async nodes => {
            for (const node of nodes) {
              if (node?.kind !== 't1' || !node.data) continue;
              const c = node.data;
              const body = cleanText(c.body);
              if (c.id && body && body !== '[deleted]' && body !== '[removed]' && c.author !== 'AutoModerator') {
                const publishedAt = iso(c.created_utc * 1000);
                const cid = `comment-${c.id}`;
                if (shouldAccept('reddit', cid, product, body, publishedAt)) {
                  const evidence = { post_id: post.id, post_title: post.title, subreddit: post.subreddit, comment: c };
                  const evidenceRef = await saveEvidence('reddit-comment', c.id, evidence);
                  pending.push({
                    source: 'reddit',
                    source_id: cid,
                    product_id: product,
                    product,
                    platform: 'Reddit',
                    context: `Reddit r/${post.subreddit} thread comment`,
                    author: cleanText(c.author) || 'Reddit user',
                    published_at: publishedAt,
                    date: publishedAt.replace('T', ' ').slice(0, 16),
                    rating: null,
                    content_original: body,
                    content_translation: '',
                    sentiment: 'Unclassified',
                    sentimentLabel: '待分类',
                    tag: '待分类',
                    category_lvl1: '待分类',
                    category_lvl2: '待分类',
                    category_lvl3: '待分类',
                    fetched_at: fetchedAt,
                    raw_sha256: sha256(evidence),
                    evidence_ref: evidenceRef,
                    verification_status: 'public_api_candidate',
                    risk_status: 'Pending',
                    risk_label: 'Reddit 评论已留证，待相关性复核',
                    url: `https://www.reddit.com${c.permalink || post.permalink}`,
                    id: `RDC-${c.id}`,
                    ...testTag
                  });
                  platformStatus.Reddit.new_records++;
                }
              }
              const replies = c.replies?.data?.children;
              if (Array.isArray(replies)) await walk(replies);
            }
          };
          await walk(commentListing);
        }
      });
      if (!useOAuth) await sleep(600);
    }
  }
}

for (const st of Object.values(platformStatus)) {
  if (st.status === 'skipped_missing_token') continue;
  if (st.attempted === 0) st.status = 'idle';
  else if (st.succeeded === st.attempted) st.status = 'ok';
  else if (st.succeeded > 0) st.status = 'partial_error';
  else st.status = 'error';
}
if (platformStatus.Reddit.mode === 'public_json_api' && platformStatus.Reddit.status === 'error' && platformStatus.Reddit.errors.some(e => e.includes('403'))) {
  platformStatus.Reddit.note = 'Reddit 公共 .json 接口返回 403，请配置环境变量 REDDIT_CLIENT_ID 与 REDDIT_CLIENT_SECRET 启用官方 OAuth API。';
}

// Persist immutable collection snapshot and merge unreviewed community candidates cleanly.
const weeklyDir = path.join(runRoot, testMode ? 'weekly' : 'data/weekly');
await mkdir(weeklyDir, { recursive: true });
const snapshot = {
  schema_version: '1.0',
  generated_at: fetchedAt,
  window: activeWindow,
  records: records.filter(r => inWindow(r, activeWindow)),
  platform_status: platformStatus,
  ...(collectionErrors.length ? { errors: collectionErrors } : {})
};
await atomic(path.join(weeklyDir, `${runId}.json`), snapshot);
await atomic(path.join(runRoot, testMode ? 'collected.json' : 'data/collected.json'), snapshot);
await atomic(path.join(runRoot, testMode ? 'collection-status.json' : 'data/collection-status.json'), {
  generated_at: fetchedAt,
  window: activeWindow,
  platforms: platformStatus
});

const pendingPath = path.join(runRoot, testMode ? 'pending-review.json' : 'data/pending-review.json');
const priorPending = testMode ? [] : ((await readJSON(pendingPath, { records: [] })).records || []);
const inWindowPending = pending.filter(r => inWindow(r, snapshot.window));
const mergedPending = [...priorPending];
const pendingKeys = new Set(priorPending.map(key));
const pendingContents = new Set(priorPending.map(contentKey));
for (const r of inWindowPending) {
  const cleanRecord = testMode ? { ...r, is_test: true, test_run_id: runId } : { ...r, collection_window: snapshot.window };
  if (!testMode) {
    delete cleanRecord.is_test;
    delete cleanRecord.test_run_id;
  }
  const k = key(cleanRecord);
  const ck = contentKey(cleanRecord);
  if (pendingKeys.has(k) || pendingContents.has(ck)) continue;
  mergedPending.push(cleanRecord);
  pendingKeys.add(k);
  pendingContents.add(ck);
}

await atomic(pendingPath, {
  schema_version: '1.0',
  generated_at: fetchedAt,
  records: mergedPending
});

if (collectionErrors.length) {
  await atomic(path.join(runRoot, testMode ? 'collection-errors.json' : 'data/collection-errors.json'), {
    generated_at: fetchedAt,
    errors: collectionErrors
  });
}

console.log(`Collected ${snapshot.records.length} official store/API records; ${inWindowPending.length} new community candidates (${mergedPending.length} pending review).`);
for (const [plat, st] of Object.entries(platformStatus)) {
  console.log(`  - ${plat} [${st.mode}]: ${st.status} (new=${st.new_records}${st.note ? ` | ${st.note}` : ''})`);
}
if (attemptedSources > 0 && succeededSources === 0) {
  process.exitCode = 1;
}
