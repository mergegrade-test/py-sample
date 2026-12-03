from typing import Any


def add(left: float, right: float) -> float:
    return left + right


def divide(numerator: float, denominator: float) -> float:
    if denominator == 0:
        raise ValueError("denominator must not be zero")
    return numerator / denominator


def mean(values: list[float]) -> float:
    if not values:
        raise ValueError("values must not be empty")
    return sum(values) / len(values)


def multiply(left: Any, right: Any) -> Any:
    return left * right
