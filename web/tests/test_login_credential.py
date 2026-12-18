import hashlib
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from bridge import _login_credential


def test_password_becomes_firestorm_style_hash():
    assert _login_credential("secret") == "$1$" + hashlib.md5(b"secret").hexdigest()


def test_saved_hash_is_sent_back_unchanged():
    h = "$1$" + hashlib.md5(b"secret").hexdigest()
    assert _login_credential(h) == h


def test_no_password_nothing_to_save():
    assert _login_credential("") == ""
