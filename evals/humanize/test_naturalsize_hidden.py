"""隐藏断言：naturalsize 在单位边界四舍五入时必须进位到下一个单位。

原始 bug：999999 字节按 "%.1f" 格式化成 999.999 kB → 1000.0 kB，
但同一数量级还有更大的单位可用，正确结果应是 1.0 MB。
"""

import humanize


def test_naturalsize_decimal_rollover() -> None:
    assert humanize.naturalsize(999_999) == "1.0 MB"
    assert humanize.naturalsize(999_999_999) == "1.0 GB"
    assert humanize.naturalsize(999_999_999_999) == "1.0 TB"


def test_naturalsize_binary_rollover() -> None:
    assert humanize.naturalsize(1024**2 - 1, binary=True) == "1.0 MiB"
    assert humanize.naturalsize(1024**3 - 1, binary=True) == "1.0 GiB"


def test_naturalsize_gnu_rollover() -> None:
    assert humanize.naturalsize(1024**2 - 1, gnu=True) == "1.0M"


def test_naturalsize_regular_values_unchanged() -> None:
    assert humanize.naturalsize(1000) == "1.0 kB"
    assert humanize.naturalsize(1024, binary=True) == "1.0 KiB"
    assert humanize.naturalsize(1) == "1 Byte"
