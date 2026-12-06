"""生成 Python `repr()` 与 `type(v).__name__` 的黄金值：用真实 Python 计算一批输入的输出。

用法（在工作区根目录执行，输出重定向到测试数据文件）：
    python -I scripts/gen-py-repr-golden.py > tests/domain/pyRepr.golden.json

只覆盖 JSON 形态的值（None / bool / int / float / str / list / dict），也就是 Steam、ITAD
接口反序列化之后可能出现在日志里的东西。浮点输入用 `repr(v)`（最短往返表示）承载，
JS 侧用 Number() 无损还原；inf / nan 无法过 JSON，单独以名字给出。
"""

import json
import math

# ---------- float ----------

floats = [
    0.0,
    -0.0,
    1.0,
    570.0,
    -570.0,
    0.1,
    0.5,
    2.5,
    1 / 3,
    2 / 3,
    123.456,
    -123.456,
    90 / 60,
    0.1 + 0.2,
    1e15,
    1e16,
    1e17,
    1e20,
    1e21,
    1e22,
    9.0e15,  # 2**53 - 1 附近的整数
    1e-4,
    1e-5,
    1e-6,
    1e-7,
    1.5e-5,
    1.25e-4,
    123456789012345.6,
    5e-324,
    1.7976931348623157e308,
    4503599627370497.0,
    1.005,
    59.95,
    59.96,
    0.30000000000000004,
    1024.0,
    100.0,
    10.5,
    999999999999999.9,
    9999999999999998.0,
    0.000123,
    0.001234,
    6.02214076e23,
]
float_cases = [
    {"kind": "float", "v": repr(value), "repr": repr(value), "name": type(value).__name__} for value in floats
]

# ---------- 其余类型 ----------

others = [
    None,
    True,
    False,
    0,
    1,
    -5,
    76561198,
    2 ** 53 - 1,
    -(2 ** 53),
    "",
    "abc",
    "game_count",
    "it's",
    'say "hi"',
    "both ' and \" quotes",
    "line\nbreak",
    "carriage\rreturn",
    "tab\there",
    "back\\slash",
    "ctrl\x01char",
    "del\x7fhere",
    "nul\x00byte",
    "中文游戏名",
    "café",
    "nbsp\xa0here",
    "zw\u200bsp",
    "bom\ufeffhere",
    "emoji 😀",
    "trailing quote'",
    "0",
    "76561198000000001",
    "success",
    [],
    [1],
    [1, "a", None, True, 2.5],
    ["s1", "s2"],
    [],
    [[]],
    [{}],
    {},
    {"a": 1},
    {"game_count": 0},
    {"game_count": 0, "games": []},
    {"response": {"players": [{"steamid": "76561198000000001", "personastate": 1}]}},
    # 不放整数样式的键：JSON.parse 会先于 pyRepr 把它们按数值重排，比较就没有意义了
    {"b": 2, "a": 1},
    {"success": False},
    {"data": {"name": "Counter-Strike 2", "header_image": "https://example.com/header.jpg"}},
    # 整数值的浮点数过 JSON 后与 int 无法区分（见 pyRepr 的说明），这里不放 x.0 形态
    {"name": None, "price": 0.5},
]
other_cases = [
    {"kind": type(value).__name__ if value is not None else "none", "v": value, "repr": repr(value), "name": type(value).__name__}
    for value in others
]

print(json.dumps({"float": float_cases, "other": other_cases}, ensure_ascii=True))
