import os
import sys
import uuid

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from bridge import _parse_buddy_list, _parse_agent_block_list, _parse_uuid_name_reply

A = "11111111-2222-3333-4444-555555555555"
B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"


def test_buddy_list():
    got = _parse_buddy_list([{"buddy_id": A, "buddy_rights_has": "3", "buddy_rights_given": "1"}, {}, "junk"])
    assert list(got) == [A]
    assert got[A] == {"name": "", "online": False, "rightsHas": 3, "rightsGiven": 1}
    assert _parse_buddy_list(None) == {}


def test_agent_block_list():
    data = b"\x00" * 3 + bytes([2]) + uuid.UUID(A).bytes + uuid.UUID(B).bytes
    assert _parse_agent_block_list(data, 3) == [A, B]


def test_uuid_name_reply():
    data = bytes([1]) + uuid.UUID(A).bytes + bytes([5]) + b"Licu\x00" + bytes([4]) + b"Rau\x00"
    assert _parse_uuid_name_reply(data, 0) == [(A, "Licu Rau")]
