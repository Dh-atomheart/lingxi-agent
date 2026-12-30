"""Tool/save consistency against every semantic adapter, with fake SDK clients."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from lingxi.db import connect
from lingxi.memory.episodic.store import SqliteEpisodeStore
from lingxi.memory.semantic.langmem_store import LangMemFactStore
from lingxi.memory.semantic.mem0_store import Mem0FactStore
from lingxi.memory.semantic.store import SqliteFactStore
from lingxi.memory.semantic.supabase_store import SupabaseFactStore
from lingxi.memory.semantic.zep_store import ZepFactStore
from lingxi.tools import memory_admin, notes


class _LangStore:
    def __init__(self):
        self.data = {}

    def put(self, namespace, key, value):
        self.data[(namespace, key)] = value

    def get(self, namespace, key):
        value = self.data.get((namespace, key))
        return None if value is None else SimpleNamespace(key=key, value=value)

    def search(self, namespace, query="", limit=200):
        items = [SimpleNamespace(key=key, value=value)
                 for (ns, key), value in self.data.items() if ns == namespace]
        if query:
            items = [item for item in items
                     if query.lower() in str(item.value.get("content", "")).lower()]
        return items[:limit]

    def delete(self, namespace, key):
        self.data.pop((namespace, key), None)


class _Mem0:
    def __init__(self):
        self.rows = {}

    def add(self, messages, **_kwargs):
        text = messages[0]["content"]
        key = f"uuid-{len(self.rows) + 1:04d}"
        self.rows[key] = {"id": key, "memory": text, "metadata": {"source": "user"}}
        return [{"id": key}]

    def search(self, query, **_kwargs):
        return [row for row in self.rows.values() if query.lower() in row["memory"].lower()]

    def get_all(self, **_kwargs):
        return list(self.rows.values())

    def update(self, memory_id, text):
        self.rows[memory_id]["memory"] = text

    def delete(self, memory_id):
        self.rows.pop(memory_id, None)


class _Query:
    def __init__(self, db, name):
        self.db, self.name = db, name
        self.action, self.args, self.filters = "select", (), []
        self.payload = None
        self.maximum = None

    def select(self, *_cols):
        self.action = "select"
        return self

    def order(self, *_args, **_kwargs):
        return self

    def limit(self, count):
        self.maximum = count
        return self

    def upsert(self, payload, on_conflict=None):
        self.action, self.payload = "upsert", payload
        self.on_conflict = on_conflict
        return self

    def update(self, payload):
        self.action, self.payload = "update", payload
        return self

    def delete(self):
        self.action = "delete"
        return self

    def eq(self, column, value):
        self.filters.append((column, [value]))
        return self

    def in_(self, column, values):
        self.filters.append((column, list(values)))
        return self

    def match(self, row):
        return all(str(row.get(column)) in {str(value) for value in values}
                   for column, values in self.filters)

    def execute(self):
        rows = self.db.rows.setdefault(self.name, [])
        if self.action == "upsert":
            key = self.payload[self.on_conflict]
            current = next((r for r in rows if r.get(self.on_conflict) == key), None)
            if current is None:
                self.payload["id"] = len(rows) + 1
                rows.append(dict(self.payload))
            else:
                current.update(self.payload)
            data = [dict(self.payload)]
        elif self.action == "select":
            data = [dict(r) for r in rows if self.match(r)]
            if self.args:
                data = [{k: r[k] for k in self.args if k in r} for r in data]
            if self.maximum is not None:
                data = data[:self.maximum]
        elif self.action == "update":
            data = [r for r in rows if self.match(r)]
            for row in data:
                row.update(self.payload)
        else:
            data = [r for r in rows if self.match(r)]
            self.db.rows[self.name] = [r for r in rows if r not in data]
        return SimpleNamespace(data=data)


class _Supabase:
    def __init__(self):
        self.rows = {}

    def table(self, name):
        return _Query(self, name)

    def rpc(self, _name, args):
        rows = self.rows.get("rag_chunks", [])
        return SimpleNamespace(execute=lambda: SimpleNamespace(data=rows[:args["match_count"]]))


class _Zep:
    def __init__(self):
        self.nodes = {}
        self.edges = {}
        self.episodes = []
        self.user = SimpleNamespace(add=lambda **_kwargs: None)
        self.graph = SimpleNamespace(
            add=self.add,
            search=self.search,
            node=SimpleNamespace(
                get=self.get_node, get_by_user_id=self.list_nodes, delete=self.delete_node),
            edge=SimpleNamespace(
                get=self.get_edge, delete=self.delete_edge),
            episode=SimpleNamespace(
                get_by_user_id=lambda **_kwargs: SimpleNamespace(episodes=self.episodes)),
        )

    def add(self, data, **_kwargs):
        key = f"00000000-0000-0000-0000-{len(self.nodes) + 1:012d}"
        self.nodes[key] = SimpleNamespace(uuid_=key, summary=data, name=data)
        episode = SimpleNamespace(uuid_=key, processed=True)
        self.episodes.append(episode)
        return episode

    def search(self, **_kwargs):
        return SimpleNamespace(edges=[], nodes=list(self.nodes.values()))

    def get_node(self, uuid_):
        if uuid_ in self.nodes:
            return self.nodes[uuid_]
        raise KeyError(uuid_)

    def get_edge(self, uuid_):
        raise KeyError(uuid_)

    def list_nodes(self, **_kwargs):
        return list(self.nodes.values())

    def delete_node(self, uuid_):
        self.nodes.pop(uuid_)

    def delete_edge(self, uuid_):
        self.edges.pop(uuid_, None)


def _store(name, tmp_path):
    conn = connect(tmp_path)
    if name == "sqlite":
        return conn, SqliteFactStore(conn)
    if name == "langmem":
        store = LangMemFactStore.__new__(LangMemFactStore)
        store.top_k, store.store = 4, _LangStore()
        return conn, store
    if name == "mem0":
        store = Mem0FactStore.__new__(Mem0FactStore)
        store.client, store.user_id, store.top_k = _Mem0(), "lingxi", 4
        return conn, store
    if name == "supabase":
        store = SupabaseFactStore.__new__(SupabaseFactStore)
        store.supabase, store.top_k = _Supabase(), 4
        store._embed = lambda _text: [0.0]
        return conn, store
    if name == "zep":
        store = ZepFactStore.__new__(ZepFactStore)
        store.client, store.user_id, store.top_k = _Zep(), "lingxi", 4
        return conn, store
    raise AssertionError(name)


@pytest.mark.parametrize("name", ["sqlite", "supabase", "mem0", "zep", "langmem"])
def test_save_search_update_delete_use_the_active_backend(name, tmp_path):
    conn, store = _store(name, tmp_path)
    memory = SimpleNamespace(conn=conn, facts=store, episodes=SqliteEpisodeStore(conn),
                             remember=None)
    note = notes.make_tool(conn, memory)
    out = note.fn("Alex", "Alex likes morning meetings.")
    assert "Saved" in out
    assert store.search_with_ids("morning"), (name, out)
    manage = memory_admin.make_manage_memory_tool(memory)
    listed = manage.fn("search", query="morning")
    assert "Alex likes morning meetings." in listed.text
    fact_id = str(store.search_with_ids("morning")[0]["id"])
    updated = manage.fn("update", id=fact_id, content="Alex prefers afternoon meetings.")
    assert updated.ok, (name, updated)
    assert any("afternoon" in hit for hit in store.search("afternoon"))
    deletion_id = next(
        str(row["id"]) for row in store.search_with_ids("afternoon")
        if "afternoon" in row["content"])
    assert manage.fn("delete", id=deletion_id).ok
    assert not any("afternoon" in hit for hit in store.search("afternoon"))
    if isinstance(store, SqliteFactStore):
        assert conn.execute("SELECT COUNT(*) FROM facts").fetchone()[0] == 0
    else:
        assert conn.execute("SELECT COUNT(*) FROM facts").fetchone()[0] == 0


def test_a_local_note_and_idempotent_remote_share_one_operation(tmp_path):
    from lingxi.memory.service import save_fact

    class Remote:
        supports_idempotency = True
        ambiguous_failures = True

        def __init__(self):
            self.keys = []

        def __call__(self, _body, _scope, idempotency_key):
            self.keys.append(idempotency_key)
            return "mem-1"

    conn = connect(tmp_path)
    remote = Remote()
    memory = SimpleNamespace(conn=conn, facts=SqliteFactStore(conn),
                             episodes=SqliteEpisodeStore(conn), remember=remote)
    first = save_fact(memory, "alex", "Alex likes tea.", op_id="note-op")
    second = save_fact(memory, "alex", "Alex likes tea.", op_id="note-op")
    assert first.reply == "Saved here and in Lingxi Memory (id mem-1)."
    assert second.status == "saved" and second.memory_id == "mem-1"
    assert conn.execute("SELECT COUNT(*) FROM facts").fetchone()[0] == 1
    assert remote.keys == ["note-op"]


def test_replayable_adapters_upsert_one_row_for_the_same_key(tmp_path):
    for name in ("sqlite", "supabase", "langmem"):
        home = tmp_path / name
        home.mkdir()
        _conn, store = _store(name, home)
        store.add_idempotent("alex", "Alex likes tea.", "user", "op-1")
        store.add_idempotent("alex", "Alex likes tea.", "user", "op-1")
        assert len(store.list(10)) == 1, name


@pytest.mark.parametrize("name", ["mem0", "zep"])
def test_adapters_without_replay_keys_do_not_pretend_to_be_safe(name, tmp_path):
    _conn, store = _store(name, tmp_path)
    assert getattr(store, "replayable_add", True) is False


def test_a_remote_numeric_looking_id_is_never_cast_to_an_integer():
    class Opaque:
        opaque_ids = True

        def __init__(self):
            self.updated = self.deleted = None

        def update(self, fact_id, content, subject=None):
            self.updated = (fact_id, content, subject)
            return True

        def delete(self, fact_id):
            self.deleted = fact_id
            return True

    facts = Opaque()
    tool = memory_admin.make_manage_memory_tool(
        SimpleNamespace(facts=facts, episodes=SimpleNamespace()))
    assert tool.fn("update", id="00123", content="corrected").ok
    assert facts.updated == ("00123", "corrected", None)
    assert tool.fn("delete", id="00123").ok
    assert facts.deleted == "00123"
