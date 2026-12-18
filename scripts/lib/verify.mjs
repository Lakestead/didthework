// Checks the scorer's output against the evidence: every item must quote, verbatim, the event it
// names, and that event must have been said by the party the item credits.

export const CATEGORIES = ['direction', 'insights', 'questions', 'research'];
export const ROUND_TYPES = ['redirect', 'new_idea', 'challenge', 'change_request', 'approval', 'comprehend', 'info'];

// Whitespace-insensitive comparison (the evidence is wrapped for reading), with curly quotes and
// dashes folded to plain forms. Nothing else is forgiven: a changed word fails.
export function canon(s) {
  return String(s ?? '')
    .replace(/[‘’‛′]/g, "'")
    .replace(/[“”‟″]/g, '"')
    .replace(/[–—−]/g, '-')
    .replace(/…/g, '...')
    .replace(/\s+/g, ' ')
    .trim();
}

// The words in an event that are the speaker's own. A hand edit also shows the lines the person
// removed, and form answers also show the AI's options the person picked; `said` (hand edits) and
// `typed` (form answers) hold only what the person wrote.
function own(ev) {
  if (ev?.kind === 'person_edit' || ev?.kind === 'person_review' || ev?.kind === 'person_comment') return canon(ev.said);
  if (ev?.kind === 'person_form') return canon(ev.typed);
  return canon(ev?.text);
}

// Where a quote from this event may come from: anywhere in its text, except a hand edit, where it
// must be in the lines the person wrote.
// A comment in the document (PERSON COMMENT, December 17, 2026) is quoted from its own text too.
const quotable = (ev) => (ev?.kind === 'person_edit' || ev?.kind === 'person_review' || ev?.kind === 'person_comment' ? canon(ev.said) : canon(ev?.text));
// Person events that are not messages, so never rounds: hand edits, review comments and comments in the document.
const NOT_MESSAGE = new Set(['person_edit', 'person_review', 'person_comment']);

function speakerOf(ev) {
  if (!ev) return null;
  if (ev.who === 'person') return 'person';
  if (ev.who === 'ai') return 'ai';
  return 'system';
}

// Returns {items, rejected, rounds, roundProblems}.
export function verifyOutput(output, events) {
  const byN = new Map(events.map((e) => [e.n, e]));
  const items = [];
  const rejected = [];
  for (const [idx, raw] of (output?.items || []).entries()) {
    const it = { ...raw };
    const why = [];
    const event = Number(String(it.event ?? '').replace(/^E/i, ''));
    const ev = byN.get(event);
    if (!CATEGORIES.includes(it.category)) why.push(`unknown category "${it.category}"`);
    if (it.by !== 'person' && it.by !== 'ai') why.push(`"by" must be person or ai`);
    const w = Number(it.weight);
    if (!Number.isInteger(w) || w < 1 || w > 3) why.push('weight must be 1, 2 or 3');
    if (!ev) why.push(`event E${it.event} does not exist`);
    // A review comment is written after the work, on GitHub: evidence of understanding only.
    else if (ev.kind === 'person_review') why.push(`E${event} is a review comment; it counts toward understanding only`);
    const q = canon(it.quote);
    if (!q) why.push('no quote');
    if (ev && q) {
      if (!quotable(ev).includes(q)) why.push(`quote not found verbatim in E${event}`);
      const sp = speakerOf(ev);
      if (sp !== it.by) why.push(`E${event} was said by ${sp}, item credits ${it.by}`);
      // First in the record: a verbatim echo of words the other party said earlier is not credit.
      // Only checked for quotes long enough to be substance (30+ chars).
      if (q.length >= 30 && sp === it.by) {
        const other = it.by === 'person' ? 'ai' : 'person';
        const earlier = events.find((e) => e.n < event && speakerOf(e) === other && own(e).includes(q));
        if (earlier) why.push(`quote already appears in earlier ${other} message E${earlier.n}; credit goes to whoever said it first`);
      }
    }
    if (why.length) {
      rejected.push({ index: idx, item: raw, reasons: why });
      continue;
    }
    let summary = String(it.summary ?? '').replace(/\s+/g, ' ').trim();
    if (summary.length > 160) summary = summary.slice(0, 157) + '...';
    items.push({
      index: idx,
      category: it.category,
      by: it.by,
      weight: w,
      turning_point: it.turning_point === true,
      summary,
      event,
      quote: String(it.quote),
      role: it.role || undefined,
    });
  }

  // Round classification: only person messages can be rounds.
  const rounds = [];
  const roundProblems = [];
  for (const raw of output?.rounds || []) {
    const event = Number(String(raw.event ?? '').replace(/^E/i, ''));
    const ev = byN.get(event);
    if (!ev || ev.who !== 'person' || NOT_MESSAGE.has(ev.kind)) {
      roundProblems.push({ round: raw, reason: `E${raw.event} is not a person message` });
      continue;
    }
    rounds.push({ event, type: raw.type, round: raw.round === true, key: raw.key === true });
  }
  return { items, rejected, rounds, roundProblems };
}

// A round counts only if the artifact changed after the message and before the person's next
// message in the same session (an AI edit event of the artifact in between). Messages in related
// sessions (no edits by definition) count as rounds only when the scorer also marks them key,
// i.e. they produced a listed item. Key rounds must also be rounds.
export function confirmRounds(rounds, events) {
  const byN = new Map(events.map((e) => [e.n, e]));
  let count = 0;
  let key = 0;
  const detail = [];
  for (const r of rounds) {
    if (!r.round) continue;
    const ev = byN.get(r.event);
    let changed;
    if (ev?.related) changed = !!r.key;
    else {
      const same = (e) => e.session === ev?.session;
      const next = events.find((e) => e.n > r.event && e.who === 'person' && !NOT_MESSAGE.has(e.kind) && same(e))?.n ?? Infinity;
      changed = events.some((e) => e.n > r.event && e.n < next && same(e) && e.kind === 'ai_edit' && !/\(failed\)$/.test(e.text));
    }
    detail.push({ event: r.event, type: r.type, key: r.key, confirmed: changed, related: !!ev?.related });
    if (changed) {
      count++;
      if (r.key) key++;
    }
  }
  return { rounds: count, key_rounds: key, detail };
}

// Key claims from the scorer: up to 5 short statements of the artifact's main claims or
// decisions. Kept on this machine; only the ones the person ticks on the sign page reach the site.
export const MAX_CLAIMS = 5;
export const MAX_CLAIM_CHARS = 120;
export function cleanKeyClaims(raw) {
  return keyClaimsWithMap(raw).claims;
}

// The cleaned claims plus, for each position in the scorer's list, the position in the cleaned
// list (-1 for a claim that was dropped), so understanding evidence still points at the right one.
export function keyClaimsWithMap(raw) {
  const claims = [];
  const map = [];
  for (const c of Array.isArray(raw) ? raw : []) {
    const t = typeof c === 'string' ? c : typeof c?.text === 'string' ? c.text : '';
    let s = t.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (s.length > MAX_CLAIM_CHARS) s = s.slice(0, MAX_CLAIM_CHARS - 1).replace(/\s+\S*$/, '') + '…';
    if (!s) {
      map.push(-1);
      continue;
    }
    const at = claims.indexOf(s);
    if (at >= 0) map.push(at);
    else if (claims.length < MAX_CLAIMS) {
      claims.push(s);
      map.push(claims.length - 1);
    } else map.push(-1);
  }
  return { claims, map };
}

// ---- Summary at stamp time (CONTRACT.md "Understanding", "Summary at stamp time") ----
// The person may write, in their own words, what the work says. A fixed judge names the key
// claims the summary states correctly; this checks each one. An accepted claim is raised to level
// 2 (Engaged) and never higher: the summary is written afterward with the work at hand, so it is
// weaker than evidence from the working sessions.
export const SUMMARY_LEVEL = 2;
export const SUMMARY_MIN_QUOTE = 12;

// claims: the cleaned key claims. artifactText: the final artifact. Returns {matched, rejected}:
// matched is a sorted list of claim indexes.
export function verifySummary(judge, summaryText, claims, events, artifactText) {
  const sum = canon(summaryText);
  const art = canon(artifactText);
  const matched = new Set();
  const rejected = [];
  for (const [idx, raw] of (Array.isArray(judge?.matches) ? judge.matches : []).entries()) {
    const why = [];
    const claim = Number.isInteger(raw?.claim) && raw.claim >= 0 && raw.claim < claims.length ? raw.claim : -1;
    if (claim < 0) why.push(`claim ${raw?.claim} is not one of the key claims`);
    const q = canon(raw?.quote);
    if (q.length < SUMMARY_MIN_QUOTE) why.push('quote too short to state a claim');
    else if (!sum.includes(q)) why.push('quote not found verbatim in the summary');
    else if (q.length >= 30) {
      if (art.includes(q)) why.push("quote is copied from the artifact; not the person's own words");
      else if (claim >= 0 && canon(claims[claim]).includes(q)) why.push("quote is copied from the key claim; not the person's own words");
      else {
        const ai = (events || []).find((e) => speakerOf(e) === 'ai' && canon(e.text).includes(q));
        if (ai) why.push(`quote repeats the AI's words from E${ai.n}; not the person's own`);
      }
    }
    if (why.length) rejected.push({ index: idx, entry: raw, reasons: why });
    else matched.add(claim);
  }
  return { matched: [...matched].sort((a, b) => a - b), rejected };
}

// ---- Understanding (CONTRACT.md "Understanding") ----
// Evidence that the person grasps a key claim. The level comes from the kind, never from the
// scorer: 1 asked; 2 engaged (followed up, resolved a wrong reading, supplied the claim, or
// decided it by picking an option in a form); 3 demonstrated after the AI stated it (restated,
// caught an error, corrected the AI, shaped it by changing its substance, or edited it by hand).
// A claim the person supplied (origin) and then engaged with again in a later message is also
// level 3: they had the idea and came back to what the AI made of it.
export const UNDERSTANDING_KINDS = { asked: 1, followed_up: 2, resolved: 2, origin: 2, decided: 2, restated: 3, caught: 3, corrected: 3, shaped: 3, edited: 3 };
export const LEVEL_NAMES = ['Not shown', 'Asked', 'Engaged', 'Demonstrated'];
export const MAX_CLAIMS_PER_MESSAGE = 2;
// Kinds that must come after the AI stated the claim. `edited` is not listed: a hand edit of the
// artifact acts on text that already exists.
const AFTER_AI = new Set(['restated', 'caught', 'corrected', 'shaped']);
export const MIN_AI_QUOTE = 12;

// verified: the result of verifyOutput. Returns {levels, evidence, rejected, raised}: levels has
// one entry per cleaned key claim (the highest accepted level, 0 if none); raised lists the claims
// that reached level 3 as origin plus later engagement.
export function verifyUnderstanding(output, events, verified) {
  const { claims, map } = keyClaimsWithMap(output?.key_claims);
  const byN = new Map(events.map((e) => [e.n, e]));
  const itemByIndex = new Map((verified?.items || []).map((i) => [i.index, i]));
  const edits = events.filter((e) => e.kind === 'ai_edit' && !/\(failed\)$/.test(e.text));
  const firstEdit = edits.length ? Math.min(...edits.map((e) => e.n)) : null;
  const perEvent = new Map(); // event -> set of claims it already supports
  const levels = claims.map(() => 0);
  const evidence = [];
  const rejected = [];
  for (const [idx, raw] of (Array.isArray(output?.understanding) ? output.understanding : []).entries()) {
    const why = [];
    const level = Object.hasOwn(UNDERSTANDING_KINDS, raw?.kind) ? UNDERSTANDING_KINDS[raw.kind] : 0;
    if (!level) why.push(`unknown kind "${raw?.kind}"`);
    const claim = Number.isInteger(raw?.claim) ? map[raw.claim] ?? -1 : -1;
    if (claim < 0) why.push(`claim ${raw?.claim} is not one of the key claims`);
    let event = null;
    let quote = '';
    let ev = null;
    if (raw?.kind === 'origin') {
      const it = itemByIndex.get(raw.origin_item);
      if (!it) why.push(`origin_item ${raw.origin_item} is not an accepted item`);
      else if (it.by !== 'person') why.push(`origin_item ${raw.origin_item} is credited to the AI`);
      else {
        event = it.event;
        quote = it.quote;
      }
    } else if (level) {
      event = Number(String(raw.event ?? '').replace(/^E/i, ''));
      ev = byN.get(event);
      const q = canon(raw.quote);
      if (!ev) why.push(`event E${raw.event} does not exist`);
      else if (ev.who !== 'person') why.push(`E${event} is not a person message`);
      else if (raw.kind === 'decided' && ev.kind !== 'person_form') why.push(`E${event} is not a form answer; "decided" is for an option picked in a form`);
      else if (raw.kind === 'edited' && ev.kind !== 'person_edit') why.push(`E${event} is not a hand edit; "edited" is for a change the person made to the artifact by hand`);
      else if (raw.kind !== 'edited' && ev.kind === 'person_edit') why.push(`E${event} is a hand edit; use "edited"`);
      if (!q) why.push('no quote');
      if (!why.length) {
        if (!quotable(ev).includes(q)) why.push(ev.kind === 'person_edit' ? `quote not found verbatim in the lines the person wrote in E${event}` : `quote not found verbatim in E${event}`);
        else if (raw.kind === 'edited') {
          // The quote has to include something the edit changed, not only text that was there before.
          if (canon(ev.removed).includes(q)) why.push(`quote was already in the text before the hand edit E${event}`);
        } else if (raw.kind !== 'decided' && q.length >= 30) {
          // (A picked option is the AI's wording by nature; "decided" credits the choice, not the words.)
          const earlier = events.find((e) => e.n < event && speakerOf(e) === 'ai' && canon(e.text).includes(q));
          if (earlier) why.push(`quote repeats the AI's words from E${earlier.n}; not the person's own`);
        }
        if (!why.length && AFTER_AI.has(raw.kind)) {
          // After the AI stated the claim: either the scorer names the AI event that stated it (in
          // chat, a design or the artifact) with a quote that checks out, or the message comes
          // after the AI first wrote the artifact.
          if (raw.ai_event !== undefined && raw.ai_event !== null) {
            const an = Number(String(raw.ai_event).replace(/^E/i, ''));
            const aev = byN.get(an);
            const aq = canon(raw.ai_quote);
            if (!aev || speakerOf(aev) !== 'ai') why.push(`ai_event E${raw.ai_event} is not an AI event`);
            else if (an >= event) why.push(`ai_event E${an} does not come before E${event}`);
            else if (aq.length < MIN_AI_QUOTE || !canon(aev.text).includes(aq)) why.push(`ai_quote not found verbatim in E${an}`);
          } else if (firstEdit !== null && event < firstEdit) why.push(`E${event} comes before the AI first wrote the artifact (E${firstEdit}), and no ai_event shows where the AI stated the claim`);
        }
      }
      quote = String(raw.quote ?? '');
    }
    // One chat message cannot cover the whole work. A form or a hand edit holds many separate
    // answers or changes, each quoted on its own, so the limit does not apply to them.
    if (!why.length && raw.kind !== 'origin' && (ev?.kind === 'person' || ev?.kind === 'person_review' || ev?.kind === 'person_comment')) {
      const seen = perEvent.get(event) || new Set();
      if (!seen.has(claim) && seen.size >= MAX_CLAIMS_PER_MESSAGE) why.push(`E${event} already supports ${MAX_CLAIMS_PER_MESSAGE} claims; one message cannot cover more`);
      else perEvent.set(event, seen.add(claim));
    }
    if (why.length) {
      rejected.push({ index: idx, entry: raw, reasons: why });
      continue;
    }
    evidence.push({ claim, kind: raw.kind, level, event, quote });
    if (level > levels[claim]) levels[claim] = level;
  }
  // Origin plus later engagement: the person supplied the claim and a later, different message of
  // theirs deals with it again (a question, a follow-up, a pick, a change).
  const raised = [];
  for (const c of claims.keys()) {
    if (levels[c] >= 3) continue;
    const origins = evidence.filter((e) => e.claim === c && e.kind === 'origin');
    if (!origins.length) continue;
    const first = Math.min(...origins.map((e) => e.event));
    if (evidence.some((e) => e.claim === c && e.kind !== 'origin' && e.event > first)) {
      levels[c] = 3;
      raised.push(c);
    }
  }
  return { levels, evidence, rejected, raised };
}

// The JSON object in a scorer's or summary judge's reply. Those agents only read (December 7,
// 2026), and the agent that launched them saves the reply unchanged, so a reply wrapped in a code
// fence is still read. Throws when the reply holds no JSON object.
export function parseAgentJson(text) {
  let t = String(text ?? '').replace(/^\uFEFF/, '').trim();
  const fence = /^```[A-Za-z]*\s*\n([\s\S]*?)\n```$/.exec(t);
  if (fence) t = fence[1].trim();
  const v = JSON.parse(t);
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not a JSON object');
  return v;
}
