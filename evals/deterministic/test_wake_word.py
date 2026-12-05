"""The wake-word matcher is a pure function — so it gets deterministic evals.
Whisper mangles phrases in predictable ways; these cases pin the fuzziness."""

import pytest

from lingxi.gateway.voice import matches_wake

DEFAULT = "灵犀,lingxi,linxi,ling xi,lingxi lingxi,lingxilingxi,灵犀灵犀"

SHOULD_WAKE = [
    ("灵犀", DEFAULT),                      # the Chinese word, on its own
    ("灵犀，帮我看下日程", DEFAULT),          # embedded in a Chinese sentence
    ("灵犀灵犀", DEFAULT),                   # said twice
    ("Lingxi, lingxi!", DEFAULT),           # punctuation + case
    ("lingxilingxi", DEFAULT),              # whisper drops the space
    ("linxi", DEFAULT),                      # one-letter mangle → fuzzy match
    ("ling xi", DEFAULT),
    ("Hey Lingxi", "hey lingxi"),
    ("hey computer, what's up", "hey computer"),
    # the first live session: whisper wrote the wake word in kana. The matcher
    # keeps kana in normalization, so a kana variant after a comma still works.
    ("わくわく", "わくわく,lingxi"),
    ("小助手你好", "灵犀,小助手"),
]

SHOULD_NOT_WAKE = [
    ("what a nice day", DEFAULT),
    ("wake up call at nine", DEFAULT),
    ("", DEFAULT),
    ("灵犀", ""),                            # no wake word configured
    ("walk to work", DEFAULT),
]


@pytest.mark.parametrize("heard,wake", SHOULD_WAKE, ids=[h for h, _ in SHOULD_WAKE])
def test_wakes(heard, wake):
    assert matches_wake(heard, wake)


@pytest.mark.parametrize("heard,wake", SHOULD_NOT_WAKE, ids=[h or "empty" for h, _ in SHOULD_NOT_WAKE])
def test_stays_asleep(heard, wake):
    assert not matches_wake(heard, wake)
