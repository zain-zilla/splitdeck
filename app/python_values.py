"""Finds the literal value of passwords and keys in Python source, whatever the layout, because Python itself reads the file.

okbox.hide_code_line reads line by line and also works for other languages. This is the second net under it.
"""
import ast
import re

from okbox.ok_box import WRAPPER

SENSITIVE = re.compile(r"(?i)[\w-]*(?:key|key[_-]?id|password|passphrase|[_-]pass|token|secret|pwd|passwd|authorization)$")
LOOKUPS = {"getenv", "get", "setdefault", "pop", "setenv"}          # get("PASSWORD", "the default")


def is_sensitive(node):
    if isinstance(node, ast.Subscript):
        node = node.slice
    name = getattr(node, "id", None) or getattr(node, "attr", None) or getattr(node, "value", None)
    return isinstance(name, str) and bool(SENSITIVE.match(name))


def literals(node):
    """The texts this value is made of. A text inside a call or an index is code, not the value."""
    if isinstance(node, ast.Constant):
        return [node] if isinstance(node.value, (str, bytes)) and node.value else []
    if isinstance(node, ast.JoinedStr):
        return [part for part in node.values if isinstance(part, ast.Constant) and part.value]
    if isinstance(node, ast.IfExp):
        inside = [node.body, node.orelse]
    elif isinstance(node, ast.Dict):
        inside = node.values
    elif isinstance(node, ast.Call):
        name = getattr(node.func, "id", None) or getattr(node.func, "attr", "")
        inside = [node.func, *(node.args if WRAPPER.match(name) else [])]
    elif isinstance(node, (ast.BinOp, ast.BoolOp, ast.Tuple, ast.List, ast.Set, ast.Attribute, ast.Await, ast.NamedExpr, ast.Starred)):
        inside = ast.iter_child_nodes(node)
    else:
        inside = []
    return [text for child in inside for text in literals(child)]


def assigned(target, value):
    if isinstance(target, (ast.Tuple, ast.List)):
        if isinstance(value, (ast.Tuple, ast.List)) and len(value.elts) == len(target.elts):
            return [text for pair in zip(target.elts, value.elts) for text in assigned(*pair)]
        return literals(value) if any(is_sensitive(t) for t in target.elts) else []
    return literals(value) if value is not None and is_sensitive(target) else []


def secret_texts(tree):
    found = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            found += [text for target in node.targets for text in assigned(target, node.value)]
        elif isinstance(node, (ast.AnnAssign, ast.AugAssign, ast.NamedExpr)):
            found += assigned(node.target, node.value)
        elif isinstance(node, ast.keyword) and SENSITIVE.match(node.arg or ""):
            found += literals(node.value)
        elif isinstance(node, ast.Dict):
            found += [text for key, value in zip(node.keys, node.values) if key and is_sensitive(key) for text in literals(value)]
        elif isinstance(node, ast.arguments):
            names = [*node.posonlyargs, *node.args]
            pairs = [*zip(names[len(names) - len(node.defaults):], node.defaults), *zip(node.kwonlyargs, node.kw_defaults)]
            found += [text for name, value in pairs if value and SENSITIVE.match(name.arg) for text in literals(value)]
        elif isinstance(node, ast.Compare):
            sides = [node.left, *node.comparators]
            if any(is_sensitive(side) and not isinstance(side, ast.Constant) and not re.match(r"(?i)key$", getattr(side, "id", "") or "")
                   for side in sides):
                found += [text for side in sides for text in literals(side)]
        elif isinstance(node, ast.Call) and len(node.args) > 1 and is_sensitive(node.args[0]):
            if (getattr(node.func, "attr", None) or getattr(node.func, "id", "")) in LOOKUPS:
                found += [text for value in node.args[1:] for text in literals(value)]
    return found


def hide_python_values(source):
    """The same number of lines, with [hidden] in the place of every literal password or key."""
    lines = source.split("\n")
    try:
        tree = ast.parse(source)
    except (SyntaxError, ValueError, RecursionError, MemoryError):
        return lines
    if source.replace("\r\n", "").count("\r") or "\f" in source:
        return lines                                                # Python counts these lines in another way
    places = {(t.lineno, t.col_offset, t.end_lineno, t.end_col_offset) for t in secret_texts(tree)}
    for first, start, last, end in sorted(places, reverse=True):
        for number in range(first, last + 1):
            line = lines[number - 1].encode("utf-8")                # Python counts bytes
            a = start if number == first else len(line) - len(line.lstrip())
            b = end if number == last else len(line.rstrip())
            if b > a:
                lines[number - 1] = (line[:a] + b"[hidden]" + line[b:]).decode("utf-8")
    return lines
