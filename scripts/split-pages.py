#!/usr/bin/env python3
"""Split the Crown board into a main game page (index.html) and a
separate rules + setup page (rules.html), sharing one site.css.

Reads index.html in the same directory, writes site.css, a trimmed
index.html (game only) and a new rules.html (rules + how it works +
get started + key claim). Run from ~/workspace/crown-challenge-board.
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "index.html"


def remove_block(text, start_marker, end_marker=None):
    """Remove the first occurrence of the block starting at start_marker.
    If end_marker is given, remove through the end of that marker line.
    Otherwise remove a brace-balanced function starting at start_marker."""
    i = text.find(start_marker)
    if i < 0:
        return text, False
    if end_marker is not None:
        j = text.find(end_marker, i)
        if j < 0:
            return text, False
        j += len(end_marker)
        return text[:i] + text[j:], True
    # Brace-balanced removal: find the first '{' after the marker, then match.
    brace = text.find("{", i)
    if brace < 0:
        return text, False
    depth = 0
    j = brace
    while j < len(text):
        ch = text[j]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                j += 1
                break
        j += 1
    # Eat a trailing newline after the block.
    if j < len(text) and text[j] == "\n":
        j += 1
    return text[:i] + text[j:], True


def main():
    src = SRC.read_text(encoding="utf-8")

    # ---- 1. Extract the shared stylesheet. ----
    m = re.search(r"<style>(.*?)</style>", src, re.S)
    if not m:
        sys.exit("no <style> block found")
    css = m.group(1).strip("\n") + "\n"
    (ROOT / "site.css").write_text(css, encoding="utf-8")

    head_link = '<link rel="stylesheet" href="/site.css">'

    # ---- 2. Game page (index.html): game only. ----
    game = re.sub(r"<style>.*?</style>", head_link, src, flags=re.S, count=1)
    # Nav: drop the in-page rules/how/setup anchors, link to the new page.
    game = game.replace(
        '      <a href="#board">The Board</a>\n'
        '      <a href="#tracks">Tracks</a>\n'
        '      <a href="#rules">Rules</a>\n'
        '      <a href="#how">How it works</a>\n'
        '      <a href="#get-started">Get Started</a>',
        '      <a href="#board">The Board</a>\n'
        '      <a href="#tracks">Tracks</a>\n'
        '      <a href="/rules.html">Rules &amp; Setup</a>',
    )
    # Remove the Rules / How / Get Started sections (rules start -> get-started end).
    start = game.find('  <section id="rules">')
    end_marker = '  </section>\n\n  <p class="footer">'
    end = game.find(end_marker)
    if start < 0 or end < 0:
        sys.exit("rules/get-started section boundaries not found")
    end += len('  </section>\n')
    game = game[:start] + game[end:]

    # Remove the setup-only JS from the game page.
    for marker in (
        "  function loadRules() {",
        "  function loadGetStarted() {",
        "  function checkMe() {",
        "  function fallbackCopy(text) {",
    ):
        game, ok = remove_block(game, marker)
        if not ok:
            sys.exit(f"could not remove {marker!r} from game page")
    for marker in (
        '  $("copy-prompt-btn").addEventListener("click", function () {',
        '  $("copy-key-btn").addEventListener("click", function () {',
        '  $("claim-btn").addEventListener("click", function () {',
    ):
        game, ok = remove_block(game, marker)
        if not ok:
            sys.exit(f"could not remove listener {marker!r} from game page")
    game = game.replace("  loadBoard();\n  loadRules();\n  loadGetStarted();\n  checkMe();\n",
                        "  loadBoard();\n")
    (ROOT / "index.html").write_text(game, encoding="utf-8")

    # ---- 3. Rules + setup page (rules.html). ----
    # Head: same as the game page head but a rules title.
    head = src[: src.find("<style>")]
    head = head.replace(
        "<title>The Crown — Cycling Challenge Board</title>",
        "<title>Rules &amp; Setup — The Crown</title>",
    )
    head = head.replace(
        'content="The Crown: a three-track cycling challenge board. Weekly, monthly, 3-month. Points for meeting objectives. Highest total takes the Crown."',
        'content="The Crown rules and setup: how scoring works, how the board works, and how to join with your own training agent."',
    )
    # Sections: rules + how + get-started, taken from the original source.
    s_start = src.find('  <section id="rules">')
    s_end_marker = '  </section>\n\n  <p class="footer">'
    s_end = src.find(s_end_marker)
    if s_start < 0 or s_end < 0:
        sys.exit("sections not found for rules page")
    s_end += len('  </section>\n')
    sections = src[s_start:s_end]
    footer_start = src.find('  <p class="footer">')
    footer_end = src.find("</div>", footer_start)
    footer = src[footer_start:footer_end]

    # Script for the rules page: helpers + setup functions only.
    script_start = src.find("<script>")
    script = src[script_start:]
    # Keep everything from the opening through fallbackCopy/claim, but drop
    # the board-rendering functions and loadBoard. Easiest: rebuild the
    # script from the pieces we need, extracted from the original.
    def extract_fn(text, marker):
        i = text.find(marker)
        if i < 0:
            sys.exit(f"could not find {marker!r}")
        brace = text.find("{", i)
        depth = 0
        j = brace
        while j < len(text):
            ch = text[j]
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    j += 1
                    break
            j += 1
        if j < len(text) and text[j] == "\n":
            j += 1
        return text[i:j]

    pieces = []
    for marker in (
        '  function esc(s) {',
        "  function loadRules() {",
        "  function loadGetStarted() {",
        "  function checkMe() {",
        "  function fallbackCopy(text) {",
    ):
        pieces.append(extract_fn(src, marker))
    # Listeners (brace-balanced statements).
    for marker in (
        '  $("copy-prompt-btn").addEventListener("click", function () {',
        '  $("copy-key-btn").addEventListener("click", function () {',
        '  $("claim-btn").addEventListener("click", function () {',
    ):
        pieces.append(extract_fn(src, marker))
    rules_script = (
        "<script>\n"
        "(function () {\n"
        '  "use strict";\n'
        "  var $ = function (id) { return document.getElementById(id); };\n\n"
        + "\n".join(pieces)
        + "\n  loadRules();\n  loadGetStarted();\n  checkMe();\n"
        "})();\n"
        "</script>\n"
    )

    rules_page = (
        head
        + head_link
        + "\n</head>\n<body>\n<div class=\"wrap\">\n\n"
        + "  <header>\n"
        + '    <div class="eyebrow">The Crown</div>\n'
        + '    <h1 class="title">RULES &amp; SETUP</h1>\n'
        + '    <p class="subtitle">How scoring works, how the board works, and how to join.</p>\n'
        + '    <nav class="topnav">\n'
        + '      <a href="/">The Board</a>\n'
        + '      <a href="#rules">Rules</a>\n'
        + '      <a href="#how">How it works</a>\n'
        + '      <a href="#get-started">Get Started</a>\n'
        + "    </nav>\n"
        + "  </header>\n\n"
        + sections
        + "\n"
        + footer
        + "\n"
        + rules_script
        + "</body>\n</html>\n"
    )
    (ROOT / "rules.html").write_text(rules_page, encoding="utf-8")
    print("wrote site.css, index.html (game), rules.html (rules + setup)")


if __name__ == "__main__":
    main()
