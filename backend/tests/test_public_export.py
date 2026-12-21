import json

import pytest

from public_export import write


def test_public_writer_encodes_sources_and_rejects_oversize_assets(tmp_path):
    target = tmp_path / "files" / "0.json"
    source = "π = '<script>'"
    write(target, source)
    assert json.loads(target.read_bytes()) == source
    with pytest.raises(ValueError, match="Oversize"):
        write(target, bytes(10 * 1024**2))
    assert json.loads(target.read_bytes()) == source
