import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { readJSON, atomic, key, contentKey, staticRecords } from '../lib/data.mjs';

const root = process.cwd();
const pendingPath = path.join(root, 'data/pending-review.json');
const queuePath = path.join(root, 'data/analysis-queue.json');
const rejectedCandidatesPath = path.join(root, 'data/rejected/irrelevant-candidates.json');

const pendingStore = await readJSON(pendingPath, { schema_version: '1.0', records: [] });
const candidates = Array.isArray(pendingStore.records) ? pendingStore.records : [];
if (!candidates.length) {
  console.log('No pending community candidates to review.');
  process.exit(0);
}

const args = process.argv.slice(2);
const flagValue = flag => {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
};
const approveArg = flagValue('--approve');
const rejectArg = flagValue('--reject');
const manualReason = flagValue('--reason') || 'Manual relevance review approved';
const approveAll = args.includes('--approve-all');

const approveSet = approveArg ? new Set(approveArg.split(',').map(s => s.trim()).filter(Boolean)) : null;
const rejectSet = rejectArg ? new Set(rejectArg.split(',').map(s => s.trim()).filter(Boolean)) : null;
const isManualMode = Boolean(approveAll || approveSet || rejectSet);

const apiKey = process.env.OPENAI_API_KEY;
if (!isManualMode && !apiKey) {
  console.log(`${candidates.length} community candidates awaiting review (set OPENAI_API_KEY for AI relevance verification or use --approve / --approve-all).`);
  process.exit(0);
}

const base = (process.env.OPENAI_BASE_URL || 'https://gw.gburouter.com/v1').replace(/\/$/, '');
const model = process.env.OPENAI_MODEL || 'gbu-azure-gpt-6-luna';

const PRODUCT_PROFILES = {
  'Wispr Flow': 'Wispr Flow: AI voice dictation & speech-to-text app across macOS, Windows, iOS, and Android.',
  Typeless: 'Typeless (Typeless AI): AI voice dictation / speech-to-text mobile & desktop keyboard/input tool (NOT generic typeless programming language theory).',
  Simeji: 'Simeji: Japanese mobile keyboard / input method app on iOS and Android.',
  Voiskey: 'Voiskey: AI voice input / dictation mobile keyboard app.',
  'Aqua Voice': 'Aqua Voice: AI voice dictation & speech-to-text application (NOT water parks, aquariums, or unrelated Aqua brands).'
};

async function checkEvidence(record) {
  try {
    const raw = JSON.parse(await readFile(path.join(root, record.evidence_ref), 'utf8'));
    const actualHash = createHash('sha256').update(JSON.stringify(raw)).digest('hex');
    return actualHash === record.raw_sha256;
  } catch {
    return false;
  }
}

async function judgeRelevanceAI(record) {
  const profile = PRODUCT_PROFILES[record.product] || record.product;
  const systemPrompt = [
    '你是严谨的产品舆情相关性审核员。判断来自 Reddit 或 Hacker News 的社区帖子/评论是否真正在讨论或提及指定的目标软件产品。',
    '只返回 JSON：{"decision":"relevant"|"irrelevant"|"uncertain","reason":"简短中文理由"}。',
    '- relevant：明确在评价、讨论、提问、比较或提及该目标软件产品（哪怕只是简短评价）。',
    '- irrelevant：同名异义词误命中（如普通编程概念 typeless、水族馆 aqua 等）、垃圾广告或完全无关话题。',
    '- uncertain：缺少上下文，无法确认是否指该软件产品。'
  ].join('\n');

  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(60000),
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: 'Return a valid json object as instructed. Input data:\n' + JSON.stringify({
            target_product: profile,
            platform: record.platform,
            context: record.context,
            url: record.url,
            content_original: record.content_original
          })
        }
      ]
    })
  });
  if (!response.ok) {
    const errBody = await response.json().catch(() => ({}));
    const msg = String(errBody.error?.message || '').slice(0, 200);
    throw new Error(`Relevance AI HTTP ${response.status}: ${msg}`);
  }
  const body = await response.json();
  const parsed = JSON.parse(body.choices?.[0]?.message?.content || 'null');
  if (!parsed || !['relevant', 'irrelevant', 'uncertain'].includes(parsed.decision) || typeof parsed.reason !== 'string' || !parsed.reason.trim()) {
    throw new Error('Invalid AI relevance response');
  }
  return parsed;
}

const baseline = await staticRecords(root).catch(() => []);
const published = (await readJSON(path.join(root, 'comments.json'), { records: [] })).records || [];
const queue = await readJSON(queuePath, { records: [] });
const rejectedCandidates = await readJSON(rejectedCandidatesPath, []);
const seenKeys = new Set([...baseline, ...published, ...queue.records].map(key));
const seenContents = new Set([...baseline, ...published, ...queue.records].map(contentKey));

const remaining = [];
let promotedCount = 0;
let rejectedCount = 0;

for (const record of candidates) {
  const k = key(record);
  const ck = contentKey(record);
  if (seenKeys.has(k) || seenContents.has(ck)) continue;

  if (!(await checkEvidence(record))) {
    rejectedCandidates.push({ record, rejected_at: new Date().toISOString(), reason: 'missing_or_mismatched_evidence' });
    rejectedCount++;
    continue;
  }

  let decision = 'uncertain';
  let reason = '';

  if (isManualMode) {
    if (approveAll || approveSet?.has(record.id) || approveSet?.has(record.source_id)) {
      decision = 'relevant';
      reason = manualReason;
    } else if (rejectSet?.has(record.id) || rejectSet?.has(record.source_id)) {
      decision = 'irrelevant';
      reason = flagValue('--reason') || 'Manual relevance review rejected';
    } else {
      remaining.push(record);
      continue;
    }
  } else {
    try {
      const verdict = await judgeRelevanceAI(record);
      decision = verdict.decision;
      reason = verdict.reason.trim();
    } catch (error) {
      console.warn(`[promote-candidates] ${record.id} deferred: ${error.message}`);
      remaining.push(record);
      continue;
    }
  }

  if (decision === 'relevant') {
    const promoted = {
      ...record,
      verification_status: 'relevance_verified',
      risk_status: 'Verified',
      risk_label: '社区官方 API 已留证·产品相关性已核验',
      relevance_verified_at: new Date().toISOString(),
      relevance_reason: reason,
      enrichment_status: 'pending'
    };
    delete promoted.is_test;
    delete promoted.test_run_id;
    queue.records.push(promoted);
    seenKeys.add(k);
    seenContents.add(ck);
    promotedCount++;
  } else if (decision === 'irrelevant') {
    rejectedCandidates.push({ record, rejected_at: new Date().toISOString(), reason });
    rejectedCount++;
  } else {
    remaining.push({ ...record, relevance_note: reason });
  }
}

await atomic(queuePath, queue);
await atomic(rejectedCandidatesPath, rejectedCandidates);
await atomic(pendingPath, {
  schema_version: '1.0',
  generated_at: new Date().toISOString(),
  records: remaining
});

console.log(`Promoted ${promotedCount} community candidates to analysis queue; rejected ${rejectedCount}; still pending ${remaining.length}.`);
