// Drives the real app with real key events to test vim mode.
// Run with `npm run test-vim`. Uses a temporary profile and project, keeps the
// window off screen, and stubs the clipboard so the system one isn't touched.
const { app } = require("electron");
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "inky-vim-test-"));
app.setPath("userData", path.join(tmp, "profile"));
fs.mkdirSync(path.join(tmp, "profile"));

const screenshotDir = process.env.INKY_SCREENSHOTS;
const mainInk = path.join(tmp, "main.ink");
const otherInk = path.join(tmp, "other.ink");
fs.writeFileSync(mainInk, "INCLUDE other.ink\nHello\n-> END\n");
fs.writeFileSync(otherInk, "// other file\n");

app.on("browser-window-created", (e, win) => {
    win.setPosition(-4000, 0);
    win.webContents.setBackgroundThrottling(false);
});

require("../../main-process/main.js");
const { ProjectWindow } = require("../../main-process/projectWindow.js");

const sleep = ms => new Promise(r => setTimeout(r, ms));
let wc;
const js = code => wc.executeJavaScript(`(() => { ${code} })()`);
const cdp = (method, params) => wc.debugger.sendCommand(method, params);

const SPECIAL = { Esc: ["Escape", 27], CR: ["Enter", 13, "\r"], Left: ["ArrowLeft", 37], BS: ["Backspace", 8] };

// Types vim notation, such as "ihello<Esc><C-d>"
async function type(keys) {
    for( const [token] of keys.matchAll(/<[^<>\s]+>|[^]/g) ) {
        let name = token, ctrl = false;
        if( token.length > 1 ) {
            name = token.slice(1, -1);
            if( name.startsWith("C-") ) { ctrl = true; name = name.slice(2); }
            if( name == "lt" ) name = "<";
        }
        const [key, code, text] = SPECIAL[name] || [name, name.toUpperCase().charCodeAt(0), name];
        const base = { key, windowsVirtualKeyCode: /^[\w ]$/.test(key) || SPECIAL[name] ? code : 0, modifiers: ctrl ? 2 : 0 };
        await cdp("Input.dispatchKeyEvent", { type: text && !ctrl ? "keyDown" : "rawKeyDown", text: ctrl ? undefined : text, ...base });
        await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    }
    await sleep(40);
}

const reset = async (text, row = 0, column = 0) => {
    await js(`
        const e = ace.edit("editor"), V = ace.require("ace/keyboard/vim").Vim;
        const cm = e.state.cm, vim = cm.state.vim;
        if( e.completer ) e.completer.detach();
        if( vim.insertMode ) V.exitInsertMode(cm);
        if( vim.visualMode ) V.exitVisualMode(cm);
        e.setValue(${JSON.stringify(text)}, -1);
        e.moveCursorTo(${row}, ${column}); e.clearSelection(); e.focus();
        window.testClipboard = "";
        V.getRegisterController().unnamedRegister.setText("");`);
    await sleep(40);
};
const state = () => js(`
    const e = ace.edit("editor"), vim = e.state.cm.state.vim, c = e.getCursorPosition();
    return { text: e.getValue(), row: c.row, col: c.column, insert: vim.insertMode, visual: vim.visualMode,
             clipboard: window.testClipboard, first: e.getFirstVisibleRow(), last: e.getLastVisibleRow(),
             title: document.querySelector(".title").innerText }`);
const lines = n => Array.from({ length: n }, (_, i) => "line " + (i+1)).join("\n");

const tests = {
    "starts in normal mode; i and Esc switch modes": async () => {
        await reset("abc");
        assert.equal((await state()).insert, false);
        await type("ihi <Esc>");
        const s = await state();
        assert.equal(s.text, "hi abc"); assert.equal(s.insert, false);
    },
    "motions, operators, counts, text objects, undo and redo": async () => {
        await reset("one two three four");
        await type("wdw"); assert.equal((await state()).text, "one three four");
        await type("2x"); assert.equal((await state()).text, "one ree four");
        await type("ciwnew<Esc>"); assert.equal((await state()).text, "one new four");
        await type("u"); assert.equal((await state()).text, "one ree four");
        await type("<C-r>"); assert.equal((await state()).text, "one new four");
        await type("uuu"); assert.equal((await state()).text, "one two three four");
    },
    "each insert is a single undo step": async () => {
        await reset("start");
        await type("A and then some more"); await sleep(2200); await type(" words<CR>(here<Esc>");
        const full = "start and then some more words\n(here)";
        assert.equal((await state()).text, full);
        await type("otwo<Esc>"); assert.equal((await state()).text, full + "\ntwo");
        await type("u"); assert.equal((await state()).text, full);
        await type("u"); assert.equal((await state()).text, "start");
        await type("<C-r>"); assert.equal((await state()).text, full);
        await reset("a\nb\nc"); await type("Vjcnew text<Esc>"); assert.equal((await state()).text, "new text\nc");
        await type("u"); assert.equal((await state()).text, "a\nb\nc");
    },
    "Y yanks to end of line, like Neovim": async () => {
        await reset("one two\nx", 0, 4);
        await type("Y"); assert.equal((await state()).clipboard, "two");
    },
    "visual J and K move lines and keep the selection": async () => {
        await reset("a\nb\nc\nd\ne");
        await type("VjJ"); let s = await state();
        assert.equal(s.text, "c\na\nb\nd\ne"); assert.equal(s.visual, true);
        await type("J"); assert.equal((await state()).text, "c\nd\na\nb\ne");
        await type("K"); assert.equal((await state()).text, "c\na\nb\nd\ne");
        await type("d"); assert.equal((await state()).text, "c\nd\ne");
    },
    "visual J and K stop at the ends, take counts, and undo": async () => {
        await reset("a\nb\nc\nd", 0, 0);
        await type("VK"); assert.equal((await state()).text, "a\nb\nc\nd");
        await type("9J"); assert.equal((await state()).text, "b\nc\nd\na");
        await type("<Esc>u"); assert.equal((await state()).text, "a\nb\nc\nd");
    },
    "J still joins lines in normal mode": async () => {
        await reset("a\nb"); await type("J"); assert.equal((await state()).text, "a b");
    },
    "Ctrl+D and Ctrl+U keep the cursor centred": async () => {
        await reset(lines(300));
        for( const keys of ["<C-d><C-d><C-d>", "<C-u>"] ) {
            await type(keys); await sleep(100);
            const s = await state();
            assert(s.row > 10, "moved");
            assert(Math.abs(s.row - (s.first + s.last)/2) <= 2, JSON.stringify([s.row, s.first, s.last]));
        }
    },
    "scrolloff keeps 10 lines around the cursor": async () => {
        await reset(lines(300));
        await type("100G"); await type("30j"); await sleep(100);
        let s = await state();
        assert(s.last - s.row >= 9, JSON.stringify([s.row, s.first, s.last]));
        await type("60k"); await sleep(100); s = await state();
        assert(s.row - s.first >= 9, JSON.stringify([s.row, s.first, s.last]));
        await type("G"); await sleep(100); s = await state();
        assert.equal(s.row, 299); assert(s.last >= 299);
        await type("gg"); await sleep(100); s = await state();
        assert.equal(s.first, 0);
    },
    "brackets close themselves": async () => {
        await reset("");
        await type("i{x"); assert.equal((await state()).text, "{x}");
        await reset(""); await type("i(x"); assert.equal((await state()).text, "(x)");
        await reset(""); await type("i[x"); assert.equal((await state()).text, "[x]");
    },
    "brackets still close after ink syntax": async () => {
        await reset(""); await type("a* [Go] {x"); assert.equal((await state()).text, "* [Go] {x}");
        await reset(""); await type("i{f(x)}"); assert.equal((await state()).text, "{f(x)}");
        await reset(""); await type("idon't say \"hi"); assert.equal((await state()).text, "don't say \"hi");
    },
    "dot repeats an insert": async () => {
        await reset("a\nb"); await type("A {x}<Esc>j."); assert.equal((await state()).text, "a {x}\nb {x}");
        await reset(""); await type("i{f(x)} ok<Esc>."); assert.equal((await state()).text, "{f(x)} o{f(x)} okk");
        await reset("a"); await type("3A[y]<Esc>"); assert.equal((await state()).text, "a[y][y][y]");
        await reset("a"); await type("ob<BS>c<CR>d<Esc>."); assert.equal((await state()).text, "a\nc\nd\nc\nd");
        await reset("x x"); await type("cw{y}<Esc>w."); assert.equal((await state()).text, "{y} {y}");
        await reset("a\nb"); await type("qqA {x}<Esc>jq@q"); assert.equal((await state()).text, "a {x}\nb {x}");
    },
    "changing whole lines keeps the line": async () => {
        for( const [keys, expected] of [["Vc", "X\nb\nc"], ["jVkc", "X\nc"], ["GVc", "a\nb\nX"], ["ggVGc", "X"], ["cc", "X\nb\nc"], ["vlc", "X\nb\nc"]] ) {
            await reset("a\nb\nc"); await type(keys + "X<Esc>");
            assert.equal((await state()).text, expected, keys);
        }
    },
    "Ctrl+S decrements and doesn't save": async () => {
        await reset("gold 10");
        await type("<C-s>"); assert.equal((await state()).text, "gold 9");
        await type("<C-a>"); assert.equal((await state()).text, "gold 10");
        assert(!fs.readFileSync(mainInk, "utf8").includes("gold"));
        await type("i<C-s><Esc>"); assert.equal((await state()).text, "gold 10");
    },
    "unnamed register is the system clipboard": async () => {
        await reset("one\ntwo");
        await type("yy"); assert.equal((await state()).clipboard, "one\n");
        await type("p"); assert.equal((await state()).text, "one\none\ntwo");
        await type("dw"); assert.equal((await state()).clipboard, "one");
        await reset("ab"); await js(`window.testClipboard = "X\\r\\nY"`);
        await type("p"); assert.equal((await state()).text, "aX\nYb");
        await reset("ab cd"); await type(`"ayw`); assert.equal((await state()).clipboard, "");
    },
    "blockwise yank pastes as a block": async () => {
        await reset("12\n34"); await type("<C-v>jy$p");
        assert.equal((await state()).text, "121\n343");
    },
    "yanked text flashes": async () => {
        await reset("one two"); await sleep(250); // Let earlier flashes finish
        const count = () => js(`return Object.values(ace.edit("editor").session.getMarkers()).filter(m => m.clazz == "vim-yank-flash").length`);
        await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "y", text: "y" });
        await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "w", text: "w" });
        assert.equal(await count(), 1); await sleep(250); assert.equal(await count(), 0);
    },
    "search is smartcase and Esc clears the highlight": async () => {
        await reset("x\nfoo\nFoo\nfoo");
        const highlight = () => js(`const h = ace.edit("editor").state.cm.$searchHighlight; return h && h.session ? String(h.regExp) : null`);
        await type("/foo<CR>"); assert.equal((await state()).row, 1);
        await type("n"); assert.equal((await state()).row, 2);
        await type("gg/Foo<CR>"); assert.equal((await state()).row, 2);
        assert.equal(await highlight(), "/Foo/gm");
        await type("<Esc>"); assert.equal(await highlight(), null);
    },
    "relative line numbers": async () => {
        await reset(lines(9), 4); await sleep(100);
        const gutter = await js(`return [...document.querySelectorAll("#editor .ace_gutter-cell")].map(c => c.innerText.trim()).slice(0, 9).join()`);
        assert.equal(gutter, "4,3,2,1,5,1,2,3,4");
    },
    "Esc leaves insert mode with autocomplete open": async () => {
        await reset("=== knot_one\n=== knot_two\n");
        await type("GoEN"); await sleep(300);
        const open = await js(`const c = ace.edit("editor").completer; return !!(c && c.activated)`);
        assert.equal(open, true, "popup should be open");
        await type("<Esc>"); assert.equal((await state()).insert, false);
    },
    "leader: pv toggles the file browser, vs swaps file": async () => {
        const hidden = () => js(`return document.querySelector("#file-nav-wrapper").classList.contains("hidden")`);
        await reset("INCLUDE other.ink\nabc\n", 1);
        const before = await hidden();
        await type(" pv"); assert.equal(await hidden(), !before); await sleep(300);
        await type(" pv"); assert.equal(await hidden(), before); await sleep(300);
        assert.equal((await state()).col, 0);
        await js(`const { InkProject } = require("./inkProject.js"); const p = InkProject.currentProject; p.showInkFile(p.files.find(f => f != p.mainInk));`);
        assert.equal((await state()).title, "other.ink");
        await type(" vs"); assert.equal((await state()).title, "main.ink");
        await type(" vs"); assert.equal((await state()).title, "other.ink");
        await type("<C-6>"); assert.equal((await state()).title, "main.ink");
    },
    "Inky's menu shortcuts aren't swallowed": async () => {
        await reset("abc");
        await js(`window.addEventListener("keydown", e => { window.lastKey = e }, true)`);
        for( const [key, swallowed] of [["n", false], ["o", false], ["p", false], ["r", true], ["s", true]] ) {
            await type(`<C-${key}>`);
            assert.equal(await js(`return lastKey.defaultPrevented`), swallowed, "Ctrl+" + key);
        }
    },
    ":w and :wa save the project": async () => {
        for( const cmd of ["w", "wa", "write"] ) {
            await reset(`INCLUDE other.ink\nsaved by ${cmd}\n`);
            await type(`:${cmd}<CR>`); await sleep(400);
            assert.equal(fs.readFileSync(mainInk, "utf8"), `INCLUDE other.ink\nsaved by ${cmd}\n`);
        }
    },
};

async function run() {
    let failed = 0;
    await app.whenReady(); await sleep(500);
    ProjectWindow.open(mainInk);
    await sleep(2500);
    const win = ProjectWindow.withMainkInkPath(mainInk).browserWindow;
    wc = win.webContents;
    const errors = [];
    wc.on("console-message", (e, level, message) => { if( level >= 3 ) errors.push(message); });
    wc.debugger.attach();
    await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
    await js(`const c = require("electron").clipboard; window.testClipboard = "";
              c.readText = () => window.testClipboard; c.writeText = t => { window.testClipboard = t; };`);

    const only = process.env.INKY_TEST;
    for( const [name, test] of Object.entries(tests) ) {
        if( only && !name.includes(only) ) continue;
        try { await test(); console.log("  ok    " + name); }
        catch(e) { failed++; console.log("  FAIL  " + name + "\n        " + String(e.message).split("\n").join("\n        ")); }
    }
    if( errors.length ) { failed++; console.log("  FAIL  renderer errors:\n" + [...new Set(errors)].join("\n")); }

    if( screenshotDir ) {
        const shot = async name => { await sleep(300); fs.writeFileSync(path.join(screenshotDir, name + ".png"), (await wc.capturePage()).toPNG()); };
        await reset("INCLUDE other.ink\nOnce upon a time...\n\n * There were two choices.\n * There were {gold} coins.\n\n- They lived happily ever after.\n    -> END\n", 4, 4);
        await shot("light-normal"); await type(":w"); await shot("light-command"); await type("<Esc>");
        wc.send("change-theme", "dark"); await type("Vj"); await shot("dark-visual");
        await type("<Esc>/There"); await shot("dark-search"); await type("<Esc>");
    }
    console.log(failed ? `${failed} failed` : "All passed");
    return failed ? 1 : 0;
}

setTimeout(() => { console.log("Timed out"); app.exit(2); }, 60000);
run().catch(e => { console.log(e); return 1; }).then(code => app.exit(code));
app.on("quit", () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch(e) {} });
