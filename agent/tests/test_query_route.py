"""`POST /query`: the loop, the correction, the refusal, and the shape of the answer.

The model is stubbed. What these tests pin is that a bad first answer is corrected once
with the validator's own message, that an honest refusal reaches the caller intact, and
that whatever comes back carries a statement the guard already accepted.
"""

from __future__ import annotations

import importlib

import pytest
from fastapi.testclient import TestClient

from ossie_to_sql.resolver import Resolution

main = importlib.import_module("smart_crowd_counter.main")


class StubResolver:
    """Answers from a list, one per turn, so the retry is observable."""

    def __init__(self, answers: list[dict | str]) -> None:
        self.answers = answers
        self.calls = 0
        self.prompts: list[str] = []

    def resolve(self, system_prompt: str, question: str) -> Resolution:
        self.prompts.append(system_prompt)
        answer = self.answers[min(self.calls, len(self.answers) - 1)]
        self.calls += 1
        if isinstance(answer, str):
            return Resolution(refuse=answer)
        return Resolution(query=answer)


@pytest.fixture
def stub(monkeypatch):
    """Swap the `litellm` resolver for one that replays `answers`."""

    client = TestClient(main.app)

    def _call(answers: list[dict | str], question: str = "Which city had the busiest single photo?"):
        resolver = StubResolver(answers)
        monkeypatch.setattr(main, "LiteLlmResolver", lambda _kwargs: resolver)
        return client.post("/query", json={"question": question}), resolver

    return _call


BUSIEST = {
    "metrics": ["max_attendees"],
    "dimensions": ["city"],
    "order_by": {"metric": "max_attendees", "direction": "desc"},
}


def test_a_good_answer_compiles_in_one_turn(stub) -> None:
    response, resolver = stub([BUSIEST])
    assert response.status_code == 200
    body = response.json()
    assert resolver.calls == 1
    assert body["turns"] == 1
    assert body["sql"] == (
        "SELECT city, max(attendees) AS max_attendees\n"
        "FROM crowd.analyses\n"
        "GROUP BY city\n"
        "ORDER BY max_attendees DESC\n"
        "LIMIT 200"
    )
    assert body["columns"] == ["city", "max_attendees"]
    assert body["datatypes"] == ["String", "Integer"]


def test_a_wrong_name_is_corrected_on_the_second_turn(stub) -> None:
    """The retry carries the validator's message, which names the allowed values."""
    response, resolver = stub([{"metrics": ["profit_margin"]}, {"metrics": ["photos"]}])
    body = response.json()
    assert response.status_code == 200
    assert resolver.calls == 2
    assert body["turns"] == 2
    assert body["sql"].startswith("SELECT count(*) AS photos")
    # The correction is appended to the prompt rather than replacing it, so the model
    # still sees the closed name list on the second turn.
    assert "CORRECTION:" in resolver.prompts[1]
    assert "profit_margin" in resolver.prompts[1]
    assert "metrics" in resolver.prompts[1].lower()


def test_a_question_outside_the_model_is_refused_without_sql(stub) -> None:
    response, resolver = stub(["This model has no cost or profit metrics."])
    body = response.json()
    assert response.status_code == 200
    assert resolver.calls == 1
    assert body == {
        "question": "Which city had the busiest single photo?",
        "refuse": "This model has no cost or profit metrics.",
    }
    assert "sql" not in body


def test_an_answer_still_wrong_on_the_last_turn_is_refused(stub) -> None:
    response, resolver = stub([{"metrics": ["nope"]}])
    body = response.json()
    assert response.status_code == 200
    assert resolver.calls == 2
    assert "refuse" in body
    assert "sql" not in body


@pytest.mark.parametrize("question", ["no", "", "   ", "x" * 501])
def test_a_question_outside_the_length_bounds_is_rejected(stub, question: str) -> None:
    response, _ = stub([BUSIEST], question=question)
    assert response.status_code == 400


def test_a_broken_model_is_a_server_error_not_a_guess(stub, tmp_path) -> None:
    bogus = tmp_path / "not-a-model.yaml"
    bogus.write_text("version: '0.3.0.dev0'\n", encoding="utf-8")
    client = TestClient(main.app)
    response = client.post("/query", json={"question": "how many photos", "model_path": str(bogus)})
    assert response.status_code == 500
    assert "could not be read" in response.json()["error"]
