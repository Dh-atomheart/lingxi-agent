"""界面语言 — the handful of sentences the PYTHON side has to say in Chinese.

Why this exists at all: almost every string a person reads lives in the
dashboard's own JS (static/js/i18n.js), where the browser translates it. But a
few sentences are BUILT on this side — "Lingxi looked in these places", "no model
key", the first-run line in the terminal — and a page whose paragraphs are
Chinese while its diagnostic list is English reads as a half-finished job.

The rule is the same as the frontend's: the English sentence is the key. A
string with no entry falls through untranslated, which is a partial page, never
a blank one.

Which language: LINGXI_LANG wins (`zh`, `zh-CN`, `en`), then the OS locale
(`LC_ALL` / `LC_MESSAGES` / `LANG` / `LANGUAGE`), then English. Chinese users
on macOS and Windows usually have no LANG at all, so the dashboard also lets
the browser's own preference decide — see static/js/i18n.js.
"""

from __future__ import annotations

import os

ZH: dict[str, str] = {
    # --- first run / setup
    "Lingxi looked for a model key in these places, in this order, and found none:":
        "Lingxi 按以下顺序查找模型密钥，但都没有找到：",
    "A key you paste here is written to": "你填入的密钥会写入",
    "so Lingxi finds it from any folder.": "，这样在任何目录下 Lingxi 都能找到它。",
    # --- key_locations: places
    "Environment variables": "环境变量",
    "a model key is set.": "已设置模型密钥。",
    "no model key.": "没有模型密钥。",
    "found, with a model key in it.": "找到，其中含有模型密钥。",
    "found, with no model key in it.": "找到，但其中没有模型密钥。",
    "not found, and no folder above it has a .env.": "未找到，其上层目录里也没有 .env。",
    "not found.": "未找到。",
    "not read by Lingxi.": "Lingxi 不会读取。",
    # --- CLI
    "No API key. Set": "没有 API 密钥。请设置",
    "or run": "，或者运行",
    "to pick a provider.": "选择一个提供商。",
}

_LANGS = ("zh", "en")


def resolve_lang(env: dict[str, str] | None = None) -> str:
    """The UI language: `zh` or `en`, decided by env, then the OS locale."""
    env = os.environ if env is None else env
    explicit = (env.get("LINGXI_LANG") or "").strip().lower()
    if explicit:
        for lang in _LANGS:
            if explicit.startswith(lang):
                return lang
    for var in ("LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"):
        value = (env.get(var) or "").strip().lower()
        if value.startswith("zh"):
            return "zh"
    return "en"


def t(text: str, lang: str | None = None) -> str:
    """Translate one sentence for the running UI language, or return it as-is."""
    if (lang or resolve_lang()) != "zh":
        return text
    return ZH.get(text, text)


# Sentences with a path (or another value) inside them. A fixed-string catalog
# cannot hold these: the English is assembled with f-strings, so the key would
# change every time a folder is named. The template is the key instead, and
# the values are interpolated into whichever language was chosen.
ZH_TEMPLATES: dict[str, str] = {
    "intro_found": "Lingxi 按以下顺序查找模型密钥：",
    "intro_none": "Lingxi 按以下顺序查找模型密钥，但都没有找到：",
    "save_note_home": "你填入的密钥会写入 {path}，这样在任何目录下 Lingxi 都能找到它。",
    "save_note_local": "你填入的密钥会写入 {path}。Lingxi 只会在 {folder} 或它的子目录里启动时读取该文件。",
    "unread_worktree": (
        "这个目录是一个 git worktree。它的主检出目录里有 {main_env}，Lingxi 不会从这里读取。"
        "如果你的密钥在那个文件里，请在 {main} 目录下启动 Lingxi，或把密钥那一行复制到 {home_env}。"),
    "unread_legacy": (
        "{legacy_env} 存在，但 Lingxi 不会读取它，因为 Lingxi 现在把文件放在 {home}。"
        "如果你的密钥在那个文件里，请把密钥那一行复制到 {home_env}。"),
    "unread_global": (
        "{global_env} 存在，但 Lingxi 不会读取它，因为{why} {home}。"
        "如果你的密钥在那个文件里，请把密钥那一行复制到 {home_env}。"),
    "global_why_env": "LINGXI_HOME 把 Lingxi 指向了",
    "global_why_legacy": "这个目录里的旧记忆让 Lingxi 使用了",
    "restart": "上层某个文件里存着模型密钥，而正在运行的 Lingxi 还没有读到它。重启 Lingxi 即可读取。",
    "cli_saved": "从仪表盘保存的密钥会写入 {path}。",
    "same_file": "与上面是同一个文件。",
}


def fmt(key: str, lang: str | None = None, **values: object) -> str:
    """A parameterised sentence in the running UI language.

    `key` names an English template (English is assembled by the caller, so a
    missing entry just means the caller already has a sentence to use).
    """
    if (lang or resolve_lang()) != "zh":
        return ""
    return ZH_TEMPLATES.get(key, "").format(**values)
