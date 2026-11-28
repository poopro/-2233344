/**
 * Pure, runtime-free logic for stream cards: the per-session fold over
 * committed Session events, and rendering a card as a Markdown note.
 *
 * Nothing here touches Cordis, the filesystem, or a live Session, so it can be
 * unit-tested in isolation and reused by adapters for other harnesses.
 *
 * @module dsh-stream-cards/cards
 */
/** Plugin record that switches stream mode for the rest of a Session. */
export const MODE_RECORD = 'plugin:dsh-stream-cards/mode';
/** Plugin record noting that a card was saved to the vault. */
export const KEEP_RECORD = 'plugin:dsh-stream-cards/kept';
/** `MessageSource.kind` of the model-only boundary that hides earlier cards. */
export const BOUNDARY_SOURCE = 'stream-cards';
/** State for an empty log. */
export function initState() {
    return { on: null, cards: [], boundarySeq: null, kept: [], openTurn: null };
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/**
 * Flatten message content blocks to readable text. Text blocks are kept as
 * written; images and files become short placeholders so a saved note still
 * shows that something was attached. Thinking and tool blocks are skipped.
 * @param content - a message's `content` array, as logged.
 * @returns the joined readable text.
 */
export function contentText(content) {
    if (!Array.isArray(content))
        return '';
    const parts = [];
    for (const block of content) {
        if (!isRecord(block))
            continue;
        if (block['type'] === 'text' && typeof block['text'] === 'string')
            parts.push(block['text']);
        else if (block['type'] === 'image')
            parts.push('[image]');
        else if (block['type'] === 'file') {
            const label = typeof block['name'] === 'string' ? block['name'] : 'file';
            parts.push(`[file: ${label}]`);
        }
    }
    return parts.join('\n');
}
function sourceKind(message) {
    if (!isRecord(message))
        return undefined;
    const source = message['source'];
    return isRecord(source) && typeof source['kind'] === 'string' ? source['kind'] : undefined;
}
function joinText(left, right) {
    if (left === '')
        return right;
    if (right === '')
        return left;
    return `${left}\n\n${right}`;
}
function withLastCard(state, update) {
    const last = state.cards.at(-1);
    if (last === undefined)
        return state;
    const next = update(last);
    if (next === last)
        return state;
    return { ...state, cards: [...state.cards.slice(0, -1), next] };
}
/**
 * Fold one committed event into the stream state. Events that do not concern
 * stream cards return the same state reference, as the projection seam requires.
 * @param state - state before the event.
 * @param event - one committed Session event (live or restored).
 * @param maxCards - how many recent cards to retain.
 * @returns the state after the event.
 */
export function applyEvent(state, event, maxCards) {
    switch (event.type) {
        case 'turn/start': {
            const turn = isRecord(event.data) && typeof event.data['turn'] === 'number' ? event.data['turn'] : null;
            return { ...state, openTurn: turn };
        }
        case 'turn/end':
            return state.openTurn === null ? state : { ...state, openTurn: null };
        case 'user/message': {
            const kind = sourceKind(event.data);
            if (kind === BOUNDARY_SOURCE)
                return { ...state, boundarySeq: event.seq };
            if (kind !== 'user')
                return state;
            const text = contentText(isRecord(event.data) ? event.data['content'] : undefined);
            const turn = state.openTurn ?? -1;
            const last = state.cards.at(-1);
            // Steering typed into the same turn extends that turn's prompt.
            if (last !== undefined && last.turn === turn && turn !== -1) {
                return withLastCard(state, card => ({ ...card, prompt: joinText(card.prompt, text) }));
            }
            const card = { seq: event.seq, turn, time: event.time, prompt: text, reply: '' };
            const cards = [...state.cards, card];
            return { ...state, cards: cards.length > maxCards ? cards.slice(cards.length - maxCards) : cards };
        }
        case 'assistant/message': {
            const message = isRecord(event.data) ? event.data['message'] : undefined;
            const text = contentText(isRecord(message) ? message['content'] : undefined);
            if (text === '')
                return state;
            return withLastCard(state, card => ({ ...card, reply: joinText(card.reply, text) }));
        }
        case MODE_RECORD: {
            if (event.ignorable !== true || !isRecord(event.data) || typeof event.data['on'] !== 'boolean')
                return state;
            return { ...state, on: event.data['on'] };
        }
        case KEEP_RECORD: {
            if (event.ignorable !== true || !isRecord(event.data) || typeof event.data['cardSeq'] !== 'number')
                return state;
            const seq = event.data['cardSeq'];
            return state.kept.includes(seq) ? state : { ...state, kept: [...state.kept, seq] };
        }
        default:
            return state;
    }
}
/**
 * Pick one card by its 1-based position counted from the newest card
 * (`1` = latest). Cards with an empty reply are skipped by the default pick,
 * because the latest card may still be streaming.
 * @param cards - retained cards, oldest first.
 * @param position - 1-based position from the newest, or `undefined` for the latest answered card.
 * @returns the chosen card, or `undefined` when there is none.
 */
export function pickCard(cards, position) {
    if (position === undefined)
        return cards.findLast(card => card.reply !== '');
    if (!Number.isInteger(position) || position < 1)
        return undefined;
    return cards.at(-position);
}
const UNSAFE_FILENAME = /[<>:"/\\|?*\u0000-\u001f]/g;
/**
 * Build a short, filesystem-safe slug from a prompt. CJK text is kept; only
 * characters that are invalid on Windows or POSIX are removed.
 * @param prompt - card prompt.
 * @param maxLength - maximum slug length in characters.
 * @returns a non-empty slug.
 */
export function slugOf(prompt, maxLength = 40) {
    const firstLine = prompt.split('\n').find(line => line.trim() !== '') ?? '';
    const cleaned = firstLine
        .replace(UNSAFE_FILENAME, ' ')
        .replace(/\s+/g, '-')
        .replace(/^[-.]+|[-.]+$/g, '');
    const slug = Array.from(cleaned).slice(0, maxLength).join('').replace(/[-.]+$/g, '');
    return slug === '' ? 'card' : slug;
}
function pad(value) {
    return String(value).padStart(2, '0');
}
/** Local `YYYY-MM-DD` and `HHmm` parts of a timestamp. */
export function localStamp(time) {
    const d = new Date(time);
    const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const clock = `${pad(d.getHours())}${pad(d.getMinutes())}`;
    const offset = -d.getTimezoneOffset();
    const sign = offset >= 0 ? '+' : '-';
    const iso = `${date}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
    return { date, clock, iso };
}
/**
 * The file name a kept card is saved under, without directory.
 * @param card - the card being saved.
 * @returns e.g. `2026-11-28_1705_why-is-my-disk-smaller.md`.
 */
export function cardFileName(card) {
    const { date, clock } = localStamp(card.time);
    return `${date}_${clock}_${slugOf(card.prompt)}.md`;
}
/**
 * Render one card as a standalone Markdown note with YAML front matter.
 * @param card - the card to render.
 * @param sessionId - the Session it came from, for traceability.
 * @returns Markdown text ending with a newline.
 */
export function renderCardMarkdown(card, sessionId) {
    const { iso } = localStamp(card.time);
    const title = (card.prompt.split('\n').find(line => line.trim() !== '') ?? 'Card').trim().slice(0, 80);
    const yamlString = (value) => JSON.stringify(value);
    return [
        '---',
        'source: dsh-stream-cards',
        `session: ${yamlString(sessionId)}`,
        `time: ${yamlString(iso)}`,
        '---',
        '',
        `# ${title}`,
        '',
        '## Q',
        '',
        card.prompt.trim(),
        '',
        '## A',
        '',
        card.reply.trim() === '' ? '_(no reply yet)_' : card.reply.trim(),
        '',
    ].join('\n');
}
/**
 * One line per card for the `/cards` listing, newest first.
 * @param cards - retained cards, oldest first.
 * @param kept - seqs of cards already saved.
 * @param limit - how many to list.
 * @returns the listing text.
 */
export function listCards(cards, kept, limit) {
    if (cards.length === 0)
        return 'No cards yet.';
    const lines = [];
    const newestFirst = cards.slice(-limit).reverse();
    newestFirst.forEach((card, index) => {
        const { date, clock } = localStamp(card.time);
        const firstLine = (card.prompt.split('\n').find(line => line.trim() !== '') ?? '').trim();
        const preview = Array.from(firstLine).length > 50 ? `${Array.from(firstLine).slice(0, 49).join('')}…` : firstLine;
        const mark = kept.includes(card.seq) ? ' ★' : '';
        lines.push(`${index + 1}. [${date} ${clock.slice(0, 2)}:${clock.slice(2)}] ${preview || '(attachment)'}${mark}`);
    });
    return lines.join('\n');
}
