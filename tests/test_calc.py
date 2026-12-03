import pytest

from py_sample.calc import add, divide, mean


def test_add() -> None:
    assert add(2.0, 3.0) == 5.0


def test_divide() -> None:
    assert divide(9.0, 3.0) == 3.0


def test_divide_by_zero() -> None:
    with pytest.raises(ValueError, match="denominator must not be zero"):
        divide(1.0, 0.0)


def test_mean() -> None:
    assert mean([2.0, 4.0, 6.0]) == 4.0


def test_mean_requires_values() -> None:
    with pytest.raises(ValueError, match="values must not be empty"):
        mean([])
