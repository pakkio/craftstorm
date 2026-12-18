import os
import sys
import uuid

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from bridge import _parse_group_notice

G = "11111111-2222-3333-4444-555555555555"


def test_notice_with_attachment():
    bucket = bytes([1, 7]) + uuid.UUID(G).bytes + b"Flyer\x00"
    n = _parse_group_notice("Party tonight|Come to http://x.y/z at 9", bucket)
    assert n == {"subject": "Party tonight", "message": "Come to http://x.y/z at 9",
                 "groupId": G, "attachment": "Flyer"}


def test_notice_without_bucket_or_subject():
    n = _parse_group_notice("just text", b"")
    assert n["subject"] == "" and n["message"] == "just text" and n["groupId"] == ""
