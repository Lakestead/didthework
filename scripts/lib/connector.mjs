// Artifacts that live in an outside app and were written through connector (MCP) tools: Google
// Docs, Sheets and Slides, Microsoft 365 files, Slack messages. One general mechanism:
//
//   - an artifact reference: its type and id (parsed from a URL or given with --type);
//   - the tool calls that write or read it, found by one rule for every MCP server, so no
//     per-vendor tool list is kept: a call whose input names the id is a write unless the tool's
//     name says it reads (get, read, list, search, inspect, export, download, copy, ...), or it
//     only changes metadata (name, trash, folder, sharing, comments). A call whose input does not
//     name the id but whose result does, and whose name does not say it reads, created it (create,
//     import, copy); a copy's source is followed back (the copy chain);
//   - the text of the artifact now, exported by the agent with the connector and passed to the
//     CLI as a file (the CLI has no access to outside apps).

const ID_KEYS = /^(document_?id|doc_?id|file_?id|spreadsheet_?id|presentation_?id|item_?id|drive_?item_?id|id|url|link|file_?url|document_?url)$/i;
const META_KEYS = new Set(['name', 'title', 'new_name', 'new_title', 'trashed', 'starred', 'parents', 'add_parents', 'remove_parents', 'folder_id', 'parent_folder_id', 'description', 'user_google_email', 'supports_all_drives', 'drive_id']);
// Tool names come in snake_case (get_doc), kebab-case (get-drive-item, Softeria's Microsoft 365
// server) and camelCase (getDriveItem). They are read in one form, snake_case in lower case
// (December 17, 2026), so the rules below match all three.
const READ_VERB = /^(get|read|list|search|find|inspect|debug|export|download|fetch|view|query|check|describe|show|preview|copy|duplicate|open|lookup|retrieve|watch|subscribe)(_|$)/;
const WRITE_FIRST = /^(find_and_replace|find_replace|findreplace)/;
const META_NAME = /(permission|access|sharing|share|comment|label|star|public|move|rename|trash)/;
const COPY_VERB = /^(copy|duplicate)(_|$)/;
export function snakeName(short) {
  return String(short || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[-\s.]+/g, '_')
    .toLowerCase();
}
// Some servers put the product or vendor first (GOOGLEDOCS_GET_DOCUMENT_PLAINTEXT from Composio,
// docs.getText from Google's Gemini CLI extension, gdrive_read_file, gsheets_read). The verb that
// follows is what says whether the call reads, so a leading product word is dropped when a verb
// comes after it (December 17, 2026).
const PRODUCT_WORD = /^(google_?docs|google_?sheets|google_?slides|google_?drive|googledocs|googlesheets|googleslides|googledrive|gdocs?|gsheets?|gslides?|gdrive|docs|sheets|slides|drive)_/;
const ANY_VERB = /^(get|read|list|search|find|inspect|debug|export|download|fetch|view|query|check|describe|show|preview|copy|duplicate|open|lookup|retrieve|watch|subscribe|create|update|modify|insert|append|write|replace|delete|batch|set|add|remove|move|rename|trash|share|import|upload|clear|format|manage)(_|$)/;
export function verbName(short) {
  const s = snakeName(short);
  const rest = s.replace(PRODUCT_WORD, '');
  return rest !== s && ANY_VERB.test(rest) ? rest : s;
}
// Tools whose result is the artifact's text (used to see hand edits between two reads): a name
// that says text (markdown, content, text, body, plaintext), or a plain read of the document, its
// values or its slides, as Google's own servers name them (read_doc, get_values,
// read_presentation) and as Sheets and Slides tools do (read_sheet_values, get_presentation),
// added December 17, 2026.
// A read that returns cell values (a name with range, values or cells: get-excel-range,
// get-excel-used-range from Softeria's Microsoft 365 server) is a text read too (plugin 0.26.0),
// so a hand edit in Excel between two reads is seen.
const TEXT_READ = /(markdown|content|text|body|plaintext|range|values|cells)/;
const READS_WHOLE = /^(get|read|fetch|export|view|open|retrieve)_(.*_)?(doc|docs|document|values|sheet_values|sheet_data|presentation|slides?|file|page)(_|$)/;
const NOT_TEXT_READ = /(pdf|structure|named|debug|permission|comment|metadata|download|url|link|thumbnail|image|info|propert|revision|formula|style|format)/;

export const TYPES = {
  gdoc: { label: 'Google Doc', workKind: 'doc', measured: false, idRe: /^[A-Za-z0-9_-]{25,}$/ },
  gsheet: { label: 'Google Sheet', workKind: 'spreadsheet', measured: false, idRe: /^[A-Za-z0-9_-]{25,}$/ },
  gslides: { label: 'Google Slides', workKind: 'slides', measured: false, idRe: /^[A-Za-z0-9_-]{25,}$/ },
  gdrive: { label: 'Google Drive file', workKind: 'doc', measured: false, idRe: /^[A-Za-z0-9_-]{25,}$/ },
  m365: { label: 'Microsoft 365 file', workKind: 'doc', measured: false, idRe: /^[A-Za-z0-9!_.{}-]{12,}$/ },
  slack: { label: 'Slack message', workKind: 'message', measured: true, idRe: /^[A-Z0-9]{6,}:\d{10}\.\d{6}$/ },
};

function shortName(name) {
  const s = String(name || '');
  const k = s.lastIndexOf('__');
  return k >= 0 ? s.slice(k + 2) : s;
}

export const isMcpTool = (name) => /^mcp__/.test(String(name || ''));

// Parse a URL or id into {type, id, key, needles}. `type` may be given (--type) for a bare id.
export function parseRef(spec, type = null) {
  const s = String(spec || '').trim();
  let m;
  const g = (t, id) => ({ type: t, id });
  let r = null;
  if ((m = s.match(/docs\.google\.com\/document\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{20,})/))) r = g('gdoc', m[1]);
  else if ((m = s.match(/docs\.google\.com\/spreadsheets\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{20,})/))) r = g('gsheet', m[1]);
  else if ((m = s.match(/docs\.google\.com\/presentation\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{20,})/))) r = g('gslides', m[1]);
  else if ((m = s.match(/drive\.google\.com\/(?:file\/d\/|open\?id=)([A-Za-z0-9_-]{20,})/))) r = g(type || 'gdrive', m[1]);
  else if ((m = s.match(/[a-z0-9-]+\.slack\.com\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/))) r = g('slack', `${m[1]}:${m[2]}.${m[3]}`);
  else if (/sharepoint\.com|onedrive\.live\.com|1drv\.ms|office\.com/i.test(s)) {
    // The item is named by the sourcedoc GUID, a resid, or the URL itself.
    const sd = s.match(/sourcedoc=(?:%7B|\{)([0-9A-Fa-f-]{36})(?:%7D|\})/) || s.match(/[?&]resid=([^&]+)/) || s.match(/[?&]id=([^&]+)/);
    r = g('m365', sd ? decodeURIComponent(sd[1]) : s);
  } else if (type) r = g(type, s);
  if (!r) return null;
  if (!TYPES[r.type]) throw new Error(`unknown type "${r.type}"; use one of: ${Object.keys(TYPES).join(', ')}`);
  if (r.type === 'slack' && !TYPES.slack.idRe.test(r.id)) throw new Error('a Slack message is named by its permalink, or with --type slack as <channel id>:<ts>, for example C0123ABCD:1732555555.000100');
  return withNeedles(r);
}

function withNeedles(r) {
  const out = { ...r, key: `${r.type}:${r.id}` };
  if (r.type === 'slack') {
    const [channel, ts] = r.id.split(':');
    out.channel = channel;
    out.ts = ts;
    out.needles = [ts];
  } else out.needles = [r.id];
  return out;
}

// Another reference of the same type (a copy's source).
export function sameTypeRef(ref, id) {
  return withNeedles({ type: ref.type, id });
}

function deepStrings(v, out = [], key = '') {
  if (typeof v === 'string') out.push({ key, s: v });
  else if (Array.isArray(v)) for (const x of v) deepStrings(x, out, key);
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) deepStrings(x, out, k);
  return out;
}

// The text a tool result carries: some MCP servers wrap it as {"result": "..."}.
export function unwrapResult(text) {
  const t = String(text ?? '');
  if (t.startsWith('{')) {
    try {
      const j = JSON.parse(t);
      if (j && typeof j.result === 'string') return j.result;
      // Others return the document's text in a named field (December 17, 2026).
      for (const k of ['content', 'text', 'markdown', 'body', 'plainText', 'plaintext']) if (j && typeof j[k] === 'string') return j[k];
    } catch {
      // not JSON
    }
  }
  return t;
}

export function resultFailed(res) {
  if (!res) return false;
  if (res.isError || /^<tool_use_error>/.test(res.text || '')) return true;
  return /^(Error\b|Error calling tool|API error|HttpError)/i.test(unwrapResult(res.text).trim());
}

const SLACK_TS_KEYS = /^(ts|message_ts|timestamp|message_id)$/i;
const channelOf = (input) => input?.channel_id ?? input?.channel ?? input?.channelId ?? input?.conversation_id ?? null;

// The role a tool call plays for `ref`: 'write' | 'create' | 'meta' | 'read' | null, and for a
// copy that created `ref`, the source id (`parent`).
export function classify(use, resultText, ref) {
  if (use?.kind !== 'tool_use' || !isMcpTool(use.name)) return { role: null };
  const short = verbName(shortName(use.name));
  const reads = READ_VERB.test(short) && !WRITE_FIRST.test(short);
  const input = use.input || {};
  if (ref.type === 'slack') {
    if (channelOf(input) !== ref.channel) return { role: null };
    const named = deepStrings(input).some(({ key, s }) => SLACK_TS_KEYS.test(key) && s === ref.ts);
    if (named) return { role: reads ? 'read' : 'write' };
    if (reads || input.thread_ts === ref.ts) return { role: reads ? 'read' : null };
    return String(resultText ?? '').includes(ref.ts) ? { role: 'create' } : { role: null };
  }
  const strs = deepStrings(input);
  const named = strs.some(({ s }) => s === ref.id || (s.length > ref.id.length && s.includes(ref.id)));
  if (named) {
    if (reads) return { role: 'read' };
    if (META_NAME.test(short)) return { role: 'meta' };
    const other = Object.keys(input).filter((k) => !META_KEYS.has(k) && !ID_KEYS.test(k) && !ID_KEYS.test(snakeName(k)));
    if (!other.length) return { role: 'meta' };
    return { role: 'write' };
  }
  if (resultText && String(resultText).includes(ref.id)) {
    const copies = COPY_VERB.test(short);
    if (reads && !copies) return { role: null };
    let parent = null;
    if (copies) {
      const idRe = TYPES[ref.type].idRe;
      for (const { key, s } of strs) {
        const pm = parseRef(s, ref.type);
        const pid = pm?.id ?? (idRe.test(s) ? s : null);
        if (pid && pid !== ref.id && (ID_KEYS.test(key) || /source|from|origin/i.test(key))) {
          parent = pid;
          break;
        }
      }
    }
    return { role: 'create', parent };
  }
  return { role: null };
}

// Is this read's result the artifact's text (so two of them can be compared)?
export function isTextRead(use) {
  const full = snakeName(shortName(use?.name));
  const short = verbName(shortName(use?.name));
  // gsheets_read: the product word names what is read.
  const bare = short !== full && /^(get|read|fetch|export|view|open|retrieve)$/.test(short);
  return (TEXT_READ.test(short) || READS_WHOLE.test(short) || bare) && !NOT_TEXT_READ.test(short);
}

// The version of a Slack message a call sent (its full text).
export function sentText(use) {
  const i = use?.input || {};
  for (const k of ['text', 'markdown_text', 'message', 'content', 'body']) if (typeof i[k] === 'string') return i[k];
  return null;
}

// A compact note for a connector call that changed the artifact: the tool and what it was asked
// to do (its input, minus ids), never its output.
export function connectorNote(use, role, { source = false } = {}) {
  const m = String(use.name || '').match(/^mcp__(.+?)__(.+)$/);
  const tool = m ? `${m[2]} (${m[1]})` : use.name;
  const strip = (v) => {
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => !ID_KEYS.test(k) && !ID_KEYS.test(snakeName(k)) && k !== 'user_google_email').map(([k, x]) => [k, strip(x)]));
    return v;
  };
  let detail = JSON.stringify(strip(use.input || {}));
  if (detail.length > 1200) detail = detail.slice(0, 1200) + '…';
  const what = role === 'create' ? 'created' : 'changed';
  return `${tool} ${what} the ${source ? 'doc this artifact was later copied from [ARTIFACT SOURCE]' : 'artifact [ARTIFACT]'}: ${detail}`;
}
