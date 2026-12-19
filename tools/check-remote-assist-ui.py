#!/usr/bin/env python3
"""Guard against the two UI regressions seen in remote-assist-renderer.js:
- the toolbar entry becoming a hard-coded text label instead of Tencent's icon;
- the popup using undefined/wrong theme variables (blank white-on-white menu).
Run from the repository root.
"""
import pathlib
import sys

p = pathlib.Path(__file__).resolve().parent.parent / "src/inject/remote-assist-renderer.js"
s = p.read_text()
checks = [
    ("Tencent remote_control icon referenced", "remote_control_24.svg#remote_control_24" in s),
    ("summary has no hard-coded text content", "element('summary', '远程协助')" not in s and "element(\"summary\", \"远程协助\")" not in s),
    ("menu uses QQ theme background token", "--bg_top_light" in s),
    ("menu uses QQ theme text token", "--text_primary" in s),
    ("no wrong hyphenated statsig text token", "--text-primary" not in s),
    ("no hard-coded --bg-white panel", "--bg-white" not in s),
]
bad = [name for name, ok in checks if not ok]
for name, ok in checks:
    print(("ok   " if ok else "FAIL ") + name)
if bad:
    sys.exit(1)
print("remote assist UI check passed")
