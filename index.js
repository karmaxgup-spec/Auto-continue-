// st-yn-autocontinue
//
// You put the y/n instruction in the character card yourself. The model ends a reply with
// a final line that is only "y" (keep going) or "n" (done).
//
// - y: the reply, with its trailing y, is stored in the {{stored}} macro. Put {{stored}} in the
//   character card or post-history instructions, and the model sees its own last message on the
//   next turn. The extension then presses send with an empty box, the same as Enter, so the chat continues.
// - n: nothing is stored and the chat stops.
// - {{stored}} is cleared when the turn that used it ends. It is also cleared on stop and on errors,
//   and it lives only in memory, so a page reload starts empty.
//
// Also: the y/n is removed from the displayed reply, and from earlier replies in later prompts.
//
// Names used: extension_settings.st_yn_autocontinue, globalThis.stYnAutoContinueInterceptor
// (manifest generate_interceptor), the macro {{stored}}, the slash commands /yn-chain-reset and
// /yn-stored-clear, and DOM ids prefixed with "ynac_".

// Everything comes from SillyTavern.getContext(), so the extension does not depend on named
// exports from script.js, which differ between SillyTavern versions.
const ctx = () => SillyTavern.getContext();

const KEY = 'st_yn_autocontinue';
const DISPLAY_NAME = 'Y/N Auto-Continue';
const MACRO_NAME = 'stored';

/** Matches a standalone y or n at the end of the text, optionally wrapped in markdown or punctuation. */
const MARKER_RE = /(^|\s)[*_`"'(]*([yn])[*_`"')]*[.!]?\s*$/i;

/** Message types that may trigger an automatic continue. Swipes, quiet and impersonate never do. */
const CONTINUE_TYPES = ['normal', 'continue'];

const DEFAULTS = Object.freeze({
    enabled: true,
    auto_continue: true,
    keep_macro: true,
    strip_marker: true,
    strip_n: true,
    max_auto_continues: 5,
    delay_ms: 1200,
    show_toasts: true,
});

/** @type {typeof DEFAULTS} */
let settings;

// Runtime state. None of this is saved.
let storedText = '';        // what {{stored}} resolves to
let turnReceived = false;   // whether the current generation produced a reply
let chainCount = 0;
let pendingContinue = false;
let lastSignal = null;
let macroRegistered = false;

/**
 * Reads the y/n marker from the end of a message.
 * @param {string} text
 * @returns {{signal: 'y'|'n', before: string}|null} The marker and the text before it, or null when there is none.
 */
export function parseMarker(text) {
    const trimmed = String(text ?? '').replace(/\s+$/, '');
    const match = MARKER_RE.exec(trimmed);
    if (!match) return null;
    return {
        signal: /** @type {'y'|'n'} */ (match[2].toLowerCase()),
        before: trimmed.slice(0, match.index).replace(/\s+$/, ''),
    };
}

/**
 * Returns the text with any trailing y/n marker removed. Used for prompt history, where both letters go.
 * @param {string} text
 * @returns {string}
 */
export function stripAnyMarker(text) {
    const parsed = parseMarker(text);
    return parsed ? parsed.before : String(text ?? '');
}

/** @param {'y'|'n'} signal */
function shouldStripForDisplay(signal) {
    return signal === 'y' || (signal === 'n' && settings.strip_n);
}

function clampInt(value, min, max, fallback) {
    const n = Number.parseInt(String(value), 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

function loadSettings() {
    const store = ctx().extensionSettings;
    if (!store[KEY] || typeof store[KEY] !== 'object') {
        store[KEY] = {};
    }
    const target = store[KEY];
    for (const [key, value] of Object.entries(DEFAULTS)) {
        if (target[key] === undefined) target[key] = value;
    }
    target.max_auto_continues = clampInt(target.max_auto_continues, 1, 50, DEFAULTS.max_auto_continues);
    target.delay_ms = clampInt(target.delay_ms, 300, 10000, DEFAULTS.delay_ms);
    settings = target;
    return settings;
}

function save() {
    ctx().saveSettingsDebounced();
}

function notify(message, kind = 'info') {
    console.info(`[${DISPLAY_NAME}] ${message}`);
    if (!settings.show_toasts) return;
    try {
        const toast = globalThis.toastr;
        if (toast && typeof toast[kind] === 'function') toast[kind](message, DISPLAY_NAME);
    } catch {
        // Notifications are optional.
    }
}

/**
 * Registers {{stored}}. The value is read at the moment the macro is used, so it always reflects the current storedText.
 */
function registerStoredMacro() {
    if (macroRegistered) return;
    const c = ctx();
    if (typeof c.registerMacro !== 'function') {
        console.warn(`[${DISPLAY_NAME}] This SillyTavern version has no macro API, so {{${MACRO_NAME}}} is not available.`);
        return;
    }
    c.registerMacro(MACRO_NAME, () => storedText, 'The last reply that ended with y. Empty once that turn is over.');
    macroRegistered = true;
}

/**
 * Generation interceptor. Removes trailing y/n markers from earlier assistant messages in the prompt.
 * It works on copies, so the saved chat is not changed.
 * @param {Array<any>} coreChat
 */
function interceptor(coreChat) {
    if (!settings?.enabled || !Array.isArray(coreChat)) return;
    for (const item of coreChat) {
        if (!item || item.is_user || item.is_system || typeof item.mes !== 'string') continue;
        const stripped = stripAnyMarker(item.mes);
        if (stripped !== item.mes) item.mes = stripped;
    }
}

function onGenerationStarted() {
    turnReceived = false;
}

/** @param {number} messageId @param {string} type */
function onMessageReceived(messageId, type) {
    if (!settings.enabled) return;
    const message = ctx().chat[messageId];
    if (!message || message.is_user || message.is_system) return;

    turnReceived = true;
    const raw = String(message.mes ?? '');
    const parsed = parseMarker(raw);
    lastSignal = parsed ? parsed.signal : null;

    // {{stored}} holds this reply only if it ended with y. Any other finished reply clears it.
    storedText = parsed?.signal === 'y' && settings.keep_macro ? raw : '';

    pendingContinue = !!parsed && parsed.signal === 'y' && settings.auto_continue && CONTINUE_TYPES.includes(type);
    if (parsed?.signal === 'n') {
        chainCount = 0;
    }

    // Schedule first, so a display problem below can never block the continue.
    if (pendingContinue) {
        scheduleContinue();
    }

    if (parsed && settings.strip_marker && shouldStripForDisplay(parsed.signal)) {
        message.mes = parsed.before;
        if (message.extra && typeof message.extra.display_text === 'string') {
            const displayParsed = parseMarker(message.extra.display_text);
            if (displayParsed) message.extra.display_text = displayParsed.before;
        }
        try {
            ctx().updateMessageBlock(messageId, message);
        } catch (error) {
            console.warn(`[${DISPLAY_NAME}] Could not redraw message ${messageId}.`, error);
        }
        ctx().saveChat();
    }

    updateStatus();
}

/**
 * Clears {{stored}} when a generation ends without a reply (an error, or nothing produced).
 * A generation that did produce a reply has already set {{stored}} in onMessageReceived.
 */
function onGenerationEnded() {
    if (!turnReceived) {
        storedText = '';
    }
    updateStatus();
}

function onGenerationStopped() {
    storedText = '';
    pendingContinue = false;
    updateStatus();
}

function onUserSent() {
    chainCount = 0;
    pendingContinue = false;
    updateStatus();
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * True while SillyTavern is generating or sending. Uses the context helper when this version has it,
 * and the stop button otherwise. The stop button is shown for the whole generation.
 * @returns {boolean}
 */
function isBusy() {
    try {
        const c = ctx();
        if (typeof c.isGenerating === 'function' && c.isGenerating()) return true;
    } catch {
        // Fall through to the stop button check.
    }
    return $('#mes_stop').css('display') !== 'none';
}

/**
 * Presses send with an empty box. Uses the context send entry point when present, otherwise the Send button.
 * Both run SillyTavern's own send code, the same code Enter uses.
 */
async function pressSend() {
    const c = ctx();
    if (c.chatInput && typeof c.chatInput.send === 'function') {
        await c.chatInput.send();
        return;
    }
    $('#send_but').trigger('click');
}

/** Waits until SillyTavern is no longer generating or sending. */
async function waitForIdle(timeoutMs = 60000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        if (!isBusy()) return true;
        await sleep(250);
    }
    return false;
}

/** Waits briefly to see whether a generation has begun. */
async function waitForStart(timeoutMs = 2500) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        if (isBusy()) return true;
        await sleep(100);
    }
    return false;
}

/**
 * Presses send with an empty box and checks that a generation begins. Retries a few times in case SillyTavern was still busy.
 * @returns {Promise<boolean>}
 */
async function startGeneration() {
    for (let attempt = 1; attempt <= 3; attempt++) {
        await pressSend();
        if (await waitForStart()) return true;
        console.debug(`[${DISPLAY_NAME}] Send attempt ${attempt} did not start a generation.`);
        await waitForIdle(5000);
        await sleep(800);
    }
    return false;
}

function scheduleContinue() {
    setTimeout(async () => {
        try {
            if (!pendingContinue) return;
            pendingContinue = false;

            if (chainCount >= settings.max_auto_continues) {
                notify(`Reached ${settings.max_auto_continues} automatic continues. Send a message to resume.`, 'warning');
                updateStatus();
                return;
            }

            const idle = await waitForIdle();
            if (!idle) {
                notify('Automatic continue skipped: the reply was still running.', 'warning');
                return;
            }

            const typed = String($('#send_textarea').val() ?? '');
            if (typed.trim()) {
                notify('You started typing, so the automatic continue was skipped.', 'info');
                return;
            }

            chainCount++;
            updateStatus();
            const started = await startGeneration();
            if (started) {
                notify(`Model said y. Continuing (${chainCount}/${settings.max_auto_continues}).`, 'info');
            } else {
                chainCount--;
                updateStatus();
                notify('Automatic continue did not start. Check that a character chat is open.', 'warning');
            }
        } catch (error) {
            pendingContinue = false;
            console.error(`[${DISPLAY_NAME}] Automatic continue failed.`, error);
            notify(`Automatic continue failed: ${error?.message || error}`, 'error');
        }
    }, settings.delay_ms);
}

function resetChain() {
    chainCount = 0;
    pendingContinue = false;
    updateStatus();
}

function clearStored() {
    storedText = '';
    updateStatus();
}

function describeState() {
    const lastText = lastSignal ? lastSignal : 'none yet';
    const macroText = !settings.keep_macro
        ? 'Stored macro off.'
        : storedText ? `{{${MACRO_NAME}}} holds ${storedText.length} characters.` : `{{${MACRO_NAME}}} is empty.`;
    return `Chain: ${chainCount}/${settings.max_auto_continues}. Last marker: ${lastText}. Auto-continue ${settings.auto_continue ? 'on' : 'off'}. ${macroText}`;
}

function storedPreview() {
    if (!storedText) return '(empty)';
    return storedText.length > 160 ? `${storedText.slice(0, 160)}…` : storedText;
}

function updateStatus() {
    if (!$('#ynac_settings').length) return;
    $('#ynac_status').text(settings.enabled ? (settings.auto_continue ? 'Active' : 'Stored only') : 'Paused')
        .toggleClass('ynac-on', !!settings.enabled && !!settings.auto_continue)
        .toggleClass('ynac-off', !settings.enabled || !settings.auto_continue);
    $('#ynac_chain').text(`${chainCount} / ${settings.max_auto_continues}`);
    $('#ynac_last').text(lastSignal ? lastSignal.toUpperCase() : '—');
    $('#ynac_stored').text(storedPreview());
    $('#ynac_describe').text(describeState());
}

function refreshSettingsPanel() {
    if (!$('#ynac_settings').length) return;
    $('#ynac_enabled').prop('checked', !!settings.enabled);
    $('#ynac_auto').prop('checked', !!settings.auto_continue);
    $('#ynac_keep').prop('checked', !!settings.keep_macro);
    $('#ynac_strip').prop('checked', !!settings.strip_marker);
    $('#ynac_strip_n').prop('checked', !!settings.strip_n);
    $('#ynac_toasts').prop('checked', !!settings.show_toasts);
    $('#ynac_max').val(settings.max_auto_continues);
    $('#ynac_delay').val(settings.delay_ms);
    updateStatus();
}

function bindSettingsPanel() {
    const toggle = (id, key) => $(`#${id}`).on('change', function () {
        settings[key] = !!$(this).prop('checked');
        save();
        if (key === 'keep_macro' && !settings.keep_macro) storedText = '';
        refreshSettingsPanel();
    });
    toggle('ynac_enabled', 'enabled');
    toggle('ynac_auto', 'auto_continue');
    toggle('ynac_keep', 'keep_macro');
    toggle('ynac_strip', 'strip_marker');
    toggle('ynac_strip_n', 'strip_n');
    toggle('ynac_toasts', 'show_toasts');

    $('#ynac_max').on('change', function () {
        settings.max_auto_continues = clampInt($(this).val(), 1, 50, DEFAULTS.max_auto_continues);
        save();
        refreshSettingsPanel();
    });
    $('#ynac_delay').on('change', function () {
        settings.delay_ms = clampInt($(this).val(), 300, 10000, DEFAULTS.delay_ms);
        save();
        refreshSettingsPanel();
    });
    $('#ynac_reset').on('click', () => {
        resetChain();
        notify('Chain counter reset.', 'success');
    });
    $('#ynac_clear_stored').on('click', () => {
        clearStored();
        notify(`{{${MACRO_NAME}}} cleared.`, 'success');
    });
}

function registerCommands() {
    const { SlashCommandParser, SlashCommand } = ctx();
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'yn-chain-reset',
        callback: async () => {
            resetChain();
            return 'Y/N Auto-Continue: chain counter reset.';
        },
        helpString: 'Resets the Y/N Auto-Continue counter so the next "y" can continue again.',
        returns: 'a confirmation string',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'yn-stored-clear',
        callback: async () => {
            clearStored();
            return `Y/N Auto-Continue: {{${MACRO_NAME}}} cleared.`;
        },
        helpString: 'Clears the stored y reply that {{stored}} resolves to.',
        returns: 'a confirmation string',
    }));
}

async function addSettingsPanel() {
    try {
        // Load settings.html relative to this script, so the folder name does not matter.
        const response = await fetch(new URL('settings.html', import.meta.url));
        if (!response.ok) {
            throw new Error(`settings.html is missing from this extension folder (HTTP ${response.status}). Reinstall the whole folder.`);
        }
        $('#extensions_settings2').append(await response.text());
        bindSettingsPanel();
        refreshSettingsPanel();
    } catch (error) {
        console.error(`[${DISPLAY_NAME}] Could not render settings panel.`, error);
    }
}

/**
 * Entry point, called by SillyTavern on activation.
 */
export async function init() {
    loadSettings();
    globalThis.stYnAutoContinueInterceptor = interceptor;
    registerStoredMacro();

    if (!globalThis.__stYnAutoContinueListening) {
        globalThis.__stYnAutoContinueListening = true;
        const { eventSource, eventTypes } = ctx();
        eventSource.on(eventTypes.GENERATION_STARTED, onGenerationStarted);
        eventSource.on(eventTypes.MESSAGE_RECEIVED, onMessageReceived);
        eventSource.on(eventTypes.GENERATION_STOPPED, onGenerationStopped);
        eventSource.on(eventTypes.GENERATION_ENDED, onGenerationEnded);
        eventSource.on(eventTypes.MESSAGE_SENT, onUserSent);
    }

    registerCommands();
    await addSettingsPanel();
    console.info(`[${DISPLAY_NAME}] ready.`);
}

// Exported for tests.
export const __test__ = { MARKER_RE, interceptor, onMessageReceived, onGenerationStarted, onGenerationEnded, getStored: () => storedText, getSettings: () => settings };
