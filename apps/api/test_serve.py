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
