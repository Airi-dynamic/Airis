from dataclasses import dataclass


@dataclass(frozen=True)
class Reader:
    value: str

    def read(self) -> str:
        return self.value
