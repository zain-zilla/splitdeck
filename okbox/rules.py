"""Fixed explanations independent of the requesting AI."""
import re

TESTS, CHECK, MERGE, PUSH, UNDO, RESTART, BUILD, EXTRA = DECK = (
    "Run the tests in a temporary copy", "Send the changes to another AI", "Merge into main", "Push to GitHub",
    "Undo last merge", "Restart SplitDeck", "Build in the project folder", "Open one more folder")
# SplitDeck's own questions: a second press only where something real changes or goes online.
OWN = dict(zip(DECK, (
    (False, "This runs the tests in a temporary copy. Your project stays as it is."),
    (False, "This sends the changed files to another AI, only to read and check them."),
    (True, "This puts the new work into your real project."),
    (True, "This puts your project online on GitHub."),
    (True, "This takes the last merge back with a new commit. Nothing is deleted."),
    (False, "This closes SplitDeck and opens it again."),
    (False, "The AI may now change files in this project folder."),
    (True, "This gives the AIs one more folder outside the project."))))

RISKS = [
    (r"\b(rm|rmdir|unlink|del|rd|erase|remove-item|ri|delete|reset|clean|format|drop|revert|git restore)\b", "This can remove files or undo work."),
    (r"\b(push|publish|upload|send\w*|post|curl|wget|scp|invoke-(webrequest|restmethod)|iwr|irm|mail|deploy|fetch)\b|https?://", "This can send data to another computer."),
    (r"\b(pay\w*|buy|purchase|charge|stripe|billing|checkout.session)\b", "This may spend money."),
    (r"\b(install\w*|uninstall|upgrade|update|add-package|winget|choco|msiexec|npx|pip\d*|npm (i|ci)|yarn add|pnpm add)\b", "This may install or change software."),
    (r"settings|config|profile|\b(reg|regedit|setx|set-\w+|chmod|chown|sudo|runas|merge|icacls)\b|\.env", "This may change settings or project files."),
    (r"\.\.[\\/]|[a-z]:[\\/]|\\\\|(?:^|[\s='\"(])[~/\\]|\$env:|%[\w]+%|\$home", "This may reach outside the project."),
]


def describe(command, folder):
    for pattern, sentence in RISKS:
        if re.search(pattern, command, re.I):
            return True, sentence
    if not folder or re.search(r"[;&|\x60$<>]|\b(encodedcommand|enc|iex|eval)\b", command, re.I):
        return True, "Check the location and every step of this command."
    return False, "This runs a command in the project."
