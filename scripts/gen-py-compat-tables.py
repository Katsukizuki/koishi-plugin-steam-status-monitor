"""生成 Python 语义兼容用的数据表，全部由真实 Python 的标准库计算得出。

用法（在工作区根目录执行）：
    python -I scripts/gen-py-compat-tables.py src/domain/pyCompatData.ts src/infrastructure/itad/htmlEntities.ts

- casefold：`str.casefold()` 与 `str.lower()` 结果不同的码点。`pyCasefold` 先整体 toLowerCase()，
  再逐字符查这张表，因此表以“小写后的字符”为键。键集合由本脚本对全部码点逐一比对得出。
- html：`html.unescape()` 依赖的 `html.entities.html5` 命名实体表与两张纠错表。

输出文件只含 ASCII（非 ASCII 字符一律写成 \\uXXXX 转义），便于审阅与比对。
"""

import html
import html.entities
import json
import sys

HEADER = "/**\n * 由 scripts/gen-py-compat-tables.py 生成，请勿手改。\n%s *\n * 重新生成（在工作区根目录）：\n *     python -I scripts/gen-py-compat-tables.py src/domain/pyCompatData.ts src/infrastructure/itad/htmlEntities.ts\n */\n\n"


def literal(text: str) -> str:
    """TS 字符串字面量，非 ASCII 写成 \\uXXXX。"""
    return json.dumps(text, ensure_ascii=True)


def chunked(items: list[str], per_line: int, indent: str) -> str:
    lines = []
    for start in range(0, len(items), per_line):
        lines.append(indent + " ".join(items[start : start + per_line]))
    return "\n".join(lines)


def casefold_table() -> str:
    exceptions = [cp for cp in range(0x110000) if chr(cp).casefold() != chr(cp).lower()]
    table: dict[str, str] = {}
    for cp in exceptions:
        lowered = chr(cp).lower()
        folded = chr(cp).casefold()
        assert len(lowered) == 1, hex(cp)
        assert table.get(lowered, folded) == folded, hex(cp)
        table[lowered] = folded
    # 自检：lower() 之后逐字符查表，必须对每个码点都还原出 casefold() 的结果。
    for cp in range(0x110000):
        char = chr(cp)
        rebuilt = "".join(table.get(part, part) for part in char.lower())
        assert rebuilt == char.casefold(), hex(cp)
    entries = [f"{literal(key)}: {literal(value)}," for key, value in table.items()]
    body = chunked(entries, 5, "  ")
    return (
        HEADER
        % (
            " * Python `str.casefold()` 的例外表。\n"
            " *\n"
            " * JS 没有 casefold：`toLowerCase()` 对绝大多数码点给出相同结果，\n"
            " * 只有个别码点（ß、连字、带下标 iota 的希腊字母、切罗基字母等）不同。\n"
            " * 这里逐个列出，键是小写后的字符。供 pyCompat.ts 的 pyCasefold 使用。\n"
            " *\n"
            " * 表内容由真实 Python %s 计算并逐码点自检。\n"
            % sys.version.split()[0]
        )
        + "export const PY_CASEFOLD_EXCEPTIONS: Readonly<Record<string, string>> = Object.freeze({\n"
        + body
        + "\n})\n"
    )


def html_tables() -> str:
    named = [f"{literal(key)}: {literal(value)}," for key, value in html.entities.html5.items()]
    charrefs = [
        f"0x{code:02x}: {literal(value)}," for code, value in sorted(html._invalid_charrefs.items())
    ]
    codepoints = [f"0x{code:04x}," for code in html._invalid_codepoints]
    return (
        HEADER
        % (
            " * `html.unescape()` 的数据表：HTML5 命名字符引用与两张纠错表。\n"
            " *\n"
            " * 键为去掉 & 的实体名（带分号的与不带分号的 legacy 写法各占一条），值为对应的字符。\n"
            " * INVALID_CHARREFS 是数值引用落在这些码点时的替换结果；INVALID_CODEPOINTS 的数值引用被丢弃。\n"
            " * 内容取自真实 Python %s 标准库的 html / html.entities。\n" % sys.version.split()[0]
        )
        + "export const HTML5_NAMED: Readonly<Record<string, string>> = Object.freeze({\n"
        + chunked(named, 6, "  ")
        + "\n})\n\n"
        + "export const INVALID_CHARREFS: Readonly<Record<number, string>> = Object.freeze({\n"
        + chunked(charrefs, 6, "  ")
        + "\n})\n\n"
        + "export const INVALID_CODEPOINTS: readonly number[] = Object.freeze([\n"
        + chunked(codepoints, 16, "  ")
        + "\n])\n"
    )


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    with open(sys.argv[1], "w", encoding="utf-8", newline="\n") as handle:
        handle.write(casefold_table())
    with open(sys.argv[2], "w", encoding="utf-8", newline="\n") as handle:
        handle.write(html_tables())
    print("ok")


if __name__ == "__main__":
    main()
