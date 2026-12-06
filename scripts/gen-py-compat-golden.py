"""生成 Python 语义兼容函数的黄金值：用真实 Python 计算一批输入的输出。

用法（在工作区根目录执行，输出重定向到测试数据文件）：
    python -I scripts/gen-py-fixed-golden.py > tests/domain/pyCompat.golden.json

- fixed: `format(value, ".{digits}f")`。`repr(v)` 是 Python 的最短往返表示，可被 JS 的 Number() 无损还原。
- int:   `int(value)`，异常记为 None。
- isdigit / ascii_digit: `str.isdigit()` 与 `str.isascii() and str.isdigit()`。
"""

import json
import random

random.seed(20261205)

# ---------- fixed ----------

values = [
    0.0,
    -0.0,
    1.25,
    1.75,
    2.25,
    2.675,
    12.5,
    90 / 60,
    0.1 + 0.2,
    1 / 3,
    2 / 3,
    1e-7,
    123456.789,
    -1.25,
    -2.5,
    -0.04,
    0.05,
    0.15,
    0.45,
    0.55,
    1.005,
    100.5,
    59.95,
    59.96,
    1e21,
    5e-324,
    1.7976931348623157e308,
    4503599627370497.0,  # 2**52 + 1，尾数最低位为 1
    0.30000000000000004,
    2.6749999999999998,
    8.835,
    2.5,
    3.5,
    0.125,
    0.375,
]
# 会话时长（秒）/ 60 的典型形态：分钟数恰有两位小数
values += [seconds / 60 for seconds in range(15, 600, 3)]
# 覆盖各种指数区间的随机值
values += [random.uniform(0, 5000) for _ in range(300)]
values += [random.uniform(0, 1) * 10 ** random.randint(-8, 8) for _ in range(300)]
values += [-random.uniform(0, 5000) for _ in range(100)]

fixed = [
    {"v": repr(value), "d": digits, "s": format(value, f".{digits}f")}
    for value in values
    for digits in (0, 1, 2, 6)
]

# ---------- int ----------


def to_int(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


int_inputs = [
    ("none", None),
    ("bool", True),
    ("bool", False),
    ("int", 0),
    ("int", 123),
    ("int", -45),
    ("float", 3.7),
    ("float", -3.7),
    ("float", 0.0),
    ("float", -0.5),
    ("str", ""),
    ("str", "  12  "),
    ("str", "+5"),
    ("str", "-7"),
    ("str", "007"),
    ("str", "3.5"),
    ("str", "1e3"),
    ("str", "abc"),
    ("str", "0x10"),
    ("str", "1_000"),
    ("str", " "),
    ("str", "1\xa0"),
    ("str", "１２３"),
    ("str", "０７"),
    ("str", "٠١٢٣"),
    ("str", "१२३"),
    ("str", "9" * 20),
    ("str", "²3"),
]
to_int_cases = [{"t": kind, "v": value, "out": to_int(value)} for kind, value in int_inputs]

# ---------- isdigit ----------

digit_inputs = [
    "",
    "0",
    "0730",
    "123 456",
    "abc",
    "７３０",
    "٠١٢٣",
    "१२३",
    "²3",
    "½",
    "1.5",
    "-1",
    " 1",
    "①",
    "１",
]
isdigit_cases = [
    {"v": text, "isdigit": text.isdigit(), "ascii": text.isascii() and text.isdigit()}
    for text in digit_inputs
]

print(json.dumps({"fixed": fixed, "int": to_int_cases, "isdigit": isdigit_cases}, ensure_ascii=True))
