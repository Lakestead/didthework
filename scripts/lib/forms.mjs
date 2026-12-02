// Forms the AI puts in front of the person (Claude Code's AskUserQuestion, Nimbalyst's
// AskUserQuestion and PromptForUserInput) and the person's answers. The answers arrive as a tool
// result, not as a chat message, but they are the person's input: a decision made in a form is as
// much theirs as one typed in chat. The form becomes an AI event (the AI wrote the questions and
// the options) and the answers become a person event, with picked options kept apart from typed
// text: a pick is the person's choice of the AI's words, typed text is the person's own words.
//
// Shapes observed on disk:
//   AskUserQuestion input:  {questions: [{question, header, options: [{label, description}], multiSelect}]}
//     result (Claude Code): toolUseResult {questions, answers: {<question>: "<label or typed text>"}, annotations?}
//     result (Nimbalyst):   text '{"answers": {<question>: "<label>"}, "respondedBy", "respondedAt"}'
//   PromptForUserInput input: {title, intro, fields: [{type, id, label, description, options | items, initialText}]}
//     result: text '{"answers": {<id>: {type, selectedId, otherText? | selectedIds | text, edited | value}}}'
//   A form the person closed: text '{"cancelled": true, ...}' (an error result).

export const isFormTool = (name) => /(^|__)(AskUserQuestion|PromptForUserInput)$/.test(name || '');

const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const OTHER = '__other__';

function fieldChoices(f) {
  const list = Array.isArray(f.options) ? f.options : Array.isArray(f.items) ? f.items : [];
  return list.map((o) => ({ id: o.id ?? o.label ?? o.title, label: one(o.label ?? o.title ?? o.id), description: one(o.description ?? o.subtitle) }));
}

// The form as the AI wrote it.
export function renderForm(use) {
  const i = use.input || {};
  const out = [`[The AI put a form in front of the person${i.title ? `: "${one(i.title)}"` : ''}. The questions and options below are the AI's words.]`];
  if (i.intro) out.push(one(i.intro));
  const fields = Array.isArray(i.fields)
    ? i.fields
    : (Array.isArray(i.questions) ? i.questions : []).map((q) => ({ type: q.multiSelect ? 'multiSelect' : 'singleSelect', label: q.question, options: q.options, allowOther: true }));
  for (const f of fields) {
    out.push(`Q: ${one(f.label)}${f.description ? ` (${one(f.description)})` : ''}`);
    for (const c of fieldChoices(f)) out.push(`  - ${c.label}${c.description ? `: ${c.description}` : ''}`);
    if (f.type === 'editText' && one(f.initialText)) out.push(`  Draft for the person to edit: ${String(f.initialText).trim()}`);
    if (f.type === 'confirm') out.push('  - Yes\n  - No');
  }
  return out.join('\n');
}

function parseResult(res) {
  let j = null;
  try {
    j = JSON.parse(res.text);
  } catch {
    // Claude Code's own AskUserQuestion answers in prose; the structured copy is toolUseResult.
  }
  if ((!j || typeof j !== 'object') && res.result && !Array.isArray(res.result) && typeof res.result === 'object') j = res.result;
  return j && typeof j === 'object' ? j : null;
}

// The person's answers. Returns null when the form was closed or nothing was answered, else
// {text, typed}: `text` is the event text, `typed` only the words the person typed themselves
// (used for pasted-text credit, so a picked option never counts as text the person wrote).
export function renderAnswers(use, res, formEvent) {
  const j = parseResult(res);
  if (!j || j.cancelled || res.isError || !j.answers || typeof j.answers !== 'object') return null;
  const i = use.input || {};
  const lines = [];
  const typed = [];
  const say = (q, kind, v) => lines.push(`Q: ${one(q)}`, `${kind}: ${String(v).trim()}`);
  if (Array.isArray(i.fields)) {
    for (const f of i.fields) {
      const a = j.answers[f.id];
      if (!a || typeof a !== 'object') continue;
      const choices = fieldChoices(f);
      const labelOf = (id) => choices.find((c) => c.id === id)?.label || one(id);
      if (a.type === 'singleSelect') {
        if (a.selectedId === OTHER || (a.selectedId == null && one(a.otherText))) {
          if (!one(a.otherText)) continue;
          say(f.label, 'Typed', a.otherText);
          typed.push(String(a.otherText).trim());
        } else if (a.selectedId != null) say(f.label, 'Picked', labelOf(a.selectedId));
      } else if (a.type === 'multiSelect') {
        const ids = Array.isArray(a.selectedIds) ? a.selectedIds : [];
        lines.push(`Q: ${one(f.label)}`);
        if (!ids.length) lines.push('Picked: none of the options');
        for (const id of ids) lines.push(`Picked: ${labelOf(id)}`);
      } else if (a.type === 'editText') {
        if (!a.edited || !one(a.text)) continue;
        if (one(f.initialText)) say(f.label, "Edited the AI's draft to", a.text);
        else {
          say(f.label, 'Typed', a.text);
          typed.push(String(a.text).trim());
        }
      } else if (a.type === 'confirm') {
        if (typeof a.value === 'boolean') say(f.label, 'Picked', a.value ? 'Yes' : 'No');
      } else if (a.type === 'reorder') {
        const ids = [a.order, a.orderedIds, a.items, a.ids].find(Array.isArray) || [];
        if (ids.length) say(f.label, 'Put in this order', ids.map((x) => labelOf(typeof x === 'object' ? x?.id : x)).join('; '));
      }
    }
  } else {
    for (const q of Array.isArray(i.questions) ? i.questions : []) {
      const a = j.answers[q.question];
      const labels = fieldChoices(q).map((c) => c.label);
      if (typeof a === 'string' && one(a)) {
        const parts = a.split(',').map(one).filter(Boolean);
        if (labels.includes(one(a))) say(q.question, 'Picked', one(a));
        else if (parts.length > 1 && parts.every((p) => labels.includes(p))) {
          lines.push(`Q: ${one(q.question)}`);
          for (const p of parts) lines.push(`Picked: ${p}`);
        } else {
          say(q.question, 'Typed', a);
          typed.push(a.trim());
        }
      }
      const note = j.annotations?.[q.question]?.notes;
      if (typeof note === 'string' && one(note)) {
        say(q.question, 'Typed', note);
        typed.push(note.trim());
      }
    }
  }
  if (!lines.length) return null;
  const head = `[The person answered the AI's form${i.title ? ` "${one(i.title)}"` : ''}${formEvent ? ` (E${formEvent})` : ''}. "Picked" is an option the AI wrote that the person chose; "Typed" is the person's own words.]`;
  return { text: [head, ...lines].join('\n'), typed: typed.join('\n\n') };
}
