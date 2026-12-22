import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const piAgentDir = join(homedir(), ".pi", "agent");
const piVersion = process.env.PI_VERSION?.trim()
  || readFileSync(join(piAgentDir, "install", "current-version"), "utf8").trim();
const piNodeModules = join(piAgentDir, "install", "releases", piVersion, "node_modules");

const { createJiti } = await import(pathToFileURL(join(piNodeModules, "jiti", "lib", "jiti.mjs")).href);
const tuiEntry = join(piNodeModules, "@earendil-works", "pi-tui", "dist", "index.js");
const jiti = createJiti(import.meta.url, {
  alias: {
    "@earendil-works/pi-tui": tuiEntry,
  },
});

const tui = await import(pathToFileURL(tuiEntry).href);
const { createTerminalMathRenderer } = await jiti.import(join(root, "src", "renderer.ts"));
const { installMarkdownMathPatch } = await jiti.import(join(root, "src", "markdown-patch.ts"));
const { default: piMathExt } = await jiti.import(join(root, "src", "index.ts"));

tui.setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
tui.setCellDimensions({ widthPx: 9, heightPx: 18 });
process.env.TERM_PROGRAM = "ghostty";

const id = (s) => s;
const mdTheme = {
  heading: id,
  link: id,
  linkUrl: id,
  code: id,
  codeBlock: id,
  codeBlockBorder: id,
  quote: id,
  quoteBorder: id,
  hr: id,
  listBullet: id,
  bold: id,
  italic: id,
  strikethrough: id,
  underline: id,
};

const layout = { maxWidthCells: 60, maxHeightCells: 10, cellWidthPx: 9, cellHeightPx: 18 };
const renderer = await createTerminalMathRenderer();
const patch = installMarkdownMathPatch(renderer);

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log(`PASS ${name}`);
}

try {
  // 1. TexError extracts readable message instead of "[object Object]"
  check("tex-error message", () => {
    const res = renderer.render("\\nonexistentcmd", true, "#ffffff", layout);
    assert.equal(res, undefined);
    assert.equal(renderer.lastFailure?.code, "tex-error");
    assert.ok(renderer.lastFailure?.message.includes("Undefined control sequence"));
  });

  // 2. \tag preserves whitespace using \text
  check("tag spacing", () => {
    const spaced = renderer.render("a = b \\tag{Eq. 1}", true, "#ffffff", layout);
    const compact = renderer.render("a = b \\tag{Eq.1}", true, "#ffffff", layout);
    assert.ok(spaced && compact);
    assert.notEqual(spaced.base64Data, compact.base64Data);
  });

  // 3. unwrapOuterEnvironment checks matching depth, skips % comments and \verb
  check("outer environment unwrapping", () => {
    const single = renderer.render("\\begin{equation} x^2 + 1 \\end{equation}", true, "#ffffff", layout);
    assert.ok(single);

    const nested = renderer.render(
      "\\begin{equation}\n% \\end{equation}\n\\begin{aligned} a &= b \\end{aligned}\n\\end{equation}",
      true,
      "#ffffff",
      layout,
    );
    assert.ok(nested, `nested failed: ${JSON.stringify(renderer.lastFailure)}`);

    const doubled = renderer.render(
      "\\begin{equation} a \\end{equation} \\begin{equation} b \\end{equation}",
      true,
      "#ffffff",
      layout,
    );
    if (!doubled) {
      assert.ok(!renderer.lastFailure?.message.includes("Missing \\begin"));
    }
  });

  // 4. Self-closing <code>/<pre> tags do not shield the rest of the message
  check("self-closing html code/pre tags", () => {
    const mdSelf = new tui.Markdown("Example <code/> and <pre class='x' /> then $x^2$.", 1, 0, mdTheme);
    assert.ok(mdSelf.render(80).some((r) => r.includes("\x1b_G")));

    const mdPaired = new tui.Markdown("Keep <code>$x^2$</code> literal, render $y^2$.", 1, 0, mdTheme, undefined, {
      renderLatex: false,
    });
    const rows = mdPaired.render(80);
    assert.ok(rows[0].includes("$x^2$"));
    assert.equal((rows[0].match(/\x1b_G/g) ?? []).length, 1);
  });

  // 5. Render cache hits across repeated renders and invalidates correctly
  check("renderCache hit and invalidation", () => {
    let calls = 0;
    const md = new tui.Markdown("Hello $x^2$ world", 1, 0, mdTheme, undefined, {
      transform: (s) => {
        calls++;
        return s.replace("Hello", "Hi");
      },
    });
    const first = md.render(80);
    const second = md.render(80);
    assert.equal(calls, 1);
    assert.equal(first, second);

    md.invalidate();
    md.render(80);
    assert.equal(calls, 2);

    md.setText("Hello $x^2$ world");
    md.render(80);
    assert.equal(calls, 3);

    md.render(60);
    assert.equal(calls, 4);

    let plainCalls = 0;
    const mdPlain = new tui.Markdown("Hello plain world", 1, 0, mdTheme, undefined, {
      transform: (s) => {
        plainCalls++;
        return s.replace("Hello", "Hi");
      },
    });
    mdPlain.render(80);
    mdPlain.render(80);
    assert.equal(plainCalls, 1);
  });

  // 6. wrap() clamps non-finite paddingX and short-circuits when disabled/italic/no-images
  check("wrap paddingX clamping and short-circuit", () => {
    let seenWidth;
    const mdBadPad = new tui.Markdown("Hello $x^2$", Number.NaN, 0, mdTheme, undefined, {
      transform: (_s, w) => {
        seenWidth = w;
        throw new Error("stop-after-check");
      },
    });
    assert.throws(() => mdBadPad.render(80), /stop-after-check/);
    assert.equal(seenWidth, 80);

    let italicStyleCalled = false;
    const mdItalic = new tui.Markdown("Thinking $x^2$", 1, 0, mdTheme, {
      color: (s) => {
        italicStyleCalled = true;
        return s;
      },
      italic: true,
    });
    const italicRows = mdItalic.render(80);
    assert.equal(italicRows.some((r) => r.includes("\x1b_G")), false);
    assert.equal(italicStyleCalled, true); // called by native Markdown, not bypassed by wrap()

    patch.setEnabled(false);
    let disabledWrapColorCalls = 0;
    const mdDisabled = new tui.Markdown("Plain text", 1, 0, mdTheme, {
      color: (s) => {
        if (s === "x") disabledWrapColorCalls++;
        return s;
      },
    });
    mdDisabled.render(80);
    assert.equal(disabledWrapColorCalls, 0);
    patch.setEnabled(true);
  });

  // 7. Dynamic fence language avoids disabling math when prose mentions pi-math-4f9c
  check("scoped fence language collision avoidance", () => {
    const md = new tui.Markdown(
      "Discussing `pi-math-4f9c` and `pi-math-4f9c-1` in text:\n\n$$\nx^2 + y^2 = z^2\n$$",
      1,
      0,
      mdTheme,
    );
    const rows = md.render(80);
    assert.ok(rows.some((r) => r.includes("\x1b_G")));
    assert.ok(!rows.some((r) => r.includes("pi-math-4f9c-2")));
    assert.ok(!rows.some((r) => r.includes("__PI_MATH")));
  });

  // 8. Core layout regression matrix
  check("layout regression matrix", () => {
    const cases = [
      ["inline", "Inline $E=mc^2$ works.", true],
      ["display", "$$\n\\int_0^1 x^2 dx\n$$", true],
      ["nested list", "- a\n  - b\n\n    $$\n    \\frac{a}{b}\n    $$", true],
      ["blockquote", "> q\n>\n> $$\n> x^2\n> $$", true],
      ["task list", "- [x] done\n  $$\n  x^2\n  $$", true],
      ["CJK", "$$\\text{你好} = x$$", true],
      ["table fallback", "| a | b |\n| - | - |\n| $x$ | $y$ |", false],
      ["html comment", "<!-- comment $x$ -->\n$y^2$", true],
    ];
    for (const [label, src, expectImg] of cases) {
      const m = new tui.Markdown(src, 1, 0, mdTheme);
      const rows = m.render(80);
      assert.equal(
        rows.some((r) => r.includes("\x1b_G")),
        expectImg,
        `${label}: expected hasImg=${expectImg}`,
      );
      assert.equal(
        rows.some((r) => r.includes("__PI_MATH") || /[\ue000-\uf8ff]/.test(r)),
        false,
        `${label}: leaked marker`,
      );
    }
  });

  // 9. Extension entry exports function and uninstall restores native render
  check("extension export and uninstall", () => {
    assert.equal(typeof piMathExt, "function");
    patch.uninstall();
    const mdAfter = new tui.Markdown("After $x^2$", 1, 0, mdTheme);
    assert.equal(mdAfter.render(80).some((r) => r.includes("\x1b_G")), false);
  });

  console.log(`\n${passed} regression checks passed (Pi ${piVersion})`);
} finally {
  patch.uninstall();
  renderer.clear();
}
