import os
from hashlib import sha256

from fastapi.testclient import TestClient

from serve import app


# unknown api routes must not masquerade as a successful frontend response
def test_unknown_api_route_is_not_spa_fallback():
    with TestClient(app) as client:
        assert client.get("/api/unknown").status_code == 404
        assert client.get("/api/health").json() == {"status": "ok"}


# stale asset requests must fail rather than returning html as executable code
def test_missing_assets_are_not_spa_fallback():
    with TestClient(app) as client:
        response = client.get("/assets/old-release.js")
        assert response.status_code == 404
        assert response.headers["content-type"].startswith("application/json")
        assert response.headers["cache-control"] == "no-store"


# entry documents must not survive a deployment with stale asset references
def test_spa_entry_is_never_cached(tmp_path, monkeypatch):
    import serve

    (tmp_path / "index.html").write_text("<html>fresh entry</html>")
    monkeypatch.setattr(serve, "WEB_ROOT", tmp_path)
    with TestClient(app) as client:
        for path in ("/", "/dashboard"):
            response = client.get(path)
            assert response.status_code == 200
            assert response.headers["cache-control"] == "no-store"
            assert "fresh entry" in response.text
            assert response.headers["etag"] == '"' + sha256(b"<html>fresh entry</html>").hexdigest() + '"'


# stale modification dates must not cause an old entry document to be reused
def test_entry_validator_survives_identical_file_metadata(tmp_path, monkeypatch):
    import serve

    entry = tmp_path / "index.html"
    entry.write_bytes(b"<html>old entry</html>")
    os.utime(entry, (1540000000, 1540000000))
    monkeypatch.setattr(serve, "WEB_ROOT", tmp_path)
    with TestClient(app) as client:
        previous = client.get("/")
        entry.write_bytes(b"<html>new entry</html>")
        os.utime(entry, (1540000000, 1540000000))
        for headers in (
            {"If-Modified-Since": "Sat, 20 Oct 2018 01:46:40 GMT"},
            {"If-Modified-Since": "Sat, 20 Oct 2018 01:46:40 GMT", "If-None-Match": previous.headers["etag"]},
        ):
            response = client.get("/", headers=headers)
            assert response.status_code == 200
            assert response.content == b"<html>new entry</html>"
            assert response.headers["etag"] != previous.headers["etag"]
            assert response.headers["cache-control"] == "no-store"
            assert "last-modified" not in response.headers


# current built assets must remain available with their expected media type
def test_existing_assets_are_served(tmp_path, monkeypatch):
    import serve

    assets = tmp_path / "assets"
    assets.mkdir()
    (assets / "current.js").write_text("export const ready = true;")
    monkeypatch.setattr(serve, "WEB_ROOT", tmp_path)
    with TestClient(app) as client:
        response = client.get("/assets/current.js")
        assert response.status_code == 200
        assert "javascript" in response.headers["content-type"]
        assert response.text == "export const ready = true;"
