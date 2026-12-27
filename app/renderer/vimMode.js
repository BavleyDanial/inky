// Vim keybindings for the main editor, built on the vim mode bundled with Ace.
//
// The options and mappings at the bottom mirror a personal Neovim config
// (init.lua + remap.lua), leaving out everything that belongs to a plugin.
//
// Things to know before adding a mapping:
//  - Vim.map() is always recursive (there is no noremap), so mapping a key to
//    something that includes itself loops forever. See remapKeepingDefault().
//  - Insert mode mappings can't type text, so auto-closing brackets are done
//    by the ink mode instead, see ace-ink.js.

const electron = require("electron");

const { Vim, CodeMirror, handler: vimHandler } = ace.require("ace/keyboard/vim");
const Range = ace.require("ace/range").Range;

const LEADER = "<Space>";
const SCROLL_OFF = 10;
const YANK_FLASH_MS = 150;

function removeDefaultMapping(keys) {
    const keymap = vimHandler.defaultKeymap;
    for( let i = keymap.length-1; i >= 0; i-- ) {
        if( keymap[i].keys == keys && !keymap[i].user ) keymap.splice(i, 1);
    }
}

// Non-recursive equivalent of `nnoremap <keys> <keys><suffix>`: moves the
// built-in command to a private key name, then maps the real key on top of it.
function remapKeepingDefault(keys, privateKeys, suffix) {
    vimHandler.defaultKeymap
        .filter(m => m.keys == keys)
        .forEach(m => { m.keys = privateKeys; });
    Vim.map(keys, privateKeys + suffix);
}

function mapAction(keys, name, context, fn) {
    Vim.defineAction(name, fn);
    Vim.mapCommand(keys, "action", name, {}, { context });
}

// clipboard=unnamedplus: the unnamed register and system clipboard are one.
// Also flashes yanked text, since this is the point where all yanks end up.
function shareClipboard(editor) {
    const registers = Vim.getRegisterController();
    const { pushText, getRegister } = registers;

    registers.pushText = function(registerName, operator, text, linewise, blockwise) {
        pushText.apply(this, arguments);
        if( !this.isValidRegister(registerName) )
            electron.clipboard.writeText(this.unnamedRegister.toString());
        if( operator == "yank" ) flashYank(editor, linewise);
    };

    registers.getRegister = function(name) {
        if( !this.isValidRegister(name) ) {
            // Only replace the register if something else has been copied since,
            // so that our own linewise and blockwise yanks paste back correctly.
            const text = electron.clipboard.readText().replace(/\r\n?/g, "\n");
            if( text && text != this.unnamedRegister.toString() )
                this.unnamedRegister.setText(text, text.endsWith("\n"));
        }
        return getRegister.call(this, name);
    };
}

function flashYank(editor, linewise) {
    const session = editor.session;
    const markers = editor.selection.getAllRanges().map(range => {
        if( linewise ) {
            // A linewise selection can end at the start of the following line
            const lastRow = range.end.column == 0 && range.end.row > range.start.row
                ? range.end.row-1 : range.end.row;
            range = new Range(range.start.row, 0, lastRow, 1);
        }
        return session.addMarker(range, "vim-yank-flash", linewise ? "fullLine" : "text");
    });
    setTimeout(() => markers.forEach(id => session.removeMarker(id)), YANK_FLASH_MS);
}

// number + relativenumber
function showRelativeLineNumbers(editor) {
    editor.renderer.$gutterLayer.$renderer = {
        getText: (session, row) => {
            const distance = Math.abs(session.selection.lead.row - row);
            return String(distance || row+1);
        },
        getWidth: (session, lastLineNumber, config) =>
            Math.max(3, String(session.getLength()).length) * config.characterWidth
    };
    const update = () => editor.renderer.$loop.schedule(editor.renderer.CHANGE_GUTTER);
    editor.on("changeSelection", update);
    editor.on("changeSession", update);
}

// scrolloff
function keepLinesAroundCursor(editor, lines) {
    const renderer = editor.renderer;
    const scrollCursorIntoView = renderer.scrollCursorIntoView;

    renderer.scrollCursorIntoView = function(cursor) {
        scrollCursorIntoView.apply(this, arguments);

        const height = this.$size.scrollerHeight;
        if( height === 0 ) return;

        const lineHeight = this.lineHeight;
        const visibleLines = Math.floor(height / lineHeight);
        const margin = Math.max(0, Math.min(lines, Math.floor((visibleLines-1) / 2))) * lineHeight;
        const cursorTop = this.$cursorLayer.getPixelPosition(cursor).top;
        const documentHeight = this.session.getScreenLength() * lineHeight;

        const highest = cursorTop - margin;
        const lowest = cursorTop + lineHeight + margin - height;
        const current = this.session.getScrollTop();
        const wanted = Math.min(Math.max(current, lowest), highest);
        const clamped = Math.max(0, Math.min(wanted, documentHeight - height));
        if( wanted != current ) this.session.setScrollTop(clamped);
    };
}

// J / K in visual mode: move the selected lines and keep them selected.
function moveSelectedLines(direction) {
    return (cm, actionArgs, vim) => {
        const session = cm.ace.session;
        const { anchor, head } = vim.sel;
        const mode = vim.visualBlock ? "<C-v>" : vim.visualLine ? "V" : "v";
        const first = Math.min(anchor.line, head.line);
        const last = Math.max(anchor.line, head.line);

        const room = direction > 0 ? session.getLength()-1 - last : first;
        const distance = Math.min(actionArgs.repeat || 1, room);
        if( distance == 0 ) return;

        const from = CodeMirror.Pos(anchor.line + direction*distance, anchor.ch);
        const to = CodeMirror.Pos(head.line + direction*distance, head.ch);

        Vim.exitVisualMode(cm);
        for( let i = 0; i < distance; i++ ) {
            if( direction > 0 ) session.moveLinesDown(first+i, last+i);
            else session.moveLinesUp(first-i, last-i);
        }

        cm.setCursor(from);
        Vim.handleKey(cm, mode, "mapping");
        selectionHead = to;
        Vim.handleKey(cm, "<InkySelectionHead>", "mapping");
    };
}
let selectionHead = null;

// `<Esc>` to clear search highlighting, and to leave insert mode in one press
// even if the autocomplete popup is open.
function setupEscape(editor) {
    editor.container.addEventListener("keydown", (event) => {
        if( event.key == "Escape" && editor.completer && editor.completer.activated )
            editor.completer.detach();
    }, true);

    editor.keyBinding.addKeyboardHandler({
        handleKeyboard: (data, hashId, key) => {
            const cm = editor.state.cm;
            if( key != "esc" || !cm ) return;

            const vim = Vim.maybeInitVimState_(cm);
            const midCommand = vim.inputState.operator || vim.inputState.keyBuffer.length > 0;
            if( !vim.insertMode && !vim.visualMode && !midCommand )
                Vim.handleEx(cm, "nohlsearch");
            // Returns nothing, so that vim mode still sees the key
        }
    });
}

// Undo everything typed between entering and leaving insert mode in one go,
// along with whatever started it (e.g. the deletion in `cw`). By default, Ace
// splits it up by word and by time.
function undoInsertModeAsOne(editor) {
    let group = null;

    const begin = () => {
        const undoManager = editor.session.getUndoManager();
        group = { session: editor.session, undoManager, start: undoManager.$undoStack.length };
    };
    const end = () => {
        if( !group ) return;
        const { session, undoManager, start } = group;
        group = null;

        session.markUndoGroup();
        const steps = undoManager.$undoStack.splice(start);
        if( steps.length > 0 ) {
            undoManager.$undoStack.push([].concat(...steps));
            undoManager.dirtyCounter -= steps.length - 1;
        }
    };

    const cm = editor.state.cm;
    const inInsertMode = () => cm.state.vim && cm.state.vim.insertMode;
    cm.on("vim-mode-change", ({ mode }) => {
        if( mode == "insert" || mode == "replace" ) begin();
        else if( !inInsertMode() ) end();
    });
    editor.on("changeSession", () => {
        end();
        if( inInsertMode() ) begin();
    });
}

// Make `.`, counts and macros repeat the text that an insert ended up with. Ace
// replays each piece of text as it was typed, but auto-closed brackets are typed
// out of order: `{x}` would come back as `{}x`.
function repeatInsertedText(editor) {
    const lastInsert = () => Vim.getVimGlobalState_().macroModeState.lastInsertModeChanges;
    const isSimpleInsert = () => {
        const vim = editor.state.cm.state.vim;
        return vim && vim.insertMode && !editor.inMultiSelectMode
            && !editor.getOverwrite() && !lastInsert().inVisualBlock;
    };
    const before = (a, b) => Range.comparePoints(a, b) < 0;
    let inserted = null; // { session, start, end: Anchor, valid }

    const reset = () => {
        if( inserted ) inserted.end.detach();
        inserted = null;
    };

    editor.state.cm.on("vim-mode-change", reset);
    editor.on("changeSession", reset);

    editor.on("change", (delta) => {
        if( !isSimpleInsert() ) return reset();

        // Moving the cursor while inserting starts a new insert, as in vim
        if( !inserted || lastInsert().maybeReset ) {
            reset();
            const { row, column } = delta.start;
            const end = delta.action == "insert" ? delta.end : delta.start;
            inserted = {
                session: editor.session,
                start: { row, column },
                end: editor.session.doc.createAnchor(end.row, end.column),
                valid: delta.action == "insert"
            };
        }
        else if( before(delta.start, inserted.start) ) inserted.valid = false;
    });

    editor.keyBinding.addKeyboardHandler({
        handleKeyboard: (data, hashId, key) => {
            const leavingInsert = key == "esc" || (hashId & 1 && (key == "[" || key == "c"));
            if( !leavingInsert || !inserted || !inserted.valid || !isSimpleInsert() ) return;

            const { session, start, end } = inserted;
            const text = session.getTextRange(Range.fromPoints(start, end.getPosition()));
            if( text ) lastInsert().changes = [text];
        }
    });
}

// Ace highlights search matches case insensitively, even where smartcase
// means that n and N will skip over them.
function fixSearchHighlightCase() {
    const addOverlay = CodeMirror.prototype.addOverlay;
    CodeMirror.prototype.addOverlay = function(overlay) {
        addOverlay.call(this, overlay);
        if( !overlay.query.ignoreCase ) {
            this.$searchHighlight.setRegexp(new RegExp(overlay.query.source, "gm"));
            this.ace.renderer.updateBackMarkers();
        }
    };
}

// actions: { save, toggleFileBrowser, showPreviousFile }
exports.enableVimMode = (editor, actions) => {

    fixSearchHighlightCase();
    editor.setKeyboardHandler(vimHandler);

    // ---- Options ----
    shareClipboard(editor);
    showRelativeLineNumbers(editor);
    keepLinesAroundCursor(editor, SCROLL_OFF);
    setupEscape(editor);
    undoInsertModeAsOne(editor);
    repeatInsertedText(editor);

    // Don't carry a visual selection over into a different file
    editor.on("changeSession", () => {
        const cm = editor.state.cm;
        if( cm && cm.state.vim && cm.state.vim.visualMode ) Vim.exitVisualMode(cm, false);
    });

    // ---- Commands ----
    // Inky always saves the whole project, so these are the same thing
    Vim.defineEx("write", "w", () => actions.save());
    Vim.defineEx("wall", "wa", () => actions.save());

    // ---- Keys left to Inky's menus: New, Open, Go to anything ----
    ["<C-n>", "<C-o>", "<C-p>"].forEach(removeDefaultMapping);

    // ---- Mappings ----
    removeDefaultMapping(LEADER);

    // Neovim's default Y is y$, whereas Ace remaps it to yy
    Vim.unmap("Y", "normal");

    remapKeepingDefault("<C-d>", "<InkyHalfPageDown>", "zz");
    remapKeepingDefault("<C-u>", "<InkyHalfPageUp>", "zz");
    Vim.map("<C-s>", "<C-x>", "normal");

    Vim.defineMotion("inkySelectionHead", () => selectionHead);
    Vim.mapCommand("<InkySelectionHead>", "motion", "inkySelectionHead", {}, { context: "visual" });
    mapAction("J", "inkyMoveLinesDown", "visual", moveSelectedLines(+1));
    mapAction("K", "inkyMoveLinesUp", "visual", moveSelectedLines(-1));

    mapAction(LEADER + "pv", "inkyToggleFileBrowser", "normal", () => actions.toggleFileBrowser());
    mapAction(LEADER + "vs", "inkyShowPreviousFile", "normal", () => actions.showPreviousFile());
    mapAction("<C-6>", "inkyShowPreviousFile", "normal", () => actions.showPreviousFile());
};
